import XCTest
@testable import OutcomeGoCore

// MARK: - Test Doubles

private final class MockVoiceTransport: LiveVoiceTransport {
  private(set) var sentTexts: [String] = []
  private(set) var sentData: [Data] = []
  private(set) var closed = false

  func sendText(_ text: String) {
    sentTexts.append(text)
  }

  func sendData(_ data: Data) {
    sentData.append(data)
  }

  func close() {
    closed = true
  }

  func decodedControls() -> [[String: Any]] {
    sentTexts.compactMap { text in
      guard let data = text.data(using: .utf8),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { return nil }
      return object
    }
  }
}

private final class MockVoiceAudio: LiveVoiceAudioControlling {
  var isConfigured = true
  var echoCancellationEnabled = true
  private(set) var heldGenerations: [UInt32] = []
  private(set) var resumedGenerations: [UInt32] = []
  private(set) var stoppedThrough: [UInt32?] = []
  private(set) var playedPackets: [(generation: UInt32, sequence: UInt32, bytes: Int)] = []
  private(set) var stopped = false

  func start(
    onInput: (@Sendable (Data) -> Void)?,
    onPlaybackAck: (@Sendable (UInt32, UInt32) -> Void)?,
    onInterruption: (@Sendable () -> Void)?
  ) throws {
    isConfigured = true
  }

  func holdPlayback(generation: UInt32) {
    heldGenerations.append(generation)
  }

  func resumePlayback(generation: UInt32) {
    resumedGenerations.append(generation)
  }

  func stopPlayback(through generation: UInt32?) {
    stoppedThrough.append(generation)
  }

  func playOutputPacket(_ packet: Data, generation: UInt32, sequence: UInt32) {
    playedPackets.append((generation, sequence, packet.count))
  }

  func stop() {
    stopped = true
    isConfigured = false
  }
}

// MARK: - Existing Reducer Tests

final class LiveVoiceSessionTests: XCTestCase {
  func testBargeInStopsCurrentGeneration() {
    let initial = LiveVoiceSnapshot(sessionID: "s", state: .speaking, generation: 3)
    let next = reduceLiveVoice(initial, command: .bargeIn(4))
    XCTAssertEqual(next.state, .interrupted)
    XCTAssertEqual(next.generation, 4)
  }

  func testFinalTranscriptMovesToProcessing() {
    let next = reduceLiveVoice(LiveVoiceSnapshot(sessionID: "s"), command: .final("hello"))
    XCTAssertEqual(next.state, .processing)
    XCTAssertEqual(next.partialTranscript, "")
  }

  // MARK: - Spec 002.2 Capability Negotiation & Protocol

  @MainActor
  func testHelloSendsFeaturesAndInputModeWhenServerSupportsCapabilities() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(
      sessionID: "sess-1",
      audio: audio,
      transport: transport,
      preferredInputMode: .hold,
      serverSupportsCapabilities: true
    )

    session.sendHello()

