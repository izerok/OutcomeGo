// Standalone probe: how expensive is it to ship the screen to a remote agent?
// Frames stay in memory. Nothing is written to disk or sent anywhere; only sizes and timings are printed.
//
//   screen-probe shot               single-frame capture latency + JPEG/PNG size
//   screen-probe stream [seconds]   guided activity phases, compares three "send only changes" strategies
//     A  change-gated whole frames: JPEG, at most 2 per second, only when the screen changed
//     B  dirty-region crops: JPEG of the bounding box of ScreenCaptureKit's dirty rects, every changed frame
//     C  video: HEVC and H.264 hardware encode of every delivered frame
import Foundation
import ScreenCaptureKit
import CoreMedia
import CoreVideo
import VideoToolbox
import ImageIO
import UniformTypeIdentifiers

let outputWidth = 1280
let captureFPS = 10

func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

func encodeImage(_ image: CGImage, type: UTType, quality: Double = 0.7) -> Data {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { return Data() }
    let options: [CFString: Any] = type == .jpeg ? [kCGImageDestinationLossyCompressionQuality: quality] : [:]
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    CGImageDestinationFinalize(destination)
    return data as Data
}

func cpuSeconds() -> Double {
    var usage = rusage()
    getrusage(RUSAGE_SELF, &usage)
    let user = Double(usage.ru_utime.tv_sec) + Double(usage.ru_utime.tv_usec) / 1e6
    let system = Double(usage.ru_stime.tv_sec) + Double(usage.ru_stime.tv_usec) / 1e6
    return user + system
}

func mainDisplay() async throws -> SCDisplay {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        print("displays: " + content.displays.map { "id \($0.displayID) \($0.width)x\($0.height)pt" }.joined(separator: ", ") + "; main is id \(CGMainDisplayID())")
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else { throw NSError(domain: "probe", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"]) }
        return display
    } catch {
        print("Could not read the screen: \(error.localizedDescription)")
        print("Grant Screen Recording to this terminal app in System Settings > Privacy & Security > Screen & System Audio Recording, then quit and reopen the terminal.")
        exit(2)
    }
}


/// Filter for the display, leaving out any application whose name contains $EXCLUDE_APP (like freefall's --exclude-app).
func makeFilter(_ display: SCDisplay) async throws -> SCContentFilter {
    guard let needle = ProcessInfo.processInfo.environment["EXCLUDE_APP"], !needle.isEmpty else { return SCContentFilter(display: display, excludingWindows: []) }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let apps = content.applications.filter { $0.applicationName.localizedCaseInsensitiveContains(needle) }
    print("excluding from capture: " + (apps.map { $0.applicationName }.joined(separator: ", ").isEmpty ? "(nothing matched)" : apps.map { $0.applicationName }.joined(separator: ", ")))
    return SCContentFilter(display: display, excludingApplications: apps, exceptingWindows: [])
}

func configuration(width: Int, display: SCDisplay) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let height = Int((Double(width) * Double(display.height) / Double(display.width) / 2).rounded()) * 2
    config.width = width
    config.height = height
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = true
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(captureFPS))
    config.queueDepth = 5
    return config
}

// MARK: shot

