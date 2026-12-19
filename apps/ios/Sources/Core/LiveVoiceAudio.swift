import AVFAudio
import Foundation

/// Pure playback cursor & hold state shared between the real iOS AVAudioEngine path
/// and macOS unit tests. Ensures `playback.ack` never advances while output is held
/// or after a generation has been stopped.
public struct LiveVoicePlaybackState: Equatable, Sendable {
  public private(set) var heldGeneration: UInt32?
  public private(set) var stoppedGeneration: UInt32?
  public private(set) var epoch: UInt64 = 0
  private var pendingHeldAcks: [(generation: UInt32, sequence: UInt32)] = []

  public init() {}

  public var isHeld: Bool { heldGeneration != nil }
  public var pendingHeldAckCount: Int { pendingHeldAcks.count }

  public func shouldDrop(generation: UInt32) -> Bool {
    if let stoppedGeneration, generation <= stoppedGeneration { return true }
    return false
  }

  /// Prepares to schedule a packet for `generation`. Returns `nil` if the generation
  /// was already stopped; auto-clears `heldGeneration` when a strictly newer generation arrives.
  public mutating func prepareSchedule(generation: UInt32) -> (epoch: UInt64, isHeld: Bool)? {
    guard !shouldDrop(generation: generation) else { return nil }
    if let held = heldGeneration, generation > held {
      heldGeneration = nil
      pendingHeldAcks.removeAll(keepingCapacity: false)
    }
    return (epoch, isHeld)
  }

  public mutating func hold(generation: UInt32) -> Bool {
    guard !shouldDrop(generation: generation) else { return false }
    if heldGeneration == generation { return false }
    heldGeneration = generation
    return true
  }

  public mutating func resume(generation: UInt32) -> (resumed: Bool, flushedAcks: [(UInt32, UInt32)]) {
    guard !shouldDrop(generation: generation), heldGeneration == generation else {
      return (false, [])
    }
    heldGeneration = nil
    let flushed = pendingHeldAcks.filter { $0.generation == generation }
    pendingHeldAcks.removeAll(keepingCapacity: false)
    return (true, flushed)
  }

  public mutating func stop(through generation: UInt32? = nil) {
    if let generation {
      stoppedGeneration = max(stoppedGeneration ?? 0, generation)
    }
    if let held = heldGeneration, generation == nil || held <= generation! {
      heldGeneration = nil
    }
    pendingHeldAcks.removeAll(keepingCapacity: false)
    epoch &+= 1
  }

  public mutating func reset() {
    heldGeneration = nil
    stoppedGeneration = nil
    pendingHeldAcks.removeAll(keepingCapacity: false)
    epoch &+= 1
  }

  /// Evaluates a buffer completion callback from `AVAudioPlayerNode`.
  /// Returns `true` when `playback.ack` should be emitted immediately; returns `false`
  /// when the callback belongs to a stopped/stale epoch or is deferred while held.
  public mutating func onBufferPlayed(epoch callbackEpoch: UInt64, generation: UInt32, sequence: UInt32) -> Bool {
    guard callbackEpoch == epoch, !shouldDrop(generation: generation) else { return false }
    if let heldGeneration, heldGeneration == generation {
      pendingHeldAcks.append((generation, sequence))
      return false
    }
    return true
  }

  public static func == (lhs: LiveVoicePlaybackState, rhs: LiveVoicePlaybackState) -> Bool {
    lhs.heldGeneration == rhs.heldGeneration
      && lhs.stoppedGeneration == rhs.stoppedGeneration
      && lhs.epoch == rhs.epoch
      && lhs.pendingHeldAcks.count == rhs.pendingHeldAcks.count
  }
}

public protocol LiveVoiceAudioControlling: AnyObject {
  var isConfigured: Bool { get }
  var echoCancellationEnabled: Bool { get }
  func start(
    onInput: (@Sendable (Data) -> Void)?,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)?,
    onInterruption: (@Sendable () -> Void)?
  ) throws
  func holdPlayback(generation: UInt32)
  func resumePlayback(generation: UInt32)
  func stopPlayback(through generation: UInt32?)
  func playOutputPacket(_ packet: Data, generation: UInt32, sequence: UInt32)
  func stop()
}

public extension LiveVoiceAudioControlling {
  func stopPlayback() {
    stopPlayback(through: nil)
  }
}

final class LockedPlaybackState: @unchecked Sendable {
  private let lock = NSLock()
  private var state = LiveVoicePlaybackState()

