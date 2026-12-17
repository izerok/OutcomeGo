// screen-input: macOS native helper for OutcomeGo HostScreen.
//
// Responsibilities:
// - Drive mode CGEvent injection (click, move, drag, type, key, scroll), tagging every injected
//   event with `eventSourceUserData = INJECTED_EVENT_MARKER` so the monitor can ignore our own events.
// - Listen-only CGEventTap monitoring during active screen sessions to report real user input
//   (for takeover detection) and real Escape x2 within a configurable window (default 1000 ms).
// - Background mode Accessibility actions (axPress, axFocus, axInsertText) and metadata-only
//   inspection (axInspect) that never move the pointer, never activate target apps, never silently
//   fall back to Drive mode, and never read AXValue of password/secure text fields.
// - Safety cleanup: tracks held mouse buttons, modifiers, and keys and releases all of them on
//   `releaseAll`, stdin EOF, parent process exit, SIGINT, or SIGTERM.
//
// Protocol: newline-delimited JSON on stdin (commands) and stdout (responses + async events).

import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

private let INJECTED_EVENT_MARKER: Int64 = 0x4F43474F
private let ESCAPE_KEYCODE: CGKeyCode = 53
private let MAX_AX_SEARCH_DEPTH = 24
private let MAX_AX_VISITED_NODES = 3000

// MARK: - Thread-safe stdout JSON line writer

private let stdoutLock = NSLock()

private func emitJSON(_ object: [String: Any]) {
  stdoutLock.lock()
  defer { stdoutLock.unlock() }
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []),
    let line = String(data: data, encoding: .utf8)
  else { return }
  FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

private func emitResponseOk(id: String, result: Any? = nil) {
  var payload: [String: Any] = ["type": "response", "id": id, "ok": true]
  if let result {
    payload["result"] = result
  }
  emitJSON(payload)
}

private func emitResponseError(id: String, code: String, message: String) {
  emitJSON([
    "type": "response",
    "id": id,
    "ok": false,
    "code": code,
    "error": message,
  ])
}

private func emitAsyncError(code: String, message: String) {
  emitJSON([
    "type": "error",
    "code": code,
    "message": message,
  ])
}

// MARK: - Keycode and modifier mapping

private struct ModifierSpec {
  let flag: CGEventFlags
  let keyCode: CGKeyCode
}

private let modifierSpecs: [String: ModifierSpec] = [
  "ctrl": ModifierSpec(flag: .maskControl, keyCode: 59),
  "control": ModifierSpec(flag: .maskControl, keyCode: 59),
  "alt": ModifierSpec(flag: .maskAlternate, keyCode: 58),
  "option": ModifierSpec(flag: .maskAlternate, keyCode: 58),
  "shift": ModifierSpec(flag: .maskShift, keyCode: 56),
  "meta": ModifierSpec(flag: .maskCommand, keyCode: 55),
  "super": ModifierSpec(flag: .maskCommand, keyCode: 55),
  "cmd": ModifierSpec(flag: .maskCommand, keyCode: 55),
  "command": ModifierSpec(flag: .maskCommand, keyCode: 55),
]