func runShot() async throws {
    let display = try await mainDisplay()
    let filter = SCContentFilter(display: display, excludingWindows: [])
    print("display \(display.width)x\(display.height) points")
    print("size            capture ms (p50/max)   jpeg q70 KB   png KB   jpeg encode ms")
    for width in [3840, 1920, 1280, 960] {
        let config = configuration(width: width, display: display)
        config.showsCursor = false
        var captures: [Double] = [], encodes: [Double] = []
        var jpeg = 0, png = 0
        for i in 0..<12 {
            let start = now()
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            let captured = now()
            let jpegData = encodeImage(image, type: .jpeg)
            let encoded = now()
            if i > 0 { captures.append((captured - start) * 1000); encodes.append((encoded - captured) * 1000) } // drop the cold first one
            jpeg = jpegData.count
            if i == 1 { png = encodeImage(image, type: .png).count }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        captures.sort(); encodes.sort()
        let label = "\(width)x\(config.height)"
        print("\(label.padding(toLength: 14, withPad: " ", startingAt: 0)) \(String(format: "%6.0f / %-6.0f", captures[captures.count / 2], captures.last!))          \(String(format: "%6.0f", Double(jpeg) / 1024))      \(String(format: "%6.0f", Double(png) / 1024))   \(String(format: "%6.0f", encodes[encodes.count / 2]))")
    }
}

// MARK: stream

struct PhaseStats {
    var seconds = 0.0
    var cpu = 0.0
    var delivered = 0          // frames ScreenCaptureKit delivered
    var changed = 0            // delivered frames whose pixels really differ from the previous frame
    var idle = 0               // callbacks with no new content
    var dirtyRatio = 0.0       // sum of the union bounding box area / frame area, over delivered frames
    var maxDirtyCoord = 0.0
    var aFrames = 0, aBytes = 0, aMs = 0.0
    var bFrames = 0, bBytes = 0, bMs = 0.0
    var hevcBytes = 0, hevcFrames = 0, hevcKeys = 0
    var h264Bytes = 0, h264Frames = 0, h264Keys = 0
}

final class VideoEncoder {
    var session: VTCompressionSession?
    var bytes = 0, frames = 0, keys = 0
    let lock = NSLock()
    init?(codec: CMVideoCodecType, width: Int, height: Int, bitrate: Int) {
        var created: VTCompressionSession?
        guard VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: codec, encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &created) == noErr, let created else { return nil }
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: captureFPS as CFNumber)
        VTSessionSetProperty(created, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 2 as CFNumber)
        VTCompressionSessionPrepareToEncodeFrames(created)
        session = created
    }
    func encode(_ buffer: CVPixelBuffer, at time: CMTime) {
        guard let session else { return }
        VTCompressionSessionEncodeFrame(session, imageBuffer: buffer, presentationTimeStamp: time, duration: .invalid, frameProperties: nil, infoFlagsOut: nil) { [self] status, _, sample in
            guard status == noErr, let sample else { return }
            let size = CMSampleBufferGetTotalSampleSize(sample)
            var key = true
            if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]], let first = attachments.first {
                key = !(first[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
            }
            lock.lock(); bytes += size; frames += 1; if key { keys += 1 }; lock.unlock()
        }
    }
    func snapshot() -> (Int, Int, Int) { lock.lock(); defer { lock.unlock() }; return (bytes, frames, keys) }
    func finish() { if let session { VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid) } }
}

