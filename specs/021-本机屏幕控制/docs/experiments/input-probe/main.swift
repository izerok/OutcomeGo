// Experiment 0.6: can a native helper inject input and drive Accessibility, and what does it need?
// It only ever drives its own fixture window (launched by this same binary in a second process),
// never any other application. Nothing is written to disk.
//
//   input-probe perms [--prompt]   report the permissions this process has (--prompt asks macOS for them)
//   input-probe drive              click/type via CGEvent, press/set via Accessibility, event tap, secure-field read
//   input-probe listen             interactive: detect Esc twice and real mouse movement through a listen-only tap
//   input-probe fixture            (internal) the test window that `drive` talks to
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Carbon

setvbuf(stdout, nil, _IOLBF, 0)
let marker: Int64 = 0x4F43474F // tags events this process injects, so a tap can tell them from the user's
func say(_ text: String) { let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/say"); p.arguments = [text]; try? p.run() }
func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
func line(_ label: String, _ value: String) { print("  \(label.padding(toLength: 44, withPad: " ", startingAt: 0)) \(value)") }
func verdict(_ ok: Bool) -> String { ok ? "PASS" : "FAIL" }

// MARK: permissions

func printPermissions(prompt: Bool) {
    let ax = prompt ? AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) : AXIsProcessTrusted()
    print("Permissions of this process (macOS attributes them to the app that launched it, here the terminal):")
    line("Accessibility (AXIsProcessTrusted)", ax ? "granted" : "NOT granted")
    line("Screen Recording (CGPreflightScreenCaptureAccess)", CGPreflightScreenCaptureAccess() ? "granted" : "NOT granted")
    line("Post events (CGPreflightPostEventAccess)", CGPreflightPostEventAccess() ? "granted" : "NOT granted")
    line("Input Monitoring (CGPreflightListenEventAccess)", CGPreflightListenEventAccess() ? "granted" : "NOT granted")
    if prompt {
        _ = CGRequestPostEventAccess()
        _ = CGRequestListenEventAccess()
    }
}

// MARK: fixture window (second process)

final class FixtureDelegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var window: NSWindow!
    var views: [String: NSView] = [:]
    func emit(_ dict: [String: Any]) {
        var d = dict; d["t"] = nowMs()
        if let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) { print(s) }
    }
    @objc func pressed(_ sender: NSButton) { emit(["e": "press", "id": sender.identifier?.rawValue ?? "?"]) }
    func controlTextDidChange(_ obj: Notification) {
        if let field = obj.object as? NSTextField { emit(["e": "text", "id": field.identifier?.rawValue ?? "?", "v": field.stringValue]) }
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let screen = NSScreen.screens[0]
        let frame = NSRect(x: screen.frame.maxX - 460, y: screen.frame.maxY - 420, width: 420, height: 300)
        window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "input-probe fixture"
        window.level = .floating // stays above other windows without taking activation
        window.hidesOnDeactivate = false
        let content = window.contentView!
        func button(_ id: String, _ title: String, _ y: CGFloat) {
            let b = NSButton(title: title, target: self, action: #selector(pressed(_:)))
            b.frame = NSRect(x: 20, y: y, width: 180, height: 32); b.identifier = NSUserInterfaceItemIdentifier(id)
            b.setAccessibilityIdentifier(id); content.addSubview(b); views[id] = b
        }
        func field(_ id: String, _ y: CGFloat, secure: Bool) {
            let f: NSTextField = secure ? NSSecureTextField(frame: NSRect(x: 20, y: y, width: 360, height: 28)) : NSTextField(frame: NSRect(x: 20, y: y, width: 360, height: 28))
            f.identifier = NSUserInterfaceItemIdentifier(id); f.setAccessibilityIdentifier(id); f.delegate = self
            content.addSubview(f); views[id] = f
        }
        button("target", "Target", 240); button("bg", "Background", 196)
        field("field", 140, secure: false); field("secure", 90, secure: true)
        (views["secure"] as? NSTextField)?.stringValue = "topsecret"
        window.orderFrontRegardless()
        let primaryHeight = NSScreen.screens[0].frame.height
        var centers: [String: [Double]] = [:]
        for (id, view) in views {
            let r = window.convertToScreen(view.convert(view.bounds, to: nil))
            centers[id] = [Double(r.midX), Double(primaryHeight - r.midY)] // CG / AX use a top-left origin
        }
        emit(["e": "ready", "pid": Int(getpid()), "centers": centers])
    }
}