  func withLock<T>(_ body: (inout LiveVoicePlaybackState) -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body(&state)
  }
}

#if os(iOS)
public final class LiveVoiceAudio: NSObject, LiveVoiceAudioControlling {
  private let session = AVAudioSession.sharedInstance()
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let playbackState = LockedPlaybackState()
  private var configured = false
  private var voiceProcessingEnabled = false
  private var inputHandler: (@Sendable (Data) -> Void)?
  private var playbackAckHandler: (@Sendable (UInt32, UInt32) -> Void)?
  private var interruptionHandler: (@Sendable () -> Void)?
  private var inputPCM = [Int16]()
  private var inputEncoder: AVAudioConverter?
  private var inputResampler: AVAudioConverter?
  private var outputDecoder: AVAudioConverter?
  private var inputOpusFormat: AVAudioFormat?
  private var outputOpusFormat: AVAudioFormat?
  private var playerAttached = false
  private var previousCategory: AVAudioSession.Category?
  private var previousMode: AVAudioSession.Mode?
  private var previousOptions: AVAudioSession.CategoryOptions?
  private let frameSize = 960

  public override init() {
    super.init()
  }

  public func start(
    onInput: (@Sendable (Data) -> Void)? = nil,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)? = nil
  ) throws {
    try start(onInput: onInput, onPlaybackAck: onPlaybackAck, onInterruption: nil)
  }

  public func start(
    onInput: (@Sendable (Data) -> Void)? = nil,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)? = nil,
    onInterruption: (@Sendable () -> Void)? = nil
  ) throws {
    playbackState.withLock { $0.reset() }
    inputHandler = onInput
    playbackAckHandler = onPlaybackAck
    interruptionHandler = onInterruption
    previousCategory = session.category
    previousMode = session.mode
    previousOptions = session.categoryOptions

    try session.setCategory(
      .playAndRecord,
      mode: .voiceChat,
      options: [.allowBluetoothHFP, .defaultToSpeaker, .mixWithOthers]
    )
    try session.setActive(true)
    do {
      try engine.inputNode.setVoiceProcessingEnabled(true)
    } catch {
      // Continue without hardware AEC; hello reports the real voice-processing state
      // so the server disables automatic barge-in and the UI shows explicit Stop.
    }
    voiceProcessingEnabled = engine.inputNode.isVoiceProcessingEnabled

    let inputFormat = engine.inputNode.outputFormat(forBus: 0)
    guard let pcmFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: 48_000,
      channels: 1,
      interleaved: true
    ), let inputOpusFormat = Self.makeOpusFormat(sampleRate: 48_000),
      let outputOpusFormat = Self.makeOpusFormat(sampleRate: 24_000) else {
      throw APIError(L10n.text("This device does not support the realtime voice audio format."))
    }
    self.inputOpusFormat = inputOpusFormat
    self.outputOpusFormat = outputOpusFormat
    inputEncoder = AVAudioConverter(from: pcmFormat, to: inputOpusFormat)
    inputResampler = AVAudioConverter(from: inputFormat, to: pcmFormat)
    outputDecoder = AVAudioConverter(from: outputOpusFormat, to: Self.makePCMFormat(sampleRate: 24_000))
    guard inputEncoder != nil, inputResampler != nil, outputDecoder != nil else {
      throw APIError(L10n.text("This device does not support Opus realtime voice audio."))
    }

    if !playerAttached {
      engine.attach(player)
      engine.connect(player, to: engine.mainMixerNode, format: Self.makePCMFormat(sampleRate: 24_000))
      playerAttached = true
    }
    installInputTap(inputFormat: inputFormat)
    observeAudioLifecycle()
    engine.prepare()
    try engine.start()
    player.play()
    configured = true
  }

  /// Pauses playback cleanly without discarding queued unplayed buffers or advancing `playback.ack`.
  public func holdPlayback(generation: UInt32) {
    let didHold = playbackState.withLock { $0.hold(generation: generation) }
    guard didHold, configured else { return }
    player.pause()
  }

  /// Resumes playback from the exact held cursor when the generation matches and was not stopped.
  public func resumePlayback(generation: UInt32) {
    let result = playbackState.withLock { $0.resume(generation: generation) }
    guard result.resumed else { return }
    for (ackGen, ackSeq) in result.flushedAcks {
      playbackAckHandler?(ackGen, ackSeq)
    }
    if configured, !player.isPlaying {
      player.play()
    }
  }

  public func stopPlayback() {
    stopPlayback(through: nil)
  }

  public func stopPlayback(through generation: UInt32?) {
    playbackState.withLock { $0.stop(through: generation) }
    player.stop()
    player.reset()
  }

  public func playOutputPacket(_ packet: Data, generation: UInt32, sequence: UInt32) {
    let scheduleInfo = playbackState.withLock { $0.prepareSchedule(generation: generation) }
    guard configured, let scheduleInfo, let decoded = decode(packet) else { return }
    let callbackEpoch = scheduleInfo.epoch
    let playbackStateRef = playbackState
    let ackHandler = playbackAckHandler
    player.scheduleBuffer(decoded, completionCallbackType: .dataPlayedBack) { @Sendable _ in
      let emitNow = playbackStateRef.withLock {
        $0.onBufferPlayed(epoch: callbackEpoch, generation: generation, sequence: sequence)
      }
      if emitNow {
        ackHandler?(generation, sequence)
      }
    }
    if !scheduleInfo.isHeld, !player.isPlaying {
      player.play()
    }
  }

  public func stop() {
    NotificationCenter.default.removeObserver(self)
    playbackState.withLock { $0.reset() }
    engine.inputNode.removeTap(onBus: 0)
    player.stop()
    player.reset()
    engine.stop()
    inputPCM.removeAll(keepingCapacity: false)
    inputEncoder = nil
    inputResampler = nil
    outputDecoder = nil
    inputOpusFormat = nil
    outputOpusFormat = nil
    inputHandler = nil
    playbackAckHandler = nil
    interruptionHandler = nil
    if let previousCategory, let previousMode, let previousOptions {
      try? session.setCategory(previousCategory, mode: previousMode, options: previousOptions)
    }
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    self.previousCategory = nil
    self.previousMode = nil
    self.previousOptions = nil
    voiceProcessingEnabled = false
    configured = false
  }

  public var isConfigured: Bool { configured }
  public var echoCancellationEnabled: Bool { voiceProcessingEnabled }

  private func installInputTap(inputFormat: AVAudioFormat) {
    engine.inputNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(frameSize), format: inputFormat) {
      [weak self] buffer, _ in
      guard let self else { return }
      self.appendInput(buffer)
    }
  }

  private func appendInput(_ buffer: AVAudioPCMBuffer) {
    guard let resampler = inputResampler,
      let pcmFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 48_000, channels: 1, interleaved: true
      ),
      let converted = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: 2_000)
    else { return }
    var supplied = false
    var conversionError: NSError?
    let status = resampler.convert(to: converted, error: &conversionError) { _, inputStatus in
      if supplied {
        inputStatus.pointee = .endOfStream
        return nil
      }
      supplied = true
      inputStatus.pointee = .haveData
      return buffer
    }
    guard (status == .haveData || status == .inputRanDry), conversionError == nil else { return }
    let count = Int(converted.frameLength)
    guard count > 0 else { return }
    if let samples = converted.int16ChannelData {
      inputPCM.append(contentsOf: UnsafeBufferPointer(start: samples[0], count: count))
    } else {
      return
    }

    while inputPCM.count >= frameSize {
      let frame = Array(inputPCM.prefix(frameSize))
      inputPCM.removeFirst(frameSize)
      if let packet = encode(frame) { inputHandler?(packet) }
    }
  }

  private func encode(_ samples: [Int16]) -> Data? {
    guard let converter = inputEncoder,
      let format = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 48_000, channels: 1, interleaved: true
      ),
      let source = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameSize)),
      let destinationFormat = inputOpusFormat
    else { return nil }
    source.frameLength = AVAudioFrameCount(frameSize)
    let destination = AVAudioCompressedBuffer(
      format: destinationFormat, packetCapacity: 1, maximumPacketSize: 1_275
    )
    samples.withUnsafeBufferPointer { values in
      guard let target = source.int16ChannelData?[0], let base = values.baseAddress else { return }
      target.update(from: base, count: values.count)
    }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: destination, error: &error) { _, inputStatus in
      if supplied {
        inputStatus.pointee = .endOfStream
        return nil
      }
      supplied = true
      inputStatus.pointee = .haveData
      return source
    }
    guard status == .haveData, error == nil, destination.byteLength > 0 else { return nil }
    return Data(bytes: destination.data, count: Int(destination.byteLength))
  }

  private func decode(_ packet: Data) -> AVAudioPCMBuffer? {
    guard let converter = outputDecoder, let format = outputOpusFormat,
      packet.count <= 1_275
    else { return nil }
    let source = AVAudioCompressedBuffer(
      format: format, packetCapacity: 1, maximumPacketSize: 1_275
    )
    packet.copyBytes(to: source.data.assumingMemoryBound(to: UInt8.self), count: packet.count)
    source.byteLength = UInt32(packet.count)
    source.packetCount = 1
    if let descriptions = source.packetDescriptions {
      descriptions[0] = AudioStreamPacketDescription(
        mStartOffset: 0, mVariableFramesInPacket: 480, mDataByteSize: UInt32(packet.count)
      )
    }
    guard let destination = AVAudioPCMBuffer(
      pcmFormat: Self.makePCMFormat(sampleRate: 24_000), frameCapacity: AVAudioFrameCount(480)
    ) else { return nil }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: destination, error: &error) { _, inputStatus in
      if supplied {
        inputStatus.pointee = .endOfStream
        return nil
      }
      supplied = true
      inputStatus.pointee = .haveData
      return source
    }
    return status == .haveData && error == nil && destination.frameLength > 0 ? destination : nil
  }

  private func observeAudioLifecycle() {
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(handleInterruption(_:)),
      name: AVAudioSession.interruptionNotification, object: session
    )
    center.addObserver(
      self, selector: #selector(handleRouteChange(_:)),
      name: AVAudioSession.routeChangeNotification, object: session
    )
    center.addObserver(
      self, selector: #selector(handleMediaServicesReset(_:)),
      name: AVAudioSession.mediaServicesWereResetNotification, object: session
    )
  }

  @objc private func handleInterruption(_ notification: Notification) {
    guard let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      let interruption = AVAudioSession.InterruptionType(rawValue: type)
    else { return }
    if interruption == .began {
      stopPlayback(through: nil)
      interruptionHandler?()
    } else if interruption == .ended {
      try? session.setActive(true)
      if configured, !engine.isRunning { try? engine.start() }
      let isHeld = playbackState.withLock { $0.isHeld }
      if configured, !isHeld, !player.isPlaying { player.play() }
    }
  }

  @objc private func handleRouteChange(_ notification: Notification) {
    guard let reasonValue = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
      let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue)
    else { return }
    if reason == .oldDeviceUnavailable {
      stopPlayback(through: nil)
      interruptionHandler?()
    }
  }

  @objc private func handleMediaServicesReset(_ notification: Notification) {
    guard configured else { return }
    try? session.setActive(true)
    if !engine.isRunning { try? engine.start() }
  }

  private static func makePCMFormat(sampleRate: Double) -> AVAudioFormat {
    AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true
    )!
  }

  private static func makeOpusFormat(sampleRate: Double) -> AVAudioFormat? {
    var description = AudioStreamBasicDescription(
      mSampleRate: sampleRate,
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: sampleRate == 24_000 ? 480 : 960,
      mBytesPerFrame: 0,
      mChannelsPerFrame: 1,
      mBitsPerChannel: 0,
      mReserved: 0
    )
    return AVAudioFormat(streamDescription: &description)
  }
}
#else
public final class LiveVoiceAudio: LiveVoiceAudioControlling {
  private let playbackState = LockedPlaybackState()
  public init() {}
  public func start(
    onInput: (@Sendable (Data) -> Void)? = nil,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)? = nil
  ) throws {
    try start(onInput: onInput, onPlaybackAck: onPlaybackAck, onInterruption: nil)
  }
  public func start(
    onInput: (@Sendable (Data) -> Void)? = nil,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)? = nil,
    onInterruption: (@Sendable () -> Void)? = nil
  ) throws {
    throw NSError(
      domain: "OutcomeGo.LiveVoice", code: 1,
      userInfo: [NSLocalizedDescriptionKey: "Live voice audio is only available on iOS."]
    )
  }
  public func holdPlayback(generation: UInt32) {
    _ = playbackState.withLock { $0.hold(generation: generation) }
  }
  public func resumePlayback(generation: UInt32) {
    _ = playbackState.withLock { $0.resume(generation: generation) }
  }
  public func stopPlayback() {
    stopPlayback(through: nil)
  }
  public func stopPlayback(through generation: UInt32?) {
    playbackState.withLock { $0.stop(through: generation) }
  }
  public func playOutputPacket(_ packet: Data, generation: UInt32, sequence: UInt32) {
    _ = playbackState.withLock { $0.prepareSchedule(generation: generation) }
  }
  public func stop() {
    playbackState.withLock { $0.reset() }
  }
  public var isConfigured: Bool { false }
  public var echoCancellationEnabled: Bool { false }
}
#endif