private let namedKeyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
  "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
  "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
  "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, " ": 49, "`": 50,
  "backspace": 51, "delete": 117, "forwarddelete": 117, "escape": 53, "esc": 53,
  "command": 55, "meta": 55, "super": 55, "shift": 56, "capslock": 57, "option": 58,
  "alt": 58, "control": 59, "ctrl": 59,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
  "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  "home": 115, "pageup": 116, "page_up": 116, "end": 119, "pagedown": 121, "page_down": 121,
  "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
  "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126,
]

private func parseModifiers(_ raw: String?) -> (flags: CGEventFlags, keyCodes: [CGKeyCode]) {
  guard let raw, !raw.isEmpty else { return ([], []) }
  var flags: CGEventFlags = []
  var codes: [CGKeyCode] = []
  for part in raw.split(separator: "+") {
    let token = part.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let spec = modifierSpecs[token] {
      flags.insert(spec.flag)
      if !codes.contains(spec.keyCode) { codes.append(spec.keyCode) }
    }
  }
  return (flags, codes)
}

private enum MouseButtonKind: String {
  case left
  case right
  case middle

  var cgButton: CGMouseButton {
    switch self {
    case .left: return .left
    case .right: return .right
    case .middle: return .center
    }
  }

  var downType: CGEventType {
    switch self {
    case .left: return .leftMouseDown
    case .right: return .rightMouseDown
    case .middle: return .otherMouseDown
    }
  }

  var upType: CGEventType {
    switch self {
    case .left: return .leftMouseUp
    case .right: return .rightMouseUp
    case .middle: return .otherMouseUp
    }
  }

  var dragType: CGEventType {
    switch self {
    case .left: return .leftMouseDragged
    case .right: return .rightMouseDragged
    case .middle: return .otherMouseDragged
    }
  }
}

// MARK: - Held input state tracker & CGEvent injector

private final class InputInjector {
  private let lock = NSLock()
  private let eventSource = CGEventSource(stateID: .hidSystemState)
  private var heldKeys = Set<CGKeyCode>()
  private var heldButtons = Set<MouseButtonKind>()
  private var cancelEpoch: UInt64 = 0

  private func tag(_ event: CGEvent) {
    event.setIntegerValueField(.eventSourceUserData, value: INJECTED_EVENT_MARKER)
  }

  private func currentLocation() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
  }

  // Only the serial command queue reads or sets this value.
  var commandEpoch: UInt64 = 0

  func checkCommand() throws {
    guard currentEpoch() == commandEpoch else {
      throw HelperError(code: "cancelled", message: "Screen command cancelled by releaseAll.")
    }
  }

  private func post(_ event: CGEvent) throws {
    lock.lock()
    defer { lock.unlock() }
    guard cancelEpoch == commandEpoch else {
      throw HelperError(code: "cancelled", message: "Screen command cancelled by releaseAll.")
    }
    event.post(tap: .cghidEventTap)
  }

  func currentEpoch() -> UInt64 {
    lock.lock()
    defer { lock.unlock() }
    return cancelEpoch
  }

  private func sleepInterruptible(milliseconds: Int, epoch: UInt64) -> Bool {
    guard milliseconds > 0 else { return currentEpoch() == epoch }
    let deadline = Date().addingTimeInterval(Double(milliseconds) / 1000.0)
    while Date() < deadline {
      if currentEpoch() != epoch { return false }
      let remaining = deadline.timeIntervalSinceNow
      if remaining <= 0 { break }
      usleep(useconds_t(min(10_000, max(1_000, Int(remaining * 1_000_000)))))
    }
    return currentEpoch() == epoch
  }

  private func postMouse(
    _ type: CGEventType,
    point: CGPoint,
    button: CGMouseButton = .left,
    clickState: Int64 = 1,
    flags: CGEventFlags = [],
    releasing: Bool = false
  ) -> Bool {
    guard let event = CGEvent(
      mouseEventSource: eventSource,
      mouseType: type,
      mouseCursorPosition: point,
      mouseButton: button
    ) else { return false }
    if !flags.isEmpty { event.flags = flags }
    event.setIntegerValueField(.mouseEventClickState, value: clickState)
    tag(event)
    lock.lock()
    defer { lock.unlock() }
    guard releasing || cancelEpoch == commandEpoch else { return false }
    let kind: MouseButtonKind = button == .left ? .left : button == .right ? .right : .middle
    if type == kind.downType { heldButtons.insert(kind) }
    if type == kind.upType { heldButtons.remove(kind) }
    event.post(tap: .cghidEventTap)
    return true
  }

  private func postKey(_ keyCode: CGKeyCode, down: Bool, flags: CGEventFlags = []) -> Bool {
    guard let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down)
    else { return false }
    event.flags = flags
    tag(event)
    lock.lock()
    guard cancelEpoch == commandEpoch else { lock.unlock(); return false }
    event.post(tap: .cghidEventTap)
    if down { heldKeys.insert(keyCode) } else { heldKeys.remove(keyCode) }
    lock.unlock()
    return true
  }

  private func pressModifiers(_ codes: [CGKeyCode], flags: CGEventFlags) {
    for code in codes {
      _ = postKey(code, down: true, flags: flags)
    }
  }

  private func releaseModifiers(_ codes: [CGKeyCode]) {
    for code in codes.reversed() {
      _ = postKey(code, down: false, flags: [])
    }
  }

  func move(x: Double?, y: Double?) throws {
    let point = (x != nil && y != nil) ? CGPoint(x: x!, y: y!) : currentLocation()
    guard postMouse(.mouseMoved, point: point) else {
      throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for mouse move.")
    }
  }

  func click(
    x: Double?,
    y: Double?,
    buttonRaw: String?,
    count: Int,
    modifiersRaw: String?,
    holdDurationMs: Int?
  ) throws {
    let epoch = commandEpoch
    let button = MouseButtonKind(rawValue: buttonRaw ?? "left") ?? .left
    let point = (x != nil && y != nil) ? CGPoint(x: x!, y: y!) : currentLocation()
    let (flags, modCodes) = parseModifiers(modifiersRaw)

    _ = postMouse(.mouseMoved, point: point, button: button.cgButton, flags: flags)
    guard sleepInterruptible(milliseconds: 12, epoch: epoch) else { return }

    pressModifiers(modCodes, flags: flags)
    defer {
      if currentEpoch() == epoch {
        releaseModifiers(modCodes)
      }
    }

    let totalClicks = max(1, min(count, 3))
    for step in 1...totalClicks {
      if currentEpoch() != epoch { return }
      guard postMouse(
        button.downType,
        point: point,
        button: button.cgButton,
        clickState: Int64(step),
        flags: flags
      ) else {
        throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for mouse down.")
      }

      if let holdDurationMs, holdDurationMs > 0 {
        guard sleepInterruptible(milliseconds: holdDurationMs, epoch: epoch) else { return }
      } else {
        guard sleepInterruptible(milliseconds: 18, epoch: epoch) else { return }
      }

      if currentEpoch() != epoch { return }
      _ = postMouse(
        button.upType,
        point: point,
        button: button.cgButton,
        clickState: Int64(step),
        flags: flags
      )

      if step < totalClicks {
        guard sleepInterruptible(milliseconds: 40, epoch: epoch) else { return }
      }
    }
  }

  func drag(path: [CGPoint], buttonRaw: String?, modifiersRaw: String?) throws {
    guard path.count >= 2 else {
      throw HelperError(code: "invalid_arguments", message: "Drag requires at least two points.")
    }
    let epoch = commandEpoch
    let button = MouseButtonKind(rawValue: buttonRaw ?? "left") ?? .left
    let (flags, modCodes) = parseModifiers(modifiersRaw)

    let start = path[0]
    _ = postMouse(.mouseMoved, point: start, button: button.cgButton, flags: flags)
    guard sleepInterruptible(milliseconds: 15, epoch: epoch) else { return }

    pressModifiers(modCodes, flags: flags)
    defer {
      if currentEpoch() == epoch {
        releaseModifiers(modCodes)
      }
    }

    guard postMouse(button.downType, point: start, button: button.cgButton, clickState: 1, flags: flags) else {
      throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for drag start.")
    }

    var lastPoint = start
    defer {
      if currentEpoch() == epoch {
        _ = postMouse(button.upType, point: lastPoint, button: button.cgButton, clickState: 1, flags: flags)
      }
    }

    for next in path.dropFirst() {
      if currentEpoch() != epoch { return }
      let distance = hypot(next.x - lastPoint.x, next.y - lastPoint.y)
      let steps = max(2, min(40, Int(ceil(distance / 12.0))))
      for step in 1...steps {
        if currentEpoch() != epoch { return }
        let ratio = CGFloat(step) / CGFloat(steps)
        let pt = CGPoint(
          x: lastPoint.x + (next.x - lastPoint.x) * ratio,
          y: lastPoint.y + (next.y - lastPoint.y) * ratio
        )
        _ = postMouse(button.dragType, point: pt, button: button.cgButton, clickState: 1, flags: flags)
        guard sleepInterruptible(milliseconds: 8, epoch: epoch) else { return }
      }
      lastPoint = next
    }
  }

  func typeText(_ text: String) throws {
    let epoch = commandEpoch
    for scalar in text.unicodeScalars {
      if currentEpoch() != epoch { return }
      if scalar == "\n" || scalar == "\r" {
        _ = postKey(36, down: true)
        _ = postKey(36, down: false)
        _ = sleepInterruptible(milliseconds: 8, epoch: epoch)
        continue
      }
      if scalar == "\t" {
        _ = postKey(48, down: true)
        _ = postKey(48, down: false)
        _ = sleepInterruptible(milliseconds: 8, epoch: epoch)
        continue
      }
      var units = Array(String(scalar).utf16)
      for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
        else {
          throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for typing.")
        }
        event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        tag(event)
        try post(event)
      }
      _ = sleepInterruptible(milliseconds: 8, epoch: epoch)
    }
  }

  func pressKey(_ keySpec: String, modifiersRaw: String?) throws {
    let epoch = commandEpoch
    var combinedFlags: CGEventFlags = []
    var modCodes: [CGKeyCode] = []

    let explicitMods = parseModifiers(modifiersRaw)
    combinedFlags.formUnion(explicitMods.flags)
    modCodes.append(contentsOf: explicitMods.keyCodes)

    let tokens = keySpec.split(separator: "+").map {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.isEmpty }
    guard let lastToken = tokens.last else {
      throw HelperError(code: "invalid_arguments", message: "Key name cannot be empty.")
    }

    for prefix in tokens.dropLast() {
      let lower = prefix.lowercased()
      if let spec = modifierSpecs[lower] {
        combinedFlags.insert(spec.flag)
        if !modCodes.contains(spec.keyCode) { modCodes.append(spec.keyCode) }
      }
    }

    let lookup = lastToken.lowercased()
    if let code = namedKeyCodes[lookup] {
      pressModifiers(modCodes, flags: combinedFlags)
      defer {
        if currentEpoch() == epoch {
          releaseModifiers(modCodes)
        }
      }
      if currentEpoch() != epoch { return }
      guard postKey(code, down: true, flags: combinedFlags) else {
        throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for key press.")
      }
      guard sleepInterruptible(milliseconds: 16, epoch: epoch) else { return }
      if currentEpoch() != epoch { return }
      _ = postKey(code, down: false, flags: combinedFlags)
      return
    }

    // Fallback for non-ASCII single character keys via Unicode keyboard event.
    if lastToken.count == 1 {
      pressModifiers(modCodes, flags: combinedFlags)
      defer {
        if currentEpoch() == epoch {
          releaseModifiers(modCodes)
        }
      }
      var units = Array(lastToken.utf16)
      for down in [true, false] {
        if currentEpoch() != epoch { return }
        guard let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
        else {
          throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for unicode key.")
        }
        event.flags = combinedFlags
        event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        tag(event)
        try post(event)
      }
      return
    }

    throw HelperError(code: "invalid_arguments", message: "Unsupported key name: \(keySpec)")
  }

  func scroll(
    x: Double?,
    y: Double?,
    direction: String,
    amount: Int,
    modifiersRaw: String?
  ) throws {
    let epoch = commandEpoch
    let (flags, modCodes) = parseModifiers(modifiersRaw)
    if let x, let y {
      _ = postMouse(.mouseMoved, point: CGPoint(x: x, y: y), flags: flags)
      guard sleepInterruptible(milliseconds: 10, epoch: epoch) else { return }
    }

    let units = max(1, min(amount, 50))
    let stepPixels: Int32 = 40
    var wheel1: Int32 = 0
    var wheel2: Int32 = 0
    switch direction {
    case "up": wheel1 = stepPixels
    case "down": wheel1 = -stepPixels
    case "left": wheel2 = stepPixels
    case "right": wheel2 = -stepPixels
    default:
      throw HelperError(code: "invalid_arguments", message: "Invalid scroll direction: \(direction)")
    }

    pressModifiers(modCodes, flags: flags)
    defer {
      if currentEpoch() == epoch {
        releaseModifiers(modCodes)
      }
    }

    for _ in 0..<units {
      if currentEpoch() != epoch { return }
      guard let event = CGEvent(
        scrollWheelEvent2Source: eventSource,
        units: .pixel,
        wheelCount: 2,
        wheel1: wheel1,
        wheel2: wheel2,
        wheel3: 0
      ) else {
        throw HelperError(code: "injection_failed", message: "Failed to create CGEvent for scroll.")
      }
      if !flags.isEmpty { event.flags = flags }
      tag(event)
      try post(event)
      _ = sleepInterruptible(milliseconds: 12, epoch: epoch)
    }
  }

  func releaseAll() {
    lock.lock()
    cancelEpoch &+= 1
    let keysToRelease = Array(heldKeys)
    let buttonsToRelease = Array(heldButtons)
    heldKeys.removeAll()
    heldButtons.removeAll()
    lock.unlock()

    let point = currentLocation()
    for button in buttonsToRelease {
      _ = postMouse(button.upType, point: point, button: button.cgButton, clickState: 1, releasing: true)
    }

    // Release tracked keys plus standard modifier keys to guarantee no stuck modifier state.
    let standardModifiers: [CGKeyCode] = [55, 54, 56, 60, 58, 61, 59, 62]
    var allKeyCodes = Set(keysToRelease)
    for mod in standardModifiers {
      if CGEventSource.keyState(.combinedSessionState, key: mod) {
        allKeyCodes.insert(mod)
      }
    }
    for code in allKeyCodes {
      if let event = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false) {
        event.flags = []
        tag(event)
        event.post(tap: .cghidEventTap)
      }
    }
  }
}

// MARK: - Listen-only CGEventTap monitor

/// Pure mouse-delta tracker that keeps `lastPosition` synchronized with injected mouse events
/// so a subsequent zero-delta real event never computes a bogus jump from a stale cursor position.
private struct MouseMoveDeltaTracker {
  private(set) var lastPosition: CGPoint?

  mutating func reset(to position: CGPoint? = nil) {
    lastPosition = position
  }

  mutating func process(
    isMousePositionEvent: Bool,
    isMouseMoveEvent: Bool,
    injected: Bool,
    rawDx: Double,
    rawDy: Double,
    location: CGPoint
  ) -> (dx: Double, dy: Double)? {
    if injected {
      if isMousePositionEvent {
        lastPosition = location
      }
      return nil
    }
    guard isMouseMoveEvent else {
      if isMousePositionEvent {
        lastPosition = location
      }
      return nil
    }
    var dx = rawDx
    var dy = rawDy
    if dx == 0 && dy == 0, let prev = lastPosition {
      dx = Double(location.x - prev.x)
      dy = Double(location.y - prev.y)
    }
    lastPosition = location
    return (dx != 0 || dy != 0) ? (dx, dy) : nil
  }
}

private final class InputMonitor {
  private let lock = NSLock()
  private var tap: CFMachPort?
  private var runLoopSource: CFRunLoopSource?
  private var tapRunLoop: CFRunLoop?
  private var active = false
  private var escapeWindowSeconds: TimeInterval = 1.0
  private var escapeTimestamps: [TimeInterval] = []
  private var mouseTracker = MouseMoveDeltaTracker()

  func setActive(_ shouldWatch: Bool, escapeWindowMs: Int?) -> (ok: Bool, error: String?) {
    lock.lock()
    if let escapeWindowMs, escapeWindowMs > 0 {
      escapeWindowSeconds = Double(escapeWindowMs) / 1000.0
    }
    if !shouldWatch {
      let port = tap
      let source = runLoopSource
      let rl = tapRunLoop
      tap = nil
      runLoopSource = nil
      tapRunLoop = nil
      active = false
      escapeTimestamps.removeAll()
      mouseTracker.reset()
      lock.unlock()

      if let port {
        CGEvent.tapEnable(tap: port, enable: false)
      }
      if let rl, let source {
        CFRunLoopRemoveSource(rl, source, .commonModes)
        CFRunLoopStop(rl)
      }
      return (true, nil)
    }

    if active, let port = tap {
      CGEvent.tapEnable(tap: port, enable: true)
      lock.unlock()
      return (true, nil)
    }
    lock.unlock()

    let watchedTypes: [CGEventType] = [
      .keyDown,
      .mouseMoved,
      .leftMouseDown,
      .rightMouseDown,
      .otherMouseDown,
      .leftMouseDragged,
      .rightMouseDragged,
      .otherMouseDragged,
      .scrollWheel,
    ]
    let mask = watchedTypes.reduce(CGEventMask(0)) { partial, eventType in
      partial | CGEventMask(1 << eventType.rawValue)
    }

    let selfPtr = Unmanaged.passUnretained(self).toOpaque()
    let callback: CGEventTapCallBack = { _, type, event, userInfo in
      guard let userInfo else { return Unmanaged.passUnretained(event) }
      let monitor = Unmanaged<InputMonitor>.fromOpaque(userInfo).takeUnretainedValue()
      monitor.handleTapEvent(type: type, event: event)
      return Unmanaged.passUnretained(event)
    }

    guard let createdTap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: callback,
      userInfo: selfPtr
    ) else {
      return (
        false,
        "input_monitor_unavailable: Failed to install listen-only CGEventTap. Grant Accessibility (and Input Monitoring if required on this macOS version) to OutcomeGo in System Settings."
      )
    }

    guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, createdTap, 0) else {
      return (
        false,
        "input_monitor_unavailable: Failed to attach CGEventTap run loop source."
      )
    }

    let ready = DispatchSemaphore(value: 0)
    var startedRunLoop: CFRunLoop?
    let thread = Thread {
      let current = CFRunLoopGetCurrent()
      CFRunLoopAddSource(current, source, .commonModes)
      CGEvent.tapEnable(tap: createdTap, enable: true)
      startedRunLoop = current
      ready.signal()
      CFRunLoopRun()
    }
    thread.name = "outcomego.screen-input.tap"
    thread.start()
    _ = ready.wait(timeout: .now() + 2.0)

    lock.lock()
    tap = createdTap
    runLoopSource = source
    tapRunLoop = startedRunLoop
    active = true
    escapeTimestamps.removeAll()
    mouseTracker.reset(to: CGEvent(source: nil)?.location)
    lock.unlock()

    return (true, nil)
  }

  private func handleTapEvent(type: CGEventType, event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      lock.lock()
      let port = active ? tap : nil
      lock.unlock()
      if let port {
        CGEvent.tapEnable(tap: port, enable: true)
      }
      return
    }

    let injected = event.getIntegerValueField(.eventSourceUserData) == INJECTED_EVENT_MARKER
    let isMouseMoveEvent: Bool
    switch type {
    case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
      isMouseMoveEvent = true
    default:
      isMouseMoveEvent = false
    }
    let isMousePositionEvent: Bool
    switch type {
    case .mouseMoved,
      .leftMouseDragged,
      .rightMouseDragged,
      .otherMouseDragged,
      .leftMouseDown,
      .leftMouseUp,
      .rightMouseDown,
      .rightMouseUp,
      .otherMouseDown,
      .otherMouseUp:
      isMousePositionEvent = true
    default:
      isMousePositionEvent = false
    }

    // Keep lastMousePosition synchronized even on injected mouse events before returning.
    if injected {
      if isMousePositionEvent {
        let location = event.location
        lock.lock()
        _ = mouseTracker.process(
          isMousePositionEvent: true,
          isMouseMoveEvent: isMouseMoveEvent,
          injected: true,
          rawDx: 0,
          rawDy: 0,
          location: location
        )
        lock.unlock()
      }
      return
    }

    switch type {
    case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
      let rawDx = Double(event.getIntegerValueField(.mouseEventDeltaX))
      let rawDy = Double(event.getIntegerValueField(.mouseEventDeltaY))
      let location = event.location
      lock.lock()
      let delta = mouseTracker.process(
        isMousePositionEvent: true,
        isMouseMoveEvent: true,
        injected: false,
        rawDx: rawDx,
        rawDy: rawDy,
        location: location
      )
      lock.unlock()
      if let delta {
        emitJSON([
          "type": "userInput",
          "kind": "mouseMove",
          "dx": delta.dx,
          "dy": delta.dy,
          "injected": false,
        ])
      }

    case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
      emitJSON([
        "type": "userInput",
        "kind": "mouseClick",
        "injected": false,
      ])

    case .keyDown:
      let keyCode = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
      if keyCode == ESCAPE_KEYCODE {
        let now = ProcessInfo.processInfo.systemUptime
        var triggered = false
        lock.lock()
        escapeTimestamps.append(now)
        let window = escapeWindowSeconds
        escapeTimestamps = escapeTimestamps.filter { now - $0 <= window }
        if escapeTimestamps.count >= 2 {
          triggered = true
          escapeTimestamps.removeAll()
        }
        lock.unlock()
        emitJSON([
          "type": "userInput",
          "kind": "keyDown",
          "key": "Escape",
          "injected": false,
        ])
        if triggered {
          emitJSON(["type": "escapeTwice"])
        }
      } else {
        // Never emit typed character values to preserve user privacy (Requirement 6.2).
        emitJSON([
          "type": "userInput",
          "kind": "keyDown",
          "injected": false,
        ])
      }

    default:
      break
    }
  }
}

// MARK: - Background Mode Accessibility Engine (Tasks 2.1 & 2.2)

private struct HelperError: Error {
  let code: String
  let message: String
}

private struct AxTargetSpec {
  let app: String?
  let bundleId: String?
  let pid: pid_t?
  let identifier: String?
  let title: String?
  let role: String?
  let index: Int
  let x: Double?
  let y: Double?
  let focused: Bool

  init(from dict: [String: Any]) {
    let target = (dict["target"] as? [String: Any]) ?? dict
    app = (target["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    bundleId = (target["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let rawPid = target["pid"] as? Int, rawPid > 0 {
      pid = pid_t(rawPid)
    } else {
      pid = nil
    }
    identifier = (target["identifier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    title = (target["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    role = (target["role"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    index = max(0, (target["index"] as? Int) ?? 0)
    x = dict["x"] as? Double
    y = dict["y"] as? Double
    focused = (dict["focused"] as? Bool) ?? false
  }
}

private final class AccessibilityDriver {
  private var enhancedPids = Set<pid_t>()

  /// Enables lazy Accessibility trees in Electron (`AXManualAccessibility`) and Chromium/Chrome/Edge
  /// (`AXEnhancedUserInterface`) on demand. Returns true if newly enabled for this pid.
  @discardableResult
  private func ensureEnhancedAccessibility(for element: AXUIElement) -> Bool {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, pid > 0 else { return false }
    if enhancedPids.contains(pid) { return false }
    enhancedPids.insert(pid)
    let appElement = AXUIElementCreateApplication(pid)
    guard (try? injector.checkCommand()) != nil else { return false }
    _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard (try? injector.checkCommand()) != nil else { return false }
    _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    return true
  }

  private func isGenericContainerRole(_ role: String?) -> Bool {
    guard let role else { return true }
    return role == "AXApplication" || role == "AXWindow" || role == "AXGroup" || role == "AXScrollArea"
  }

  private func copyAttr(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
      return nil
    }
    return value
  }

  private func stringAttr(_ element: AXUIElement, _ attribute: String) -> String? {
    copyAttr(element, attribute) as? String
  }

  /// Security invariant (Requirement 6.1): identify password / secure text fields without ever
  /// reading `kAXValueAttribute`.
  private func isSecureElement(_ element: AXUIElement) -> Bool {
    let role = stringAttr(element, kAXRoleAttribute) ?? ""
    let subrole = stringAttr(element, kAXSubroleAttribute) ?? ""
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
      return true
    }
    return false
  }

  private func isAttributeSettable(_ element: AXUIElement, _ attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    let err = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    return err == .success && settable.boolValue
  }

  private func appMetadata(for element: AXUIElement) -> (appName: String?, bundleId: String?) {
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success,
      let running = NSRunningApplication(processIdentifier: pid)
    else { return (nil, nil) }
    return (running.localizedName, running.bundleIdentifier)
  }

  /// Returns sanitized control metadata only; NEVER reads or returns `kAXValueAttribute`.
  private func elementMetadata(_ element: AXUIElement) -> [String: Any] {
    let role = stringAttr(element, kAXRoleAttribute)
    let subrole = stringAttr(element, kAXSubroleAttribute)
    let title = stringAttr(element, kAXTitleAttribute)
    let description = stringAttr(element, kAXDescriptionAttribute)
    let identifier = stringAttr(element, "AXIdentifier")
    let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
    let (appName, bundleId) = appMetadata(for: element)

    var meta: [String: Any] = ["secure": secure]
    if let role, !role.isEmpty { meta["role"] = role }
    if let subrole, !subrole.isEmpty { meta["subrole"] = subrole }
    if let title, !title.isEmpty { meta["title"] = title }
    if let description, !description.isEmpty { meta["description"] = description }
    if let identifier, !identifier.isEmpty { meta["identifier"] = identifier }
    if let appName, !appName.isEmpty { meta["appName"] = appName }
    if let bundleId, !bundleId.isEmpty { meta["bundleId"] = bundleId }
    return meta
  }

  private func resolveApplicationElement(_ spec: AxTargetSpec) throws -> AXUIElement? {
    if let pid = spec.pid {
      guard NSRunningApplication(processIdentifier: pid) != nil else {
        throw HelperError(code: "ax_unsupported", message: "No running application with pid \(pid).")
      }
      return AXUIElementCreateApplication(pid)
    }
    if let bundleId = spec.bundleId, !bundleId.isEmpty {
      let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
      guard let app = apps.first else {
        throw HelperError(
          code: "ax_unsupported",
          message: "Target application '\(bundleId)' is not running."
        )
      }
      return AXUIElementCreateApplication(app.processIdentifier)
    }
    if let appName = spec.app, !appName.isEmpty {
      let lower = appName.lowercased()
      let running = NSWorkspace.shared.runningApplications.first { candidate in
        candidate.localizedName?.lowercased() == lower
          || candidate.bundleIdentifier?.lowercased() == lower
      }
      guard let app = running else {
        throw HelperError(
          code: "ax_unsupported",
          message: "Target application '\(appName)' is not running."
        )
      }
      return AXUIElementCreateApplication(app.processIdentifier)
    }
    return nil
  }

  private func matches(_ element: AXUIElement, spec: AxTargetSpec) -> Bool {
    if let wantId = spec.identifier, !wantId.isEmpty {
      guard stringAttr(element, "AXIdentifier") == wantId else { return false }
    }
    if let wantRole = spec.role, !wantRole.isEmpty {
      guard stringAttr(element, kAXRoleAttribute) == wantRole else { return false }
    }
    if let wantTitle = spec.title, !wantTitle.isEmpty {
      let title = stringAttr(element, kAXTitleAttribute) ?? ""
      let desc = stringAttr(element, kAXDescriptionAttribute) ?? ""
      let lower = wantTitle.lowercased()
      if title.lowercased() != lower && desc.lowercased() != lower {
        return false
      }
    }
    return true
  }

  private func searchTree(root: AXUIElement, spec: AxTargetSpec) -> AXUIElement? {
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var head = 0
    var visited = 0
    var matchedCount = 0

    while head < queue.count && visited < MAX_AX_VISITED_NODES {
      let (node, depth) = queue[head]
      head += 1
      visited += 1

      if depth > 0 && matches(node, spec: spec) {
        if matchedCount == spec.index { return node }
        matchedCount += 1
      }
      if depth >= MAX_AX_SEARCH_DEPTH { continue }

      if let children = copyAttr(node, kAXChildrenAttribute) as? [AXUIElement] {
        for child in children {
          queue.append((child, depth + 1))
        }
      }
    }
    return nil
  }

  private func resolveElement(_ spec: AxTargetSpec) throws -> AXUIElement {
    guard AXIsProcessTrusted() else {
      throw HelperError(
        code: "permission_missing",
        message: "Accessibility permission is not granted to OutcomeGo."
      )
    }

    if spec.focused {
      let systemWide = AXUIElementCreateSystemWide()
      if let focused = copyAttr(systemWide, kAXFocusedUIElementAttribute) {
        let el = focused as! AXUIElement
        if isGenericContainerRole(stringAttr(el, kAXRoleAttribute)),
          ensureEnhancedAccessibility(for: el)
        {
          usleep(250_000)
          if let refreshed = copyAttr(systemWide, kAXFocusedUIElementAttribute) {
            return refreshed as! AXUIElement
          }
        }
        return el
      }
      if let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
        ensureEnhancedAccessibility(for: AXUIElementCreateApplication(frontPid))
      {
        usleep(250_000)
        if let refreshed = copyAttr(systemWide, kAXFocusedUIElementAttribute) {
          return refreshed as! AXUIElement
        }
      }
      throw HelperError(
        code: "ax_unsupported",
        message: "No focused Accessibility element is currently available."
      )
    }

    let appElement = try resolveApplicationElement(spec)

    if let x = spec.x, let y = spec.y {
      let root = appElement ?? AXUIElementCreateSystemWide()
      var hit: AXUIElement?
      var status = AXUIElementCopyElementAtPosition(root, Float(x), Float(y), &hit)
      if status == .success, let initial = hit {
        if isGenericContainerRole(stringAttr(initial, kAXRoleAttribute)),
          ensureEnhancedAccessibility(for: appElement ?? initial)
        {
          for _ in 0..<3 {
            usleep(200_000)
            var refined: AXUIElement?
            if AXUIElementCopyElementAtPosition(root, Float(x), Float(y), &refined) == .success,
              let refined,
              !isGenericContainerRole(stringAttr(refined, kAXRoleAttribute))
            {
              return refined
            }
          }
          var lastHit: AXUIElement?
          if AXUIElementCopyElementAtPosition(root, Float(x), Float(y), &lastHit) == .success,
            let lastHit
          {
            return lastHit
          }
        }
        return initial
      }
      if let appElement, ensureEnhancedAccessibility(for: appElement) {
        for _ in 0..<3 {
          usleep(200_000)
          status = AXUIElementCopyElementAtPosition(root, Float(x), Float(y), &hit)
          if status == .success, let element = hit {
            return element
          }
        }
      }
      throw HelperError(
        code: "ax_unsupported",
        message: "No Accessibility element found at (\(Int(x)), \(Int(y)))."
      )
    }

    let hasFilter =
      !(spec.identifier ?? "").isEmpty || !(spec.title ?? "").isEmpty || !(spec.role ?? "").isEmpty
    guard hasFilter else {
      throw HelperError(
        code: "invalid_arguments",
        message: "Accessibility action requires coordinates (x, y) or a target locator (identifier, title, or role)."
      )
    }

    let searchRoot: AXUIElement
    if let appElement {
      searchRoot = appElement
    } else if let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
      searchRoot = AXUIElementCreateApplication(frontPid)
    } else {
      throw HelperError(
        code: "ax_unsupported",
        message: "Could not determine target application for Accessibility lookup."
      )
    }

    if let element = searchTree(root: searchRoot, spec: spec) {
      return element
    }
    if ensureEnhancedAccessibility(for: searchRoot) {
      for _ in 0..<4 {
        usleep(200_000)
        if let element = searchTree(root: searchRoot, spec: spec) {
          return element
        }
      }
    }
    throw HelperError(
      code: "ax_unsupported",
      message: "Target Accessibility element was not found in the application."
    )
  }

  func axList(_ json: [String: Any]) throws -> [String: Any] {
    let spec = AxTargetSpec(from: json)
    let front = NSWorkspace.shared.frontmostApplication
    guard let app = try resolveApplicationElement(spec) ?? front.map({ AXUIElementCreateApplication($0.processIdentifier) }) else {
      throw HelperError(code: "ax_unsupported", message: "No target application.")
    }
    ensureEnhancedAccessibility(for: app)
    let bounds: CGRect
    if let rect = json["bounds"] as? [String: Double],
      let x = rect["x"], let y = rect["y"], let width = rect["width"], let height = rect["height"] {
      bounds = CGRect(x: x, y: y, width: width, height: height)
    } else {
      bounds = CGDisplayBounds(CGMainDisplayID())
    }
    let roles: Set<String> = [
      "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
      "AXCheckBox", "AXPopUpButton", "AXTab", "AXMenuItem", "AXRadioButton", "AXSwitch",
      "AXDisclosureTriangle", "AXSecureTextField"
    ]
    let limit = min(max(json["maxItems"] as? Int ?? 40, 1), 40)
    let window = copyAttr(app, kAXFocusedWindowAttribute) ?? copyAttr(app, kAXMainWindowAttribute)
    var chromeQueue: [(AXUIElement, Int)] = []
    var webQueue: [(AXUIElement, Int)] = []
    if let window, CFGetTypeID(window) == AXUIElementGetTypeID() {
      chromeQueue.append((window as! AXUIElement, 0))
    }
    var visited = 0
    var chromeHead = 0
    var webHead = 0
    var chromeItems: [(CGPoint, [String: Any])] = []
    var webItems: [(CGPoint, [String: Any])] = []
    let chromeCap = min(16, max(limit / 4, 8))
    let webTarget = max(limit - chromeCap, 1)

    func readableLabel(for node: AXUIElement) -> String? {
      for attr in [kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue", kAXHelpAttribute] {
        if let text = stringAttr(node, attr), !text.isEmpty {
          return String(text.prefix(60))
        }
      }
      return nil
    }

    func collectNode(_ node: AXUIElement, depth: Int, inWebArea: Bool) {
      let role = stringAttr(node, kAXRoleAttribute) ?? ""
      let secure = role == "AXSecureTextField" || stringAttr(node, kAXSubroleAttribute) == "AXSecureTextField"
      let nowInWeb = inWebArea || role == "AXWebArea"
      if !secure && depth < MAX_AX_SEARCH_DEPTH && (chromeQueue.count + webQueue.count) < MAX_AX_VISITED_NODES,
        let children = copyAttr(node, kAXChildrenAttribute) as? [AXUIElement] {
        let remaining = MAX_AX_VISITED_NODES - (chromeQueue.count + webQueue.count)
        for child in children.prefix(max(0, remaining)) {
          if nowInWeb {
            webQueue.append((child, depth + 1))
          } else {
            chromeQueue.append((child, depth + 1))
          }
        }
      }
      guard secure || roles.contains(role),
        let position = copyAttr(node, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
        let size = copyAttr(node, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID()
      else { return }
      var origin = CGPoint.zero
      var dimensions = CGSize.zero
      guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
        AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
        dimensions.width > 0, dimensions.height > 0 else { return }
      let center = CGPoint(x: origin.x + dimensions.width / 2, y: origin.y + dimensions.height / 2)
      guard bounds.contains(center) else { return }
      var item: [String: Any] = [
        "role": role, "secure": secure, "x": center.x, "y": center.y,
        "width": dimensions.width, "height": dimensions.height
      ]
      if !secure {
        if let title = readableLabel(for: node) {
          item["title"] = title
        }
        if let identifier = stringAttr(node, "AXIdentifier"), !identifier.isEmpty {
          item["identifier"] = String(identifier.prefix(120))
        }
      }
      if nowInWeb {
        if webItems.count < limit { webItems.append((center, item)) }
      } else if chromeItems.count < limit {
        chromeItems.append((center, item))
      }
    }

    // Prioritize web-area interactive nodes once discovered so browser toolbars never starve page controls.
    while visited < MAX_AX_VISITED_NODES {
      if webHead < webQueue.count && webItems.count < webTarget {
        let (node, depth) = webQueue[webHead]
        webHead += 1
        visited += 1
        collectNode(node, depth: depth, inWebArea: true)
      } else if chromeHead < chromeQueue.count {
        let (node, depth) = chromeQueue[chromeHead]
        chromeHead += 1
        visited += 1
        collectNode(node, depth: depth, inWebArea: false)
      } else if webHead < webQueue.count && webItems.count < limit {
        let (node, depth) = webQueue[webHead]
        webHead += 1
        visited += 1
        collectNode(node, depth: depth, inWebArea: true)
      } else {
        break
      }
      if webItems.count >= webTarget && chromeItems.count >= chromeCap {
        break
      }
    }

    var items: [(CGPoint, [String: Any])]
    if webItems.isEmpty {
      items = Array(chromeItems.prefix(limit))
    } else {
      let webTake = Array(webItems.prefix(limit))
      let chromeAllow = max(0, limit - webTake.count)
      let chromeTake = Array(chromeItems.prefix(min(chromeCap, chromeAllow)))
      items = chromeTake + Array(webItems.prefix(limit - chromeTake.count))
    }
    items.sort { ($0.0.y, $0.0.x) < ($1.0.y, $1.0.x) }
    let (name, bundle) = appMetadata(for: app)
    var result: [String: Any] = [:]
    result["appName"] = name
    result["bundleId"] = bundle
    var pid: pid_t = 0
    if AXUIElementGetPid(app, &pid) == .success { result["pid"] = pid }
    result["items"] = items.enumerated().map { index, entry in
      var item = entry.1
      item["idx"] = index
      return item
    }
    let regularApps: [[String: Any]] = NSWorkspace.shared.runningApplications
      .filter { $0.activationPolicy == .regular && !$0.isTerminated }
      .prefix(30)
      .compactMap { running in
        guard let appName = running.localizedName, !appName.isEmpty else { return nil }
        var entry: [String: Any] = [
          "appName": String(appName.prefix(80)),
          "pid": running.processIdentifier,
          "active": running.isActive,
        ]
        if let bid = running.bundleIdentifier, !bid.isEmpty {
          entry["bundleId"] = String(bid.prefix(128))
        }
        return entry
      }
    result["runningApps"] = regularApps
    return result
  }

  private func normalizeAppQuery(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let aliases: [String: String] = [
      "edge": "microsoft edge",
      "edge浏览器": "microsoft edge",
      "h浏览器": "microsoft edge",
      "chrome": "google chrome",
      "谷歌浏览器": "google chrome",
      "微信": "wechat",
      "访达": "finder",
      "备忘录": "notes",
      "终端": "terminal",
      "系统设置": "system settings",
      "设置": "system settings",
      "浏览器": "microsoft edge",
    ]
    return aliases[trimmed] ?? trimmed
  }

  private func findRunningApp(pid: pid_t?, bundleId: String?, appName: String?) -> NSRunningApplication? {
    let apps = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
    if let pid, pid > 0, let match = apps.first(where: { $0.processIdentifier == pid }) {
      return match
    }
    if let bundleId, !bundleId.isEmpty {
      let lower = bundleId.lowercased()
      if let match = apps.first(where: { $0.bundleIdentifier?.lowercased() == lower }) {
        return match
      }
    }
    if let appName, !appName.isEmpty {
      let query = normalizeAppQuery(appName)
      let regular = apps.filter { $0.activationPolicy == .regular }
      if let exact = regular.first(where: {
        $0.localizedName?.lowercased() == query || $0.bundleIdentifier?.lowercased() == query
      }) {
        return exact
      }
      if let partial = regular.first(where: {
        ($0.localizedName?.lowercased().contains(query) ?? false)
          || ($0.bundleIdentifier?.lowercased().contains(query) ?? false)
      }) {
        return partial
      }
    }
    return nil
  }

  func focusApp(_ json: [String: Any]) throws -> [String: Any] {
    let rawPid = json["pid"] as? Int
    let pid = rawPid.flatMap { $0 > 0 ? pid_t($0) : nil }
    let bundleId = (json["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let appName = (json["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard pid != nil || !(bundleId ?? "").isEmpty || !(appName ?? "").isEmpty else {
      throw HelperError(code: "invalid_arguments", message: "focusApp requires app, bundleId, or pid.")
    }
    try injector.checkCommand()

    var target = findRunningApp(pid: pid, bundleId: bundleId, appName: appName)
    if target == nil {
      // Try launching an installed app when not currently running.
      let launchArgs: [String]
      if let bundleId, !bundleId.isEmpty {
        launchArgs = ["-b", bundleId]
      } else if let appName, !appName.isEmpty {
        launchArgs = ["-a", appName]
      } else {
        launchArgs = []
      }
      if !launchArgs.isEmpty {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = launchArgs
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        try? proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus == 0 {
          usleep(350_000)
          target = findRunningApp(pid: pid, bundleId: bundleId, appName: appName)
        }
      }
    }

    guard let app = target else {
      throw HelperError(
        code: "ax_unsupported",
        message: "Target application '\(appName ?? bundleId ?? String(pid ?? 0))' is not running and could not be opened."
      )
    }

    try injector.checkCommand()
    app.unhide()
    app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
    if AXIsProcessTrusted() {
      let axApp = AXUIElementCreateApplication(app.processIdentifier)
      ensureEnhancedAccessibility(for: axApp)
      if let windows = copyAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], let first = windows.first {
        _ = AXUIElementSetAttributeValue(first, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = AXUIElementPerformAction(first, kAXRaiseAction as CFString)
      }
    }
    usleep(120_000)
    var meta: [String: Any] = ["secure": false, "role": "AXApplication"]
    if let name = app.localizedName, !name.isEmpty { meta["appName"] = name }
    if let bid = app.bundleIdentifier, !bid.isEmpty { meta["bundleId"] = bid }
    return meta
  }

  func inspect(_ spec: AxTargetSpec) -> [String: Any]? {
    guard AXIsProcessTrusted() else { return nil }
    guard let element = try? resolveElement(spec) else { return nil }
    return elementMetadata(element)
  }

  func press(_ spec: AxTargetSpec) throws -> [String: Any] {
    let element = try resolveElement(spec)
    var actionsRef: CFArray?
    if AXUIElementCopyActionNames(element, &actionsRef) == .success,
      let actions = actionsRef as? [String],
      !actions.contains(kAXPressAction)
    {
      throw HelperError(
        code: "ax_unsupported",
        message: "Target control does not support AXPress in Background mode. Use Drive mode (click) instead."
      )
    }
    try injector.checkCommand()
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    guard result == .success else {
      throw HelperError(
        code: "ax_unsupported",
        message: "AXPress failed with AXError \(result.rawValue). The control may not support Background mode; use Drive mode (click) instead."
      )
    }
    return elementMetadata(element)
  }

  func focus(_ spec: AxTargetSpec) throws -> [String: Any] {
    let element = try resolveElement(spec)
    guard isAttributeSettable(element, kAXFocusedAttribute) else {
      throw HelperError(
        code: "ax_unsupported",
        message: "Target control does not support AXFocused in Background mode. Use Drive mode (click) instead."
      )
    }
    try injector.checkCommand()
    let result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    guard result == .success else {
      throw HelperError(
        code: "ax_unsupported",
        message: "AXFocused failed with AXError \(result.rawValue). Use Drive mode (click) instead."
      )
    }
    return elementMetadata(element)
  }

  func insertText(_ spec: AxTargetSpec, text: String, replace: Bool) throws -> [String: Any] {
    let element = try resolveElement(spec)
    let secure = isSecureElement(element)

    // Never read AXValue on secure text fields (Requirement 6.1).
    if !replace && isAttributeSettable(element, kAXSelectedTextAttribute) {
      try injector.checkCommand()
      let status = AXUIElementSetAttributeValue(
        element,
        kAXSelectedTextAttribute as CFString,
        text as CFTypeRef
      )
      if status == .success {
        return elementMetadata(element)
      }
    }

    if secure {
      if replace && isAttributeSettable(element, kAXValueAttribute) {
        try injector.checkCommand()
        let status = AXUIElementSetAttributeValue(
          element,
          kAXValueAttribute as CFString,
          text as CFTypeRef
        )
        if status == .success {
          return elementMetadata(element)
        }
      }
      throw HelperError(
        code: "ax_unsupported",
        message: "Secure text field does not support write-only Accessibility text insertion in Background mode. Use Drive mode or set replace=true if supported."
      )
    }

    guard isAttributeSettable(element, kAXValueAttribute) else {
      throw HelperError(
        code: "ax_unsupported",
        message: "Target control does not support AXValue text insertion in Background mode. Use Drive mode (click + type) instead."
      )
    }

    let nextValue: String
    if replace {
      nextValue = text
    } else {
      let existing = stringAttr(element, kAXValueAttribute) ?? ""
      nextValue = existing + text
    }

    try injector.checkCommand()
    let status = AXUIElementSetAttributeValue(
      element,
      kAXValueAttribute as CFString,
      nextValue as CFTypeRef
    )
    guard status == .success else {
      throw HelperError(
        code: "ax_unsupported",
        message: "Setting AXValue failed with AXError \(status.rawValue). Use Drive mode (click + type) instead."
      )
    }
    return elementMetadata(element)
  }
}

// MARK: - Command dispatcher and lifecycle safety

private let injector = InputInjector()
private let monitor = InputMonitor()
private let accessibility = AccessibilityDriver()
private let commandQueue = DispatchQueue(label: "outcomego.screen-input.commands", qos: .userInteractive)
private let shutdownLock = NSLock()
private var shuttingDown = false

private func shutdownAndExit(_ exitCode: Int32 = 0) -> Never {
  shutdownLock.lock()
  let already = shuttingDown
  shuttingDown = true
  shutdownLock.unlock()
  if !already {
    _ = monitor.setActive(false, escapeWindowMs: nil)
    injector.releaseAll()
  }
  exit(exitCode)
}

private func handleCommandLine(_ rawLine: String) {
  let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else { return }
  guard let data = trimmed.data(using: .utf8),
    let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let id = json["id"] as? String,
    let command = json["command"] as? String
  else {
    emitAsyncError(code: "invalid_protocol", message: "Malformed JSON command line.")
    return
  }

  // `releaseAll` must preempt any in-flight command immediately rather than waiting in commandQueue.
  if command == "releaseAll" {
    injector.releaseAll()
    emitResponseOk(id: id)
    return
  }

  // `watch` also executes immediately so monitoring transitions are never blocked by a slow drag/click.
  if command == "watch" {
    let active = (json["active"] as? Bool) ?? false
    let escapeWindowMs = json["escapeWindowMs"] as? Int
    let (ok, error) = monitor.setActive(active, escapeWindowMs: escapeWindowMs)
    if ok {
      emitResponseOk(id: id, result: ["active": active])
    } else {
      emitResponseError(
        id: id,
        code: "input_monitor_unavailable",
        message: error ?? "input_monitor_unavailable: Failed to install input monitor."
      )
    }
    return
  }

  let enqueuedEpoch = injector.currentEpoch()
  commandQueue.async {
    injector.commandEpoch = enqueuedEpoch
    do {
      try injector.checkCommand()
      switch command {
      case "ping":
        emitResponseOk(id: id, result: ["pong": true])

      case "click":
        try injector.click(
          x: json["x"] as? Double,
          y: json["y"] as? Double,
          buttonRaw: json["button"] as? String,
          count: (json["count"] as? Int) ?? 1,
          modifiersRaw: json["modifiers"] as? String,
          holdDurationMs: json["holdDurationMs"] as? Int
        )
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "move":
        try injector.move(x: json["x"] as? Double, y: json["y"] as? Double)
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "drag":
        let rawPath = (json["path"] as? [[String: Any]]) ?? []
        let points: [CGPoint] = rawPath.compactMap { entry in
          guard let x = entry["x"] as? Double, let y = entry["y"] as? Double else { return nil }
          return CGPoint(x: x, y: y)
        }
        try injector.drag(
          path: points,
          buttonRaw: json["button"] as? String,
          modifiersRaw: json["modifiers"] as? String
        )
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "type":
        guard let text = json["text"] as? String else {
          throw HelperError(code: "invalid_arguments", message: "Missing text field.")
        }
        try injector.typeText(text)
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "key":
        guard let key = json["key"] as? String else {
          throw HelperError(code: "invalid_arguments", message: "Missing key field.")
        }
        try injector.pressKey(key, modifiersRaw: json["modifiers"] as? String)
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "scroll":
        guard let direction = json["direction"] as? String else {
          throw HelperError(code: "invalid_arguments", message: "Missing direction field.")
        }
        try injector.scroll(
          x: json["x"] as? Double,
          y: json["y"] as? Double,
          direction: direction,
          amount: (json["amount"] as? Int) ?? 3,
          modifiersRaw: json["modifiers"] as? String
        )
        try injector.checkCommand()
        emitResponseOk(id: id)

      case "axPress":
        let meta = try accessibility.press(AxTargetSpec(from: json))
        try injector.checkCommand()
        emitResponseOk(id: id, result: meta)

      case "axFocus":
        let meta = try accessibility.focus(AxTargetSpec(from: json))
        try injector.checkCommand()
        emitResponseOk(id: id, result: meta)

      case "axInsertText":
        guard let text = json["text"] as? String else {
          throw HelperError(code: "invalid_arguments", message: "Missing text field for axInsertText.")
        }
        let replace = (json["replace"] as? Bool) ?? false
        let meta = try accessibility.insertText(AxTargetSpec(from: json), text: text, replace: replace)
        try injector.checkCommand()
        emitResponseOk(id: id, result: meta)

      case "focusApp":
        let meta = try accessibility.focusApp(json)
        try injector.checkCommand()
        emitResponseOk(id: id, result: meta)

      case "axList":
        try injector.checkCommand()
        emitResponseOk(id: id, result: try accessibility.axList(json))

      case "axInspect":
        let meta = accessibility.inspect(AxTargetSpec(from: json))
        try injector.checkCommand()
        emitResponseOk(id: id, result: meta ?? NSNull())

      default:
        emitResponseError(id: id, code: "unknown_command", message: "Unknown command: \(command)")
      }
    } catch let err as HelperError {
      if enqueuedEpoch != injector.currentEpoch() {
        emitResponseError(id: id, code: "cancelled", message: "Screen command cancelled.")
        return
      }
      emitResponseError(id: id, code: err.code, message: err.message)
    } catch {
      emitResponseError(id: id, code: "execution_failed", message: error.localizedDescription)
    }
  }
}

// Watch parent exit so a parent crash still releases all keys and terminates cleanly.
let parentPid = getppid()
let parentWatch = DispatchSource.makeProcessSource(
  identifier: parentPid,
  eventMask: .exit,
  queue: .main
)
parentWatch.setEventHandler { shutdownAndExit(0) }
parentWatch.resume()
if getppid() != parentPid || kill(parentPid, 0) != 0 {
  shutdownAndExit(0)
}

// Trap SIGTERM and SIGINT so external termination releases any held keys/buttons before exit.
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSource.setEventHandler { shutdownAndExit(0) }
sigTermSource.resume()
let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSource.setEventHandler { shutdownAndExit(0) }
sigIntSource.resume()

// Read JSON command lines from stdin; EOF releases held keys and exits cleanly.
let stdinHandle = FileHandle.standardInput
var stdinBuffer = Data()
stdinHandle.readabilityHandler = { handle in
  let chunk = handle.availableData
  if chunk.isEmpty {
    shutdownAndExit(0)
  }
  stdinBuffer.append(chunk)
  while let newline = stdinBuffer.firstIndex(of: 0x0A) {
    let line = String(decoding: stdinBuffer[stdinBuffer.startIndex..<newline], as: UTF8.self)
    stdinBuffer.removeSubrange(stdinBuffer.startIndex...newline)
    handleCommandLine(line)
  }
}

emitJSON(["type": "ready", "protocolVersion": 1])
RunLoop.main.run()