final class StreamProbe: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "probe.stream")
    let lock = NSLock()
    var stats: [String: PhaseStats] = [:]
    var phase = "warmup"
    var latest: CVPixelBuffer?
    var lastSentVersion = 0, version = 0
    var hevc: VideoEncoder?, h264: VideoEncoder?
    var timer: DispatchSourceTimer?
    var previousSamples: [UInt8] = []

    /// Compares real pixels: a 128x72 sample grid, grouped in 32x18 tiles of 40x40 px. Returns changed tiles and their bounding box.
    func realDiff(_ buffer: CVPixelBuffer) -> (tiles: Int, box: CGRect) {
        CVPixelBufferLockBaseAddress(buffer, .readOnly); defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self) else { return (0, .null) }
        let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer), stride = CVPixelBufferGetBytesPerRow(buffer)
        var samples = [UInt8](); samples.reserveCapacity(128 * 72)
        for gy in 0..<72 { for gx in 0..<128 {
            let p = base + (gy * h / 72) * stride + (gx * w / 128) * 4
            samples.append(UInt8((Int(p[0]) + Int(p[1]) + Int(p[2])) / 3))
        } }
        defer { previousSamples = samples }
        guard previousSamples.count == samples.count else { return (0, .null) }
        var changedTiles = Set<Int>()
        for gy in 0..<72 { for gx in 0..<128 where abs(Int(samples[gy * 128 + gx]) - Int(previousSamples[gy * 128 + gx])) > 6 {
            changedTiles.insert((gy / 4) * 32 + gx / 4)
        } }
        var box = CGRect.null
        for t in changedTiles { box = box.union(CGRect(x: Double(t % 32) * 40, y: Double(t / 32) * 40, width: 40, height: 40)) }
        return (changedTiles.count, box)
    }

    func start(width: Int, height: Int) {
        hevc = VideoEncoder(codec: kCMVideoCodecType_HEVC, width: width, height: height, bitrate: 2_000_000)
        h264 = VideoEncoder(codec: kCMVideoCodecType_H264, width: width, height: height, bitrate: 3_000_000)
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [self] in
            // Strategy A: whole frame, at most every 500 ms, only if something changed since the last one sent.
            guard version != lastSentVersion, let buffer = latest else { return }
            lastSentVersion = version
            let start = now()
            var image: CGImage?
            VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &image)
            guard let image else { return }
            let size = encodeImage(image, type: .jpeg).count
            let elapsed = (now() - start) * 1000
            mutate { $0.aFrames += 1; $0.aBytes += size; $0.aMs += elapsed }
        }
        timer.resume()
        self.timer = timer
    }

    func setPhase(_ name: String) {
        lock.lock(); phase = name; if stats[name] == nil { stats[name] = PhaseStats() }; lock.unlock()
    }
    func finish(_ name: String, seconds: Double, cpu: Double, hevc: (Int, Int, Int), h264: (Int, Int, Int)) {
        lock.lock()
        stats[name]?.seconds = seconds; stats[name]?.cpu = cpu
        stats[name]?.hevcBytes = hevc.0; stats[name]?.hevcFrames = hevc.1; stats[name]?.hevcKeys = hevc.2
        stats[name]?.h264Bytes = h264.0; stats[name]?.h264Frames = h264.1; stats[name]?.h264Keys = h264.2
        lock.unlock()
    }
    func mutate(_ body: (inout PhaseStats) -> Void) {
        lock.lock(); body(&stats[phase, default: PhaseStats()]); lock.unlock()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first,
              let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            mutate { $0.idle += 1 }
            return
        }
        let frameWidth = Double(CVPixelBufferGetWidth(buffer)), frameHeight = Double(CVPixelBufferGetHeight(buffer))
        let diff = realDiff(buffer)
        let didChange = diff.tiles > 0
        if didChange { latest = buffer; version += 1 }
        let bounds = CGRect(x: 0, y: 0, width: frameWidth, height: frameHeight)
        let crop = diff.box.isNull ? CGRect.zero : diff.box.intersection(bounds).integral
        let ratio = Double(diff.tiles) / (32 * 18)

        // Strategy B: when something really changed, encode only the bounding box of the changed tiles.
        let start = now()
        var size = 0
        if didChange {
            var image: CGImage?
            VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &image)
            if let image, let piece = image.cropping(to: crop), crop.width >= 1, crop.height >= 1 { size = encodeImage(piece, type: .jpeg).count }
        }
        let elapsed = (now() - start) * 1000
        let time = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        hevc?.encode(buffer, at: time)
        h264?.encode(buffer, at: time)
        mutate {
            $0.delivered += 1; $0.dirtyRatio += ratio
            if didChange { $0.changed += 1; $0.bFrames += 1; $0.bBytes += size; $0.bMs += elapsed }
        }
    }
}

func say(_ text: String) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    process.arguments = [text]
    try? process.run()
}