func runFixture() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory) // no Dock icon, never steals activation by itself
    let delegate = FixtureDelegate()
    app.delegate = delegate
    DispatchQueue.main.asyncAfter(deadline: .now() + 180) { exit(0) }
    app.run()
}

// MARK: event tap (shared by drive and listen)

final class TapStats {
    static var injected = 0, real = 0, escTimes: [Double] = [], realMoves = 0, tapDisabled = 0, realKeys = 0, realMouseButtons = 0, realScroll = 0
    static var lastEscPair = false
}
func installTap() -> Bool {
    let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.mouseMoved.rawValue) | (1 << CGEventType.leftMouseDown.rawValue)
        | (1 << CGEventType.leftMouseDragged.rawValue) | (1 << CGEventType.scrollWheel.rawValue)
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, _ in
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { TapStats.tapDisabled += 1; return Unmanaged.passUnretained(event) }
        if event.getIntegerValueField(.eventSourceUserData) == marker { TapStats.injected += 1; return Unmanaged.passUnretained(event) }
        TapStats.real += 1
        if type == .keyDown { TapStats.realKeys += 1 } else if type == .leftMouseDown { TapStats.realMouseButtons += 1 } else if type == .scrollWheel { TapStats.realScroll += 1 }
        if type == .mouseMoved || type == .leftMouseDragged { TapStats.realMoves += 1 }
        if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53 {
            let t = Date().timeIntervalSince1970
            TapStats.escTimes.append(t)
            TapStats.escTimes = TapStats.escTimes.filter { t - $0 <= 1.0 }
            if TapStats.escTimes.count >= 2 { TapStats.lastEscPair = true }
        }
        return Unmanaged.passUnretained(event)
    }, userInfo: nil) else { return false }
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    let thread = Thread {
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        CFRunLoopRun()
    }
    thread.start()
    return true
}

// MARK: injection

let eventSource = CGEventSource(stateID: .hidSystemState)
func tag(_ e: CGEvent) { e.setIntegerValueField(.eventSourceUserData, value: marker) }
func mouse(_ type: CGEventType, _ p: CGPoint) {
    guard let e = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: .left) else { return }
    e.setIntegerValueField(.mouseEventClickState, value: 1); tag(e); e.post(tap: .cghidEventTap)
}
func click(at p: CGPoint) { mouse(.mouseMoved, p); usleep(30_000); mouse(.leftMouseDown, p); usleep(20_000); mouse(.leftMouseUp, p) }
func typeText(_ text: String) {
    for ch in text.utf16.map({ [$0] }) {
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down) else { continue }
            var unit = ch
            e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &unit); tag(e); e.post(tap: .cghidEventTap)
        }
        usleep(8_000)
    }
}

// MARK: accessibility helpers

func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}
func axChildren(_ el: AXUIElement) -> [AXUIElement] { (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func findByIdentifier(_ el: AXUIElement, _ id: String, depth: Int = 0) -> AXUIElement? {
    if depth > 8 { return nil }
    if let found = attr(el, "AXIdentifier") as? String, found == id { return el }
    for child in axChildren(el) { if let hit = findByIdentifier(child, id, depth: depth + 1) { return hit } }
    return nil
}

// MARK: drive

final class FixtureLink {
    var events: [[String: Any]] = []
    let lock = NSLock()
    var buffer = ""
    func feed(_ data: Data) {
        buffer += String(data: data, encoding: .utf8) ?? ""
        while let range = buffer.range(of: "\n") {
            let text = String(buffer[..<range.lowerBound]); buffer.removeSubrange(buffer.startIndex...range.lowerBound)
            if let d = text.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { lock.lock(); events.append(obj); lock.unlock() }
        }
    }
    func wait(_ match: ([String: Any]) -> Bool, after: Double, timeout: Double = 3) -> [String: Any]? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            lock.lock(); let hit = events.last(where: { match($0) && (($0["t"] as? Double) ?? 0) >= after }); lock.unlock()
            if let hit { return hit }
            usleep(5_000)
        }
        return nil
    }
}