    let controls = transport.decodedControls()
    XCTAssertEqual(controls.count, 1)
    XCTAssertEqual(controls[0]["type"] as? String, "hello")
    XCTAssertEqual(controls[0]["echoCancellation"] as? Bool, true)
    XCTAssertEqual(controls[0]["inputMode"] as? String, "hold")
    let features = controls[0]["features"] as? [String]
    XCTAssertEqual(features, ["splitSpeech", "pauseOutput", "pushToTalk", "managedModels"])
  }

  @MainActor
  func testHelloOmitsSpec0022FieldsOnLegacyServer() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(
      sessionID: "sess-legacy",
      audio: audio,
      transport: transport,
      preferredInputMode: .hold,
      serverSupportsCapabilities: false
    )

    session.sendHello()

    let controls = transport.decodedControls()
    XCTAssertEqual(controls.count, 1)
    XCTAssertEqual(controls[0]["type"] as? String, "hello")
    XCTAssertNil(controls[0]["features"])
    XCTAssertNil(controls[0]["inputMode"])
  }

  @MainActor
  func testReadyParsesCapabilitiesVadFallbackAndKeepsMicMutedWhenPttUnsupported() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(
      sessionID: "sess-2",
      audio: audio,
      transport: transport,
      preferredInputMode: .hold,
      serverSupportsCapabilities: true
    )

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-2","sequence":0,"echoCancellation":true,"features":["pauseOutput"],"vadMode":"energy","vadFallbackReason":"silero_model_missing"}
    """)

    XCTAssertEqual(session.snapshot.state, .listening)
    XCTAssertEqual(session.snapshot.negotiatedFeatures, Set(["pauseOutput"]))
    XCTAssertEqual(session.snapshot.inputMode, .open)
    XCTAssertEqual(session.snapshot.vadMode, .energy)
    XCTAssertEqual(session.snapshot.vadFallbackReason, "silero_model_missing")
    // Device preferred hold mode, server did not negotiate pushToTalk -> mic stays muted.
    XCTAssertTrue(session.microphoneMuted)
    XCTAssertNotNil(session.snapshot.statusNotice)
    XCTAssertEqual(transport.decodedControls().last?["type"] as? String, "client_ready")

    // Unknown optional server events must be ignored cleanly without breaking state.
    session.handle("""
    {"type":"telemetry.unknown","version":1,"sessionId":"sess-2","sequence":1,"extra":123}
    """)
    XCTAssertEqual(session.snapshot.state, .listening)
    XCTAssertEqual(session.snapshot.vadFallbackReason, "silero_model_missing")
  }

  // MARK: - Output Hold / Resume & Playback Cursor

  func testPlaybackStatePreservesCursorWhileHeldAndDropsOnStop() {
    var state = LiveVoicePlaybackState()
    let initialEpoch = state.epoch

    XCTAssertTrue(state.onBufferPlayed(epoch: initialEpoch, generation: 5, sequence: 1))
    XCTAssertTrue(state.hold(generation: 5))
    XCTAssertEqual(state.heldGeneration, 5)

    // While held, playback.ack must NOT advance immediately.
    XCTAssertFalse(state.onBufferPlayed(epoch: initialEpoch, generation: 5, sequence: 2))
    XCTAssertEqual(state.pendingHeldAckCount, 1)

    // Mismatched generation does not resume.
    let wrongResume = state.resume(generation: 6)
    XCTAssertFalse(wrongResume.resumed)
    XCTAssertEqual(state.heldGeneration, 5)

    // Matching generation resumes and flushes deferred acks in order.
    let goodResume = state.resume(generation: 5)
    XCTAssertTrue(goodResume.resumed)
    XCTAssertNil(state.heldGeneration)
    XCTAssertEqual(goodResume.flushedAcks.count, 1)
    XCTAssertEqual(goodResume.flushedAcks.first?.0, 5)
    XCTAssertEqual(goodResume.flushedAcks.first?.1, 2)

    // Holding then stopping generation 5 drops all held state and rejects stale callbacks.
    XCTAssertTrue(state.hold(generation: 5))
    XCTAssertFalse(state.onBufferPlayed(epoch: initialEpoch, generation: 5, sequence: 3))
    state.stop(through: 5)
    XCTAssertNil(state.heldGeneration)
    XCTAssertEqual(state.stoppedGeneration, 5)
    XCTAssertFalse(state.onBufferPlayed(epoch: initialEpoch, generation: 5, sequence: 4))
    XCTAssertFalse(state.hold(generation: 5))
    XCTAssertFalse(state.resume(generation: 5).resumed)
  }

  @MainActor
  func testSessionOutputHoldResumeAndBargeInPreserveGenerationBoundaries() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(sessionID: "sess-hold", audio: audio, transport: transport)

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-hold","sequence":0,"echoCancellation":true,"features":["pauseOutput","pushToTalk"],"inputMode":"open"}
    """)
    session.handle("""
    {"type":"audio.started","version":1,"sessionId":"sess-hold","sequence":1,"turnId":"t1","generation":4,"speakerBotId":"bot-1"}
    """)
    XCTAssertEqual(session.snapshot.state, .speaking)
    XCTAssertEqual(session.snapshot.speakerBotID, "bot-1")

    // Hold generation 4 preserves generation & speakerBotID and pauses audio.
    session.handle("""
    {"type":"output.hold","version":1,"sessionId":"sess-hold","sequence":2,"generation":4,"turnId":"t1"}
    """)
    XCTAssertEqual(session.snapshot.state, .outputPaused)
    XCTAssertEqual(session.snapshot.outputHeldGeneration, 4)
    XCTAssertEqual(session.snapshot.speakerBotID, "bot-1")
    XCTAssertEqual(audio.heldGenerations, [4])

    // Stale resume for another generation is ignored.
    session.handle("""
    {"type":"output.resume","version":1,"sessionId":"sess-hold","sequence":3,"generation":3,"turnId":"t1"}
    """)
    XCTAssertEqual(session.snapshot.outputHeldGeneration, 4)
    XCTAssertTrue(audio.resumedGenerations.isEmpty)

    // Matching resume restores speaking state from exact cursor.
    session.handle("""
    {"type":"output.resume","version":1,"sessionId":"sess-hold","sequence":4,"generation":4,"turnId":"t1"}
    """)
    XCTAssertEqual(session.snapshot.state, .speaking)
    XCTAssertNil(session.snapshot.outputHeldGeneration)
    XCTAssertEqual(audio.resumedGenerations, [4])

    // Hold again, then barge_in stops generation 4 and drops frames <= 4.
    session.handle("""
    {"type":"output.hold","version":1,"sessionId":"sess-hold","sequence":5,"generation":4,"turnId":"t1"}
    """)
    session.handle("""
    {"type":"barge_in","version":1,"sessionId":"sess-hold","sequence":6,"turnId":"t2","generation":4}
    """)
    XCTAssertEqual(session.snapshot.state, .interrupted)
    XCTAssertNil(session.snapshot.outputHeldGeneration)
    XCTAssertNil(session.snapshot.speakerBotID)
    XCTAssertEqual(audio.stoppedThrough.last ?? nil, 4)

    // Late output.resume or audio frame for stopped generation 4 must be dropped.
    session.handle("""
    {"type":"output.resume","version":1,"sessionId":"sess-hold","sequence":7,"generation":4,"turnId":"t1"}
    """)
    XCTAssertEqual(audio.resumedGenerations, [4])

    let staleFrame = session.encodeFrame(kind: 2, generation: 4, sequence: 10, timestamp: 100, payload: Data([1, 2, 3]))
    session.handleOutput(staleFrame)
    XCTAssertTrue(audio.playedPackets.isEmpty)

    let freshFrame = session.encodeFrame(kind: 2, generation: 5, sequence: 1, timestamp: 120, payload: Data([4, 5, 6, 7]))
    session.handleOutput(freshFrame)
    XCTAssertEqual(audio.playedPackets.count, 1)
    XCTAssertEqual(audio.playedPackets.first?.generation, 5)
  }

  @MainActor
  func testModelStatusUpdatesSnapshot() {
    let session = LiveVoiceSession(sessionID: "sess-model", audio: MockVoiceAudio(), transport: MockVoiceTransport())
    session.handle("""
    {"type":"model.status","version":1,"sessionId":"sess-model","sequence":0,"stage":"stt","status":"loading","modelId":"sensevoice-small-int8"}
    """)
    XCTAssertEqual(session.snapshot.modelLoadingStatus?.stage, "stt")
    XCTAssertEqual(session.snapshot.modelLoadingStatus?.status, "loading")
    XCTAssertEqual(session.snapshot.modelLoadingStatus?.modelID, "sensevoice-small-int8")

    session.handle("""
    {"type":"model.status","version":1,"sessionId":"sess-model","sequence":1,"stage":"stt","status":"ready","modelId":"sensevoice-small-int8"}
    """)
    XCTAssertEqual(session.snapshot.modelLoadingStatus?.status, "ready")
  }

  // MARK: - Push-to-Talk Press, End, Cancel, Deduplication, Interruption & Uplink Gating

  @MainActor
  func testPushToTalkLifecycleDeduplicationUplinkGatingAndInterruption() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(
      sessionID: "sess-ptt",
      audio: audio,
      transport: transport,
      preferredInputMode: .open,
      serverSupportsCapabilities: true
    )

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-ptt","sequence":0,"echoCancellation":true,"features":["pauseOutput","pushToTalk"],"inputMode":"open"}
    """)

    // Request mode switch to hold; mode does not change until input.mode_ack(accepted: true).
    session.setInputMode(.hold)
    XCTAssertEqual(session.snapshot.inputMode, .open)
    XCTAssertEqual(transport.decodedControls().last?["type"] as? String, "input.mode")
    XCTAssertEqual(transport.decodedControls().last?["mode"] as? String, "hold")

    // Rejected ack keeps old mode and records reason.
    session.handle("""
    {"type":"input.mode_ack","version":1,"sessionId":"sess-ptt","sequence":1,"mode":"open","accepted":false,"reason":"Turn in progress"}
    """)
    XCTAssertEqual(session.snapshot.inputMode, .open)
    XCTAssertEqual(session.snapshot.statusNotice, "Turn in progress")

    // Accepted ack activates hold mode.
    session.handle("""
    {"type":"input.mode_ack","version":1,"sessionId":"sess-ptt","sequence":2,"mode":"hold","accepted":true}
    """)
    XCTAssertEqual(session.snapshot.inputMode, .hold)
    XCTAssertNil(session.snapshot.statusNotice)

    // In hold mode, audio frames are NOT sent while idle.
    session.sendInputOpus(Data([0xAA, 0xBB]))
    XCTAssertTrue(transport.sentData.isEmpty)

    // Start PTT press.
    let press1 = session.startPushToTalk(pressID: "press-1")
    XCTAssertEqual(press1, "press-1")
    XCTAssertEqual(session.snapshot.activePttPressId, "press-1")

    // Duplicate press while active is deduplicated.
    XCTAssertNil(session.startPushToTalk(pressID: "press-dup"))
    XCTAssertEqual(session.snapshot.activePttPressId, "press-1")
    let pttStarts = transport.decodedControls().filter { ($0["type"] as? String) == "ptt.start" }
    XCTAssertEqual(pttStarts.count, 1)

    // Audio frames ARE transmitted while press is active.
    session.sendInputOpus(Data([0x11, 0x22, 0x33]))
    XCTAssertEqual(transport.sentData.count, 1)

    // Stale pressId release is ignored.
    session.endPushToTalk(pressID: "stale-press")
    XCTAssertEqual(session.snapshot.activePttPressId, "press-1")

    // Matching release ends press once; duplicate release is ignored.
    session.endPushToTalk(pressID: "press-1")
    session.endPushToTalk(pressID: "press-1")
    XCTAssertNil(session.snapshot.activePttPressId)
    let pttEnds = transport.decodedControls().filter { ($0["type"] as? String) == "ptt.end" }
    XCTAssertEqual(pttEnds.count, 1)
    XCTAssertEqual(pttEnds[0]["pressId"] as? String, "press-1")

    // After release, audio frames are blocked again.
    session.sendInputOpus(Data([0x44, 0x55]))
    XCTAssertEqual(transport.sentData.count, 1)

    // Lifecycle interruption (app background / audio interruption) auto-cancels active press.
    let press2 = session.startPushToTalk(pressID: "press-2")
    XCTAssertEqual(press2, "press-2")
    session.handleLifecycleInterruption()
    XCTAssertNil(session.snapshot.activePttPressId)
    let pttCancels = transport.decodedControls().filter { ($0["type"] as? String) == "ptt.cancel" }
    XCTAssertEqual(pttCancels.count, 1)
    XCTAssertEqual(pttCancels[0]["pressId"] as? String, "press-2")
  }

  // MARK: - Settings Parsing, Enterprise Workspace Guard & Legacy Server Fallback

  func testSettingsParsingEnterpriseHidingAndPutGuard() throws {
    let enterpriseJSON = """
    {
      "enabled": true,
      "defaultProvider": "volcengine",
      "providers": {
        "volcengine": {"configured": false, "stt": false, "tts": false, "baseUrl": null},
        "deepgram": {"configured": false, "stt": false, "tts": false, "baseUrl": null}
      },
      "sttModel": "",
      "ttsModel": "",
      "voice": "",
      "language": "",
      "narrationModel": "",
      "capabilities": {"splitSpeech": false, "pauseOutput": true, "pushToTalk": true, "managedModels": false},
      "interaction": {"endSilenceMs": 650, "vad": "energy", "allowInterrupt": true, "recoverNoise": true},
      "routing": null,
      "workspaceScope": "enterprise"
    }
    """
    let view = try JSONDecoder().decode(VoiceSettingsView.self, from: Data(enterpriseJSON.utf8))
    XCTAssertTrue(view.isEnterpriseWorkspace)
    XCTAssertFalse(view.shouldShowModelControls)
    XCTAssertFalse(view.supportsSplitSpeech)
    XCTAssertFalse(view.supportsManagedModels)
    XCTAssertTrue(view.supportsPushToTalk)

    let draft = VoiceSettingsDraft(from: view)
    XCTAssertThrowsError(try draft.buildPutPayload(against: view))
  }

  func testLegacyServerSettingsOmitsSpec0022FieldsOnPut() throws {
    let legacyJSON = """
    {
      "enabled": true,
      "defaultProvider": "volcengine",
      "providers": {
        "volcengine": {"configured": true, "stt": true, "tts": true, "baseUrl": "https://openspeech.bytedance.com", "sttUrl": null, "ttsUrl": null, "sttResourceId": "res-stt", "ttsResourceId": "res-tts", "apiKeySuffix": "1234"},
        "deepgram": {"configured": false, "stt": false, "tts": false, "baseUrl": "https://api.deepgram.com"}
      },
      "sttModel": "bigmodel",
      "ttsModel": "",
      "voice": "zh_female_vv_uranus_bigtts",
      "language": "zh-CN",
      "narrationModel": ""
    }
    """
    let view = try JSONDecoder().decode(VoiceSettingsView.self, from: Data(legacyJSON.utf8))
    XCTAssertTrue(view.isLegacyServer)
    XCTAssertFalse(view.isEnterpriseWorkspace)

    var draft = VoiceSettingsDraft(from: view)
    draft.voice = "zh_male_custom"
    let payload = try draft.buildPutPayload(against: view)
    XCTAssertEqual(payload["enabled"].bool, true)
    XCTAssertEqual(payload["voice"].string, "zh_male_custom")
    XCTAssertEqual(payload["interaction"], .null)
    XCTAssertEqual(payload["routing"], .null)
  }

  func testPersonalWorkspaceSettingsPayloadLocalOnlyValidationAndKeyClearOnUrlChange() throws {
    let personalJSON = """
    {
      "enabled": true,
      "defaultProvider": "volcengine",
      "providers": {
        "volcengine": {"configured": true, "stt": true, "tts": true, "baseUrl": "https://openspeech.bytedance.com", "apiKeySuffix": "9999"},
        "deepgram": {"configured": false, "stt": false, "tts": false, "baseUrl": "https://api.deepgram.com"}
      },
      "sttModel": "",
      "ttsModel": "",
      "voice": "",
      "language": "zh-CN",
      "narrationModel": "",
      "capabilities": {"splitSpeech": true, "pauseOutput": true, "pushToTalk": true, "managedModels": true},
      "interaction": {"endSilenceMs": 900, "vad": "silero", "allowInterrupt": true, "recoverNoise": true},
      "routing": {
        "localOnly": false,
        "retention": "balanced",
        "stt": {"kind": "compatible", "baseUrl": "http://asr-a:8000/v1", "model": "whisper", "language": "zh", "apiKeyConfigured": true, "apiKeySuffix": "abcd"},
        "tts": {"kind": "volcengine", "baseUrl": null, "model": "", "voice": "zh_female_vv_uranus_bigtts", "language": "zh-CN"}
      },
      "effectiveRoute": {
        "localOnly": false,
        "stt": {"kind": "compatible", "model": "whisper", "language": "zh", "available": true, "dataLocation": "custom_compatible"},
        "tts": {"kind": "volcengine", "model": "", "voice": "zh_female_vv_uranus_bigtts", "language": "zh-CN", "available": true, "dataLocation": "cloud"}
      },
      "workspaceScope": "personal"
    }
    """
    let view = try JSONDecoder().decode(VoiceSettingsView.self, from: Data(personalJSON.utf8))
    XCTAssertFalse(view.isLegacyServer)
    XCTAssertFalse(view.isEnterpriseWorkspace)
    XCTAssertEqual(view.effectiveRoute?.stt.dataLocation, .customCompatible)
    XCTAssertEqual(view.effectiveRoute?.tts.dataLocation, .cloud)

    // Changing compatible baseUrl without entering a new key clears the saved key (sends null).
    var draft = VoiceSettingsDraft(from: view)
    draft.sttBaseUrl = "http://asr-b:8000/v1"
    let payload = try draft.buildPutPayload(against: view)
    XCTAssertEqual(payload["routing"]["stt"]["baseUrl"].string, "http://asr-b:8000/v1")
    XCTAssertEqual(payload["routing"]["stt"]["apiKey"], .null)
    XCTAssertEqual(payload["interaction"]["endSilenceMs"].int, 900)
    XCTAssertEqual(payload["interaction"]["vad"].string, "silero")

    // Out-of-bounds endSilenceMs is rejected.
    draft.interaction.endSilenceMs = 200
    XCTAssertThrowsError(try draft.buildPutPayload(against: view))
    draft.interaction.endSilenceMs = 6_000
    XCTAssertThrowsError(try draft.buildPutPayload(against: view))

    // Local-only mode forces both stt and tts kinds to managed.
    draft.interaction.endSilenceMs = 1_200
    draft.localOnly = true
    draft.sttKind = .volcengine
    draft.ttsKind = .deepgram
    let localPayload = try draft.buildPutPayload(against: view)
    XCTAssertEqual(localPayload["routing"]["localOnly"].bool, true)
    XCTAssertEqual(localPayload["routing"]["stt"]["kind"].string, "managed")
    XCTAssertEqual(localPayload["routing"]["tts"]["kind"].string, "managed")
  }

  func testCheckResultAndLocalModelsResponseDecoding() throws {
    let checkJSON = """
    {"stage":"stt","ok":true,"latencyMs":142,"code":"ok"}
    """
    let check = try JSONDecoder().decode(VoiceCheckResult.self, from: Data(checkJSON.utf8))
    XCTAssertEqual(check.stage, "stt")
    XCTAssertTrue(check.ok)
    XCTAssertEqual(check.latencyMs, 142)

    let modelsJSON = """
    {
      "available": true,
      "health": "ready",
      "catalogVersion": "2026-12-15",
      "retention": "balanced",
      "models": [
        {
          "id": "sensevoice-small-int8",
          "task": "stt",
          "name": "SenseVoice Small",
          "version": "1.0",
          "languages": ["zh", "en"],
          "license": "MIT",
          "platforms": ["linux/amd64"],
          "verified": true,
          "recommended": true,
          "sizeBytes": 1000,
          "downloadedBytes": 250,
          "diskStatus": "downloading",
          "memoryStatus": "unloaded",
          "activeLeases": 0,
          "error": null
        }
      ]
    }
    """
    let models = try JSONDecoder().decode(VoiceLocalModelsResponse.self, from: Data(modelsJSON.utf8))
    XCTAssertTrue(models.available)
    XCTAssertEqual(models.health, "ready")
    XCTAssertEqual(models.models.count, 1)
    XCTAssertEqual(models.models[0].downloadProgress, 0.25, accuracy: 0.0001)
  }

  // MARK: - Review Fixes Verification

  @MainActor
  func testRecoverableErrorsPreserveCallStateAndClearPttWhenRequired() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(
      sessionID: "sess-err",
      audio: audio,
      transport: transport,
      preferredInputMode: .hold,
      serverSupportsCapabilities: true
    )

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-err","sequence":0,"echoCancellation":true,"features":["pauseOutput","pushToTalk"],"inputMode":"hold"}
    """)
    _ = session.startPushToTalk(pressID: "p-1")
    XCTAssertEqual(session.snapshot.activePttPressId, "p-1")

    // Recoverable PTT-clearing error keeps call listening, clears PTT press, and shows notice.
    session.handle("""
    {"type":"error","version":1,"sessionId":"sess-err","sequence":1,"code":"voice_stop_required","message":"Stop playback before speaking.","retryable":true}
    """)
    XCTAssertEqual(session.snapshot.state, .listening)
    XCTAssertNil(session.snapshot.activePttPressId)
    XCTAssertFalse(session.snapshot.userSpeaking)
    XCTAssertEqual(session.snapshot.statusNotice, "Stop playback before speaking.")

    // Recoverable TTS error even if retryable=false does not kill active call.
    session.handle("""
    {"type":"error","version":1,"sessionId":"sess-err","sequence":2,"code":"voice_tts_failed","message":"TTS temporarily failed","retryable":false}
    """)
    XCTAssertEqual(session.snapshot.state, .listening)
    XCTAssertEqual(session.snapshot.statusNotice, "TTS temporarily failed")

    // Fatal non-retryable error transitions to .failed.
    session.handle("""
    {"type":"error","version":1,"sessionId":"sess-err","sequence":3,"code":"voice_codec_unavailable","message":"Codec fatal failure","retryable":false}
    """)
    XCTAssertEqual(session.snapshot.state, .failed("Codec fatal failure"))
  }

  @MainActor
  func testStaleReplyMessageAndAudioStartedAreDroppedAfterBargeIn() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    let session = LiveVoiceSession(sessionID: "sess-stale", audio: audio, transport: transport)

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-stale","sequence":0,"echoCancellation":true,"features":["pauseOutput"]}
    """)
    session.handle("""
    {"type":"barge_in","version":1,"sessionId":"sess-stale","sequence":1,"turnId":"t2","generation":4}
    """)

    // Stale reply.message with generation <= 4 must be ignored (Req 3.2).
    session.handle("""
    {"type":"reply.message","version":1,"sessionId":"sess-stale","sequence":2,"turnId":"t1","messageId":"m-old","text":"Stale reply","generation":4,"speakerBotId":"bot-1"}
    """)
    session.handle("""
    {"type":"audio.started","version":1,"sessionId":"sess-stale","sequence":3,"turnId":"t1","generation":3,"speakerBotId":"bot-1"}
    """)
    XCTAssertTrue(session.snapshot.transcript.isEmpty)
    XCTAssertEqual(session.snapshot.state, .interrupted)
    XCTAssertNil(session.snapshot.speakerBotID)

    // Strictly newer generation 5 is accepted.
    session.handle("""
    {"type":"reply.message","version":1,"sessionId":"sess-stale","sequence":4,"turnId":"t2","messageId":"m-new","text":"Fresh reply","generation":5,"speakerBotId":"bot-1"}
    """)
    XCTAssertEqual(session.snapshot.transcript.count, 1)
    XCTAssertEqual(session.snapshot.transcript.first?.text, "Fresh reply")
    XCTAssertEqual(session.snapshot.state, .speaking)
  }

  @MainActor
  func testCancelTurnSendsControlStopsAudioAndReportsRealAecInHello() {
    let transport = MockVoiceTransport()
    let audio = MockVoiceAudio()
    audio.echoCancellationEnabled = false
    let session = LiveVoiceSession(
      sessionID: "sess-cancel",
      audio: audio,
      transport: transport,
      preferredInputMode: .open,
      serverSupportsCapabilities: true
    )

    session.sendHello()
    XCTAssertEqual(session.snapshot.echoCancellationEnabled, false)
    XCTAssertEqual(transport.decodedControls().first?["echoCancellation"] as? Bool, false)

    session.handle("""
    {"type":"ready","version":1,"sessionId":"sess-cancel","sequence":0,"echoCancellation":false,"features":["pauseOutput"]}
    """)
    session.handle("""
    {"type":"audio.started","version":1,"sessionId":"sess-cancel","sequence":1,"turnId":"t1","generation":2,"speakerBotId":"bot-1"}
    """)
    session.handle("""
    {"type":"output.hold","version":1,"sessionId":"sess-cancel","sequence":2,"generation":2,"turnId":"t1"}
    """)
    XCTAssertEqual(session.snapshot.state, .outputPaused)

    session.cancelTurn()
    XCTAssertEqual(session.snapshot.state, .listening)
    XCTAssertNil(session.snapshot.outputHeldGeneration)
    XCTAssertNil(session.snapshot.speakerBotID)
    XCTAssertEqual(audio.stoppedThrough.last ?? nil, 2)
    XCTAssertEqual(transport.decodedControls().last?["type"] as? String, "cancel_turn")
  }

  func testVoiceKeyLinksAreLimitedToHostedProviders() {
    XCTAssertEqual(VoiceRouteKind.gemini.apiKeyURL?.absoluteString, "https://aistudio.google.com/apikey")
    XCTAssertEqual(VoiceRouteKind.deepgram.apiKeyURL?.absoluteString, "https://console.deepgram.com/signup?jump=keys")
    XCTAssertEqual(VoiceRouteKind.volcengine.apiKeyURL?.absoluteString, "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default")
    XCTAssertNil(VoiceRouteKind.managed.apiKeyURL)
    XCTAssertNil(VoiceRouteKind.compatible.apiKeyURL)
  }

  func testGeminiVoiceDecodesSharedRoutingAndUsesOneKey() throws {
    let view = VoiceSettingsView(
      enabled: true,
      defaultProvider: "volcengine",
      providers: ["gemini": VoiceProviderSettingsView()],
      capabilities: VoiceCapabilities(splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true),
      routing: VoiceRoutingView(stt: VoiceStageRouteView(kind: .gemini), tts: VoiceStageRouteView(kind: .gemini, voice: "Kore"))
    )
    let decoded = try JSONDecoder().decode(VoiceSettingsView.self, from: JSONEncoder().encode(view))
    var draft = VoiceSettingsDraft(from: decoded)
    draft.geminiApiKey = " test-key "
    let body = try draft.buildPutPayload(against: decoded)
    XCTAssertEqual(body["geminiApiKey"].string, "test-key")
    XCTAssertEqual(body["routing"]["stt"]["kind"].string, "gemini")
    XCTAssertEqual(body["routing"]["tts"]["voice"].string, "Kore")
    draft.setTtsKind(.compatible)
    XCTAssertEqual(draft.ttsVoice, "")
  }

  func testSwitchingSttAndTtsKindsResetsIncompatibleModelsVoicesAndKeys() {
    let view = VoiceSettingsView(
      enabled: true,
      defaultProvider: "volcengine",
      sttModel: "bigmodel",
      ttsModel: "",
      voice: "zh_female_vv_uranus_bigtts",
      language: "zh-CN",
      capabilities: VoiceCapabilities(splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true),
      workspaceScope: .personal
    )
    var draft = VoiceSettingsDraft(from: view)
    draft.sttApiKey = "secret-stt"
    draft.ttsApiKey = "secret-tts"

    draft.setSttKind(.managed)
    draft.setTtsKind(.managed)

    XCTAssertEqual(draft.sttKind, .managed)
    XCTAssertEqual(draft.sttRouteModel, "sensevoice-small-int8")
    XCTAssertEqual(draft.sttApiKey, "")
    XCTAssertEqual(draft.ttsKind, .managed)
    XCTAssertEqual(draft.ttsRouteModel, "kokoro-multi-lang-v1_1")
    XCTAssertEqual(draft.ttsVoice, "zf_001")
    XCTAssertEqual(draft.ttsApiKey, "")

    // Switching from managed to compatible clears managed IDs.
    draft.setSttKind(.compatible)
    draft.setTtsKind(.compatible)
    XCTAssertEqual(draft.sttRouteModel, "")
    XCTAssertEqual(draft.ttsRouteModel, "")
    XCTAssertEqual(draft.ttsVoice, "")
  }

  func testPlaybackStateAutoClearsHeldGenerationOnStrictlyNewerGeneration() {
    var state = LiveVoicePlaybackState()
    XCTAssertTrue(state.hold(generation: 4))
    XCTAssertEqual(state.heldGeneration, 4)

    // Same generation remains held.
    let sameGen = state.prepareSchedule(generation: 4)
    XCTAssertEqual(sameGen?.isHeld, true)
    XCTAssertEqual(state.heldGeneration, 4)

    // Strictly newer generation auto-clears heldGeneration so it plays immediately.
    let newerGen = state.prepareSchedule(generation: 5)
    XCTAssertEqual(newerGen?.isHeld, false)
    XCTAssertNil(state.heldGeneration)
  }
}

final class LiveVoiceGroupCallTests: XCTestCase {
  func testPartialTranscriptMarksTheUserAsSpeakingUntilItIsFinal() {
    var snapshot = LiveVoiceSnapshot(sessionID: "s")
    snapshot = reduceLiveVoice(snapshot, command: .partial("你们两个"))
    XCTAssertTrue(snapshot.userSpeaking)
    snapshot = reduceLiveVoice(snapshot, command: .final("你们两个各说一句"))
    XCTAssertFalse(snapshot.userSpeaking)
  }

  func testAnEmptyPartialWithdrawsATurnTheServerDiscardedAsNoise() {
    var snapshot = LiveVoiceSnapshot(sessionID: "s", userSpeaking: true)
    snapshot = reduceLiveVoice(snapshot, command: .partial(""))
    XCTAssertFalse(snapshot.userSpeaking)
  }

  func testBargeInAndStopClearWhoIsSpeaking() {
    let speaking = LiveVoiceSnapshot(sessionID: "s", state: .speaking, generation: 3, speakerBotID: "bot-a")
    XCTAssertNil(reduceLiveVoice(speaking, command: .bargeIn(4)).speakerBotID)
    XCTAssertNil(reduceLiveVoice(speaking, command: .stopped(4)).speakerBotID)
  }

  func testTranscriptLineRemembersWhichBotSpoke() {
    let line = LiveVoiceTranscript(id: "m1", role: .assistant, text: "我站正方。", speakerBotID: "bot-a")
    XCTAssertEqual(line.speakerBotID, "bot-a")
    XCTAssertNil(LiveVoiceTranscript(id: "u1", role: .user, text: "hi").speakerBotID)
  }
}