func runStream(phaseSeconds: Double) async throws {
    let display = try await mainDisplay()
    let config = configuration(width: outputWidth, display: display)
    let filter = try await makeFilter(display)
    let probe = StreamProbe()
    probe.start(width: config.width, height: config.height)
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    try stream.addStreamOutput(probe, type: .screen, sampleHandlerQueue: probe.queue)
    try await stream.startCapture()

    let phases: [(String, String)] = [
        ("idle", "Do nothing. Do not touch the mouse or keyboard."),
        ("typing", "Type continuously in a text editor, for example TextEdit."),
        ("scrolling", "Scroll a long web page up and down."),
        ("windows", "Switch between windows with Cmd+Tab and open a menu now and then."),
        ("video", "Play a video in a browser window, and keep it playing."),
    ]
    print("Capturing \(outputWidth) px wide at up to \(captureFPS) fps. Each phase lasts \(Int(phaseSeconds)) s, with a 5 s warning before it.")
    for (name, instruction) in phases {
        probe.setPhase("warmup")
        print("\nNext: \(name) - \(instruction)")
        let driver = ProcessInfo.processInfo.environment["AUTO_DRIVER"]
        func run(_ args: [String], wait: Bool) {
            guard let driver else { return }
            let proc = Process(); proc.executableURL = URL(fileURLWithPath: driver); proc.arguments = args
            try? proc.run(); if wait { proc.waitUntilExit() }
        }
        if driver != nil { run(["act", "setup", name], wait: true); try await Task.sleep(nanoseconds: 2_500_000_000) }
        else { say("Next, \(name). \(instruction)"); try await Task.sleep(nanoseconds: 6_000_000_000); say("Go") }
        let cpuStart = cpuSeconds(), wallStart = now()
        let hevc0 = probe.hevc?.snapshot() ?? (0, 0, 0), h2640 = probe.h264?.snapshot() ?? (0, 0, 0)
        probe.setPhase(name)
        run(["act", "run", name, String(Int(phaseSeconds))], wait: false)
        try await Task.sleep(nanoseconds: UInt64(phaseSeconds * 1e9))
        probe.setPhase("warmup")
        let wall = now() - wallStart, cpu = cpuSeconds() - cpuStart
        let hevc1 = probe.hevc?.snapshot() ?? (0, 0, 0), h2641 = probe.h264?.snapshot() ?? (0, 0, 0)
        probe.finish(name, seconds: wall, cpu: cpu,
                     hevc: (hevc1.0 - hevc0.0, hevc1.1 - hevc0.1, hevc1.2 - hevc0.2),
                     h264: (h2641.0 - h2640.0, h2641.1 - h2640.1, h2641.2 - h2640.2))
    }
    try await stream.stopCapture()
    if let driver = ProcessInfo.processInfo.environment["AUTO_DRIVER"] {
        let proc = Process(); proc.executableURL = URL(fileURLWithPath: driver); proc.arguments = ["act", "cleanup", "all"]; try? proc.run(); proc.waitUntilExit()
    }
    probe.timer?.cancel()
    probe.hevc?.finish(); probe.h264?.finish()
    if ProcessInfo.processInfo.environment["AUTO_DRIVER"] == nil { say("Finished") }

    print("\nBandwidth by strategy (kbit/s). Frames: delivered = ScreenCaptureKit reported a change.")
    print("phase      delivered/s changed/s tiles%   A gated JPEG        B changed-tile crops  C HEVC 2M      C H.264 3M    CPU%")
    for (name, _) in phases {
        guard let s = probe.stats[name], s.seconds > 0 else { continue }
        func kbps(_ bytes: Int) -> String { String(format: "%7.0f", Double(bytes) * 8 / 1000 / s.seconds) }
        let dirty = s.delivered > 0 ? s.dirtyRatio / Double(s.delivered) * 100 : 0
        print(String(format: "%@ %9.1f %10.1f %6.1f   ", name.padding(toLength: 10, withPad: " ", startingAt: 0), Double(s.delivered) / s.seconds, Double(s.changed) / s.seconds, dirty)
            + "\(kbps(s.aBytes)) (\(s.aFrames)f)    \(kbps(s.bBytes)) (\(s.bFrames)f)    \(kbps(s.hevcBytes)) (\(s.hevcKeys)k)    \(kbps(s.h264Bytes)) (\(s.h264Keys)k)  "
            + String(format: "%5.1f", s.cpu / s.seconds * 100))
    }
    let totalA = probe.stats.values.reduce(0) { $0 + $1.aFrames }, totalAB = probe.stats.values.reduce(0) { $0 + $1.aBytes }
    if totalA > 0 { print("\nA: mean frame \(totalAB / totalA / 1024) KB (frame is \(config.width)x\(config.height)).") }
    print("Per-strategy encode time: A \(String(format: "%.1f", probe.stats.values.reduce(0.0) { $0 + $1.aMs } / Double(max(1, totalA)))) ms/frame, B \(String(format: "%.1f", probe.stats.values.reduce(0.0) { $0 + $1.bMs } / Double(max(1, probe.stats.values.reduce(0) { $0 + $1.bFrames })))) ms/frame.")
    print("CPU% is the whole probe (capture + all strategies together), as a share of one core.")
}