func runDrive() {
    printPermissions(prompt: false)
    let tapOK = installTap()
    print("\nT0 event tap")
    line("listen-only tap created", tapOK ? "yes" : "NO (needs Input Monitoring or similar)")

    let fixture = Process()
    fixture.executableURL = URL(fileURLWithPath: CommandLine.arguments[0].hasPrefix("/") ? CommandLine.arguments[0] : FileManager.default.currentDirectoryPath + "/" + CommandLine.arguments[0])
    fixture.arguments = ["fixture"]
    let pipe = Pipe(); fixture.standardOutput = pipe
    let link = FixtureLink()
    pipe.fileHandleForReading.readabilityHandler = { link.feed($0.availableData) }
    do { try fixture.run() } catch { print("cannot start fixture: \(error)"); return }
    defer { fixture.terminate() }
    guard let ready = link.wait({ ($0["e"] as? String) == "ready" }, after: 0, timeout: 8),
          let centers = ready["centers"] as? [String: [Double]], let pid = ready["pid"] as? Int else { print("fixture never became ready"); return }
    usleep(300_000)
    func point(_ id: String) -> CGPoint { CGPoint(x: centers[id]![0], y: centers[id]![1]) }
    let startMouse = CGEvent(source: nil)?.location ?? .zero
    let frontBefore = NSWorkspace.shared.frontmostApplication?.localizedName ?? "?"

    print("\nT1 CGEvent click (Drive mode)")
    var t0 = nowMs()
    click(at: point("target"))
    if let hit = link.wait({ ($0["e"] as? String) == "press" && ($0["id"] as? String) == "target" }, after: t0) {
        line("button received the click", "PASS, \(Int((hit["t"] as! Double) - t0)) ms after posting")
    } else { line("button received the click", "FAIL (events dropped: Accessibility / post-event access missing?)") }

    print("\nT2 CGEvent typing (Drive mode)")
    click(at: point("field")); usleep(200_000)
    t0 = nowMs()
    typeText("hello 你好")
    usleep(300_000)
    lockedLast(link, id: "field") { value in
        line("field text after typing 'hello 你好'", "\"\(value ?? "<none>")\" -> \(verdict(value == "hello 你好"))")
    }

    print("\nT3 Accessibility press, app in the background (Background mode)")
    let app = AXUIElementCreateApplication(pid_t(pid))
    let mouseBefore = CGEvent(source: nil)?.location ?? .zero
    let frontMid = NSWorkspace.shared.frontmostApplication?.localizedName ?? "?"
    if let bg = findByIdentifier(app, "bg") {
        t0 = nowMs()
        let result = AXUIElementPerformAction(bg, kAXPressAction as CFString)
        let hit = link.wait({ ($0["e"] as? String) == "press" && ($0["id"] as? String) == "bg" }, after: t0)
        line("AXPress result code", "\(result.rawValue) (0 = success)")
        line("button received the press", hit != nil ? "PASS, \(Int((hit!["t"] as! Double) - t0)) ms" : "FAIL")
        let mouseAfter = CGEvent(source: nil)?.location ?? .zero
        line("real pointer unchanged", verdict(abs(mouseAfter.x - mouseBefore.x) < 1 && abs(mouseAfter.y - mouseBefore.y) < 1))
        line("frontmost app unchanged", "\(frontMid) -> \(NSWorkspace.shared.frontmostApplication?.localizedName ?? "?") \(verdict(frontMid == NSWorkspace.shared.frontmostApplication?.localizedName))")
    } else { line("find 'bg' button through AX", "FAIL (AX tree not readable: Accessibility missing?)") }

    print("\nT4 Accessibility set text")
    if let field = findByIdentifier(app, "field") {
        let set = AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "set by AX" as CFTypeRef)
        let readBack = attr(field, kAXValueAttribute) as? String
        line("set AXValue result code", "\(set.rawValue) (0 = success)")
        line("read back", "\"\(readBack ?? "<none>")\" -> \(verdict(readBack == "set by AX"))")
    } else { line("find text field through AX", "FAIL") }

    print("\nT5 secure text field (must not be readable)")
    if let secure = findByIdentifier(app, "secure") {
        let value = attr(secure, kAXValueAttribute) as? String
        let role = attr(secure, kAXRoleAttribute) as? String ?? "?"
        let sub = attr(secure, kAXSubroleAttribute) as? String ?? "?"
        line("role / subrole", "\(role) / \(sub)")
        line("AXValue returned", value == nil ? "nothing" : "\"\(value!)\"")
        line("plain text 'topsecret' exposed", value == "topsecret" ? "YES - the helper itself must filter secure fields" : "no")
    } else { line("find secure field through AX", "FAIL") }

    print("\nT6 injected events are distinguishable from real ones")
    usleep(300_000)
    line("tap saw events tagged as injected", "\(TapStats.injected)")
    line("tap saw untagged (real) events during the run", "\(TapStats.real): keys \(TapStats.realKeys), buttons \(TapStats.realMouseButtons), moves \(TapStats.realMoves), scroll \(TapStats.realScroll)")
    line("tap disabled by the system", "\(TapStats.tapDisabled) time(s)")

    // restore the pointer and report
    CGWarpMouseCursorPosition(startMouse)
    print("\nfront app at start: \(frontBefore). pointer restored.")
}

func lockedLast(_ link: FixtureLink, id: String, _ body: (String?) -> Void) {
    link.lock.lock(); let v = link.events.last(where: { ($0["e"] as? String) == "text" && ($0["id"] as? String) == id })?["v"] as? String; link.lock.unlock()
    body(v)
}


// MARK: typing methods (does the user's input method get in the way?)

func inputSourceName() -> String {
    guard let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
          let raw = TISGetInputSourceProperty(src, kTISPropertyLocalizedName) else { return "?" }
    return Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
}
func keyEvent(_ code: CGKeyCode, down: Bool, flags: CGEventFlags = []) {
    guard let e = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down) else { return }
    e.flags = flags; tag(e); e.post(tap: .cghidEventTap)
}
func typeKeycodes(_ codes: [CGKeyCode]) { for c in codes { keyEvent(c, down: true); keyEvent(c, down: false); usleep(12_000) } }

func runTyping() {
    _ = installTap()
    let fixture = Process()
    fixture.executableURL = URL(fileURLWithPath: CommandLine.arguments[0].hasPrefix("/") ? CommandLine.arguments[0] : FileManager.default.currentDirectoryPath + "/" + CommandLine.arguments[0])
    fixture.arguments = ["fixture"]
    let pipe = Pipe(); fixture.standardOutput = pipe
    let link = FixtureLink()
    pipe.fileHandleForReading.readabilityHandler = { link.feed($0.availableData) }
    do { try fixture.run() } catch { print("cannot start fixture"); return }
    defer { fixture.terminate() }
    guard let ready = link.wait({ ($0["e"] as? String) == "ready" }, after: 0, timeout: 8),
          let centers = ready["centers"] as? [String: [Double]], let pid = ready["pid"] as? Int else { print("fixture not ready"); return }
    usleep(300_000)
    let fieldPoint = CGPoint(x: centers["field"]![0], y: centers["field"]![1])
    let startMouse = CGEvent(source: nil)?.location ?? .zero
    let app = AXUIElementCreateApplication(pid_t(pid))
    guard let field = findByIdentifier(app, "field") else { print("cannot find field"); return }
    print("Current input source: \(inputSourceName())")
    func reset() { _ = AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "" as CFTypeRef); click(at: fieldPoint); usleep(200_000) }
    func result(_ name: String, expect: String, _ body: () -> Void) {
        reset()
        let k0 = TapStats.realKeys
        body(); usleep(500_000)
        let got = attr(field, kAXValueAttribute) as? String ?? "<none>"
        line(name, "\"\(got)\" \(verdict(got == expect))   untagged key events seen: \(TapStats.realKeys - k0)")
    }
    print("\nTyping methods into the fixture field")
    result("M1 unicode events, ASCII 'hello'", expect: "hello") { typeText("hello") }
    result("M1 unicode events, '你好'", expect: "你好") { typeText("你好") }
    result("M1 'hello world' (ASCII with a space)", expect: "hello world") { typeText("hello world") }
    result("M1 'hello 你好' (the string that failed)", expect: "hello 你好") { typeText("hello 你好") }
    result("M1 'hello 你好', 60 ms between characters", expect: "hello 你好") {
        for ch in "hello 你好".utf16.map({ [$0] }) { for down in [true, false] { guard let e = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down) else { continue }; var u = ch; e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); tag(e); e.post(tap: .cghidEventTap) }; usleep(60_000) }
    }
    result("M1 'hello,你好' (no space)", expect: "hello,你好") { typeText("hello,你好") }
    result("M2 virtual keycodes h-e-l-l-o", expect: "hello") { typeKeycodes([4, 14, 37, 37, 31]) }
    result("M3 clipboard paste (Cmd+V) 'hello 你好'", expect: "hello 你好") {
        let board = NSPasteboard.general
        let saved = board.string(forType: .string)
        board.clearContents(); board.setString("hello 你好", forType: .string)
        keyEvent(55, down: true, flags: .maskCommand); keyEvent(9, down: true, flags: .maskCommand); keyEvent(9, down: false, flags: .maskCommand); keyEvent(55, down: false)
        usleep(300_000)
        board.clearContents(); if let saved { board.setString(saved, forType: .string) }
    }
    result("M4 Accessibility set value", expect: "hello 你好") { _ = AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, "hello 你好" as CFTypeRef) }
    CGWarpMouseCursorPosition(startMouse)
}