final class DiagProbe: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "probe.diag")
    var frames = 0, rects = 0, sum = 0.0, pixelChanged = 0.0
    var biggest = CGRect.zero
    var previous: [UInt8] = []
    var secondStart = Probe.now()
    /// Samples a 64x36 grid of luminance values so consecutive frames can be compared by their real pixels.
    func sample(_ buffer: CVPixelBuffer) -> [UInt8] {
        CVPixelBufferLockBaseAddress(buffer, .readOnly); defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self) else { return [] }
        let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer), stride = CVPixelBufferGetBytesPerRow(buffer)
        var out = [UInt8](); out.reserveCapacity(64 * 36)
        for gy in 0..<36 { for gx in 0..<64 {
            let p = base + (gy * h / 36) * stride + (gx * w / 64) * 4
            out.append(UInt8((Int(p[0]) + Int(p[1]) + Int(p[2])) / 3))
        } }
        return out
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let area = Double(CVPixelBufferGetWidth(buffer) * CVPixelBufferGetHeight(buffer))
        var s = 0.0, n = 0
        for item in (info[.dirtyRects] as? [Any] ?? []) {
            guard let r = CGRect(dictionaryRepresentation: item as! CFDictionary) else { continue }
            s += Double(r.width * r.height); n += 1
            if r.width * r.height > biggest.width * biggest.height { biggest = r }
        }
        let now = sample(buffer)
        if previous.count == now.count, !now.isEmpty {
            var changed = 0
            for i in 0..<now.count where abs(Int(now[i]) - Int(previous[i])) > 6 { changed += 1 }
            pixelChanged += Double(changed) / Double(now.count)
        }
        previous = now
        frames += 1; rects += n; sum += min(1, s / area)
        if ProcessInfo.processInfo.environment["DIAG_DUMP"] != nil { /* reserved */ }
        if Probe.now() - secondStart >= 1 {
            let f = Double(max(frames, 1))
            print(String(format: "  frames %2d | rects/frame %4.1f | SCK says dirty %5.1f%% | pixels really changed (sampled) %5.2f%% | largest dirty rect x%.0f y%.0f %.0fx%.0f", frames, Double(rects) / f, sum / f * 100, pixelChanged / f * 100, biggest.minX, biggest.minY, biggest.width, biggest.height))
            frames = 0; rects = 0; sum = 0; pixelChanged = 0; biggest = .zero; secondStart = Probe.now()
        }
    }
}
enum Probe { static func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 } }

func runDiag(seconds: Double) async throws {
    let display = try await mainDisplay()
    let config = configuration(width: outputWidth, display: display)
    let probe = DiagProbe()
    let stream = SCStream(filter: try await makeFilter(display), configuration: config, delegate: nil)
    try stream.addStreamOutput(probe, type: .screen, sampleHandlerQueue: probe.queue)
    try await stream.startCapture()
    print("Hold still: nothing is touched for \(Int(seconds)) s. Cells are in a 1280x720 frame.")
    try await Task.sleep(nanoseconds: UInt64(seconds * 1e9))
    try await stream.stopCapture()
}

let arguments = CommandLine.arguments
do {
    switch arguments.count > 1 ? arguments[1] : "" {
    case "shot": try await runShot()
    case "diag": try await runDiag(seconds: arguments.count > 2 ? Double(arguments[2]) ?? 8 : 8)
    case "stream": try await runStream(phaseSeconds: arguments.count > 2 ? Double(arguments[2]) ?? 20 : 20)
    default: print("usage: screen-probe shot | stream [seconds per phase]")
    }
} catch {
    print("failed: \(error)")
    exit(1)
}