// MARK: activity driver for the unattended stream experiment

func osa(_ script: String) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript"); p.arguments = ["-e", script]
    let out = Pipe(); p.standardOutput = out; p.standardError = Pipe()
    try? p.run(); p.waitUntilExit()
    return String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}
func frontApp() -> String { NSWorkspace.shared.frontmostApplication?.localizedName ?? "" }
let textEditNameFile = "/tmp/probe-textedit-name", frontAppFile = "/tmp/probe-front-app"

func writeHtml() {
    let lines = (1...4000).map { "<p style=\"font:20px sans-serif;margin:6px\">Line \($0): the quick brown fox jumps over the lazy dog, again and again.</p>" }.joined()
    try? "<html><body>\(lines)</body></html>".write(toFile: "/tmp/probe-long.html", atomically: true, encoding: .utf8)
    try? """
    <html><body style="margin:0;background:#111"><canvas id="c" width="1600" height="1000" style="width:100vw;height:100vh"></canvas><script>
    const c=document.getElementById('c').getContext('2d');let t=0;
    function f(){t+=1;c.fillStyle='#111';c.fillRect(0,0,1600,1000);
      for(let i=0;i<60;i++){c.fillStyle='hsl('+((i*13+t*3)%360)+',80%,55%)';
        c.beginPath();c.arc(800+Math.cos(t/40+i)*(100+i*10),500+Math.sin(t/33+i*1.3)*(80+i*6),30+((i*7+t)%40),0,6.283);c.fill();}
      requestAnimationFrame(f);}f();</script></body></html>
    """.write(toFile: "/tmp/probe-anim.html", atomically: true, encoding: .utf8)
}

func act(_ args: [String]) {
    guard args.count >= 2 else { print("usage: act setup|run|cleanup <phase> [seconds]"); return }
    let step = args[0], phase = args[1]
    switch step {
    case "setup":
        if !FileManager.default.fileExists(atPath: frontAppFile) { try? frontApp().write(toFile: frontAppFile, atomically: true, encoding: .utf8) }
        switch phase {
        case "typing":
            let name = osa("tell application \"TextEdit\"\n activate\n set d to make new document\n return name of d\nend tell")
            try? name.write(toFile: textEditNameFile, atomically: true, encoding: .utf8)
            Thread.sleep(forTimeInterval: 1.0)
        case "scrolling", "video":
            writeHtml()
            if !FileManager.default.fileExists(atPath: "/tmp/probe-safari-was-running") {
                let running = NSWorkspace.shared.runningApplications.contains { $0.bundleIdentifier == "com.apple.Safari" }
                try? (running ? "yes" : "no").write(toFile: "/tmp/probe-safari-was-running", atomically: true, encoding: .utf8)
            }
            let open = Process(); open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            open.arguments = ["-a", "Safari", "/tmp/probe-\(phase == "video" ? "anim" : "long").html"]
            try? open.run(); open.waitUntilExit()
            Thread.sleep(forTimeInterval: 3.0)
            _ = osa("tell application \"Safari\" to activate")
            Thread.sleep(forTimeInterval: 1.0)
        default: break
        }
    case "run":
        let seconds = args.count > 2 ? Double(args[2]) ?? 20 : 20
        let end = Date().addingTimeInterval(seconds)
        switch phase {
        case "typing":
            guard frontApp() == "TextEdit" else { print("refusing to type: frontmost app is \(frontApp())"); return }
            let text = Array("The quick brown fox jumps over the lazy dog. ")
            var i = 0
            while Date() < end {
                guard frontApp() == "TextEdit" else { print("stopped typing: frontmost app changed"); return }
                typeText(String(text[i % text.count])); i += 1
                if i % 60 == 0 { typeKeycodes([36]) }
                usleep(90_000)
            }
        case "scrolling":
            guard frontApp() == "Safari" else { print("refusing to scroll: frontmost app is \(frontApp())"); return }
            let b = CGDisplayBounds(CGMainDisplayID()); CGWarpMouseCursorPosition(CGPoint(x: b.midX, y: b.midY))
            var direction: Int32 = -1; var flip = Date().addingTimeInterval(2)
            while Date() < end {
                if Date() > flip { direction = -direction; flip = Date().addingTimeInterval(2) }
                if let e = CGEvent(scrollWheelEvent2Source: eventSource, units: .pixel, wheelCount: 1, wheel1: 30 * direction, wheel2: 0, wheel3: 0) { tag(e); e.post(tap: .cghidEventTap) }
                usleep(50_000)
            }
        case "windows":
            while Date() < end {
                keyEvent(55, down: true, flags: .maskCommand); keyEvent(48, down: true, flags: .maskCommand); keyEvent(48, down: false, flags: .maskCommand); keyEvent(55, down: false)
                Thread.sleep(forTimeInterval: 1.5)
            }
        default: Thread.sleep(forTimeInterval: seconds)
        }
    case "cleanup":
        if let name = try? String(contentsOfFile: textEditNameFile, encoding: .utf8), !name.isEmpty {
            _ = osa("tell application \"TextEdit\"\n try\n close (first document whose name is \"\(name)\") saving no\n end try\nend tell")
            try? FileManager.default.removeItem(atPath: textEditNameFile)
        }
        _ = osa("tell application \"Safari\"\n repeat with w in (every window)\n try\n if (URL of current tab of w) starts with \"file:///tmp/probe-\" then close w\n end try\n end repeat\nend tell")
        if (try? String(contentsOfFile: "/tmp/probe-safari-was-running", encoding: .utf8)) == "no" { _ = osa("tell application \"Safari\" to quit") }
        try? FileManager.default.removeItem(atPath: "/tmp/probe-safari-was-running")
        if let front = try? String(contentsOfFile: frontAppFile, encoding: .utf8), !front.isEmpty { _ = osa("tell application \"\(front)\" to activate"); try? FileManager.default.removeItem(atPath: frontAppFile) }
    default: break
    }
}

func runEscSim() {
    guard installTap() else { print("no tap"); return }
    act(["setup", "typing"]); Thread.sleep(forTimeInterval: 1.0)
    defer { act(["cleanup", "all"]) }
    guard frontApp() == "TextEdit" else { print("refusing: frontmost app is \(frontApp())"); return }
    func esc(tagged: Bool) {
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: eventSource, virtualKey: 53, keyDown: down) else { continue }
            if tagged { tag(e) }; e.post(tap: .cghidEventTap)
        }
    }
    TapStats.lastEscPair = false
    esc(tagged: true); usleep(150_000); esc(tagged: true); usleep(400_000)
    print("Esc twice within 0.15 s, TAGGED (agent's own keys): kill switch triggered = \(TapStats.lastEscPair)  -> \(verdict(!TapStats.lastEscPair))")
    TapStats.escTimes = []; TapStats.lastEscPair = false
    esc(tagged: false); usleep(150_000); esc(tagged: false); usleep(400_000)
    print("Esc twice within 0.15 s, UNTAGGED (looks like the user): kill switch triggered = \(TapStats.lastEscPair)  -> \(verdict(TapStats.lastEscPair))")
    TapStats.escTimes = []; TapStats.lastEscPair = false
    esc(tagged: false); usleep(1_300_000); esc(tagged: false); usleep(400_000)
    print("Esc twice 1.3 s apart, UNTAGGED: kill switch triggered = \(TapStats.lastEscPair)  -> \(verdict(!TapStats.lastEscPair))")
}

// MARK: listen (interactive)

func runListen() {
    guard installTap() else { print("Cannot create the listen-only tap. Input Monitoring (or Accessibility) is not granted to this app."); return }
    print("Listen-only tap installed. Voice prompts will guide you for 25 seconds.")
    say("Press the escape key twice quickly")
    Thread.sleep(forTimeInterval: 8)
    say("Now move the mouse around")
    Thread.sleep(forTimeInterval: 7)
    say("Now type a few letters")
    Thread.sleep(forTimeInterval: 7)
    say("Finished")
    print("Esc pressed twice within 1 second detected: \(verdict(TapStats.lastEscPair))")
    print("Real mouse movement events seen: \(TapStats.realMoves) -> \(verdict(TapStats.realMoves > 0))")
    print("Real (untagged) events in total: \(TapStats.real); tap disabled \(TapStats.tapDisabled) time(s)")
}

switch CommandLine.arguments.dropFirst().first ?? "" {
case "perms": printPermissions(prompt: CommandLine.arguments.contains("--prompt"))
case "drive": runDrive()
case "listen": runListen()
case "typing": runTyping()
case "act": act(Array(CommandLine.arguments.dropFirst(2)))
case "escsim": runEscSim()
case "fixture": runFixture()
default: print("usage: input-probe perms [--prompt] | drive | listen")
}
