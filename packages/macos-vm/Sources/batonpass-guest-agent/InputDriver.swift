import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Native macOS CGEvent + NSWorkspace input driver implementing all 9 `guest.act` actions.
/// Uses `CGEventKeyboardSetUnicodeString` for text entry (NEVER touches the guest clipboard).
enum InputDriver {
  private static let maxTypeChars = 4096
  private static let maxWaitMs = 10_000
  private static let smoothGlideSteps = 6
  private static let smoothGlideDurationSec: Double = 0.09
  private static let pointerLock = NSLock()
  private static var lastCursorPoint: CGPoint?

  static func handleAct(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    let actionDict = (params["action"] as? [String: Any]) ?? params
    guard let kind = actionDict["kind"] as? String, !kind.isEmpty else {
      return .failure(.invalidArguments("guest.act requires action.kind"))
    }

    switch kind {
    case "wait":
      guard let ms = GuestJson.parseNonNegativeInt(actionDict["ms"], maxValue: maxWaitMs) else {
        return .failure(.invalidArguments("wait requires ms integer in 0..\(maxWaitMs)"))
      }
      if ms > 0 {
        Thread.sleep(forTimeInterval: Double(ms) / 1000.0)
      }
      return .success(["ok": true, "kind": "wait", "ms": ms])

    case "open_app":
      let rawApp = (actionDict["app"] as? String)
        ?? (actionDict["appName"] as? String)
        ?? (actionDict["bundleId"] as? String)
        ?? ""
      let appName = rawApp.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !appName.isEmpty, appName.count <= 256, !appName.contains("\0") else {
        return .failure(.invalidArguments("open_app requires non-empty app name or bundleId"))
      }
      return openApplication(appName)

    default:
      break
    }

    // All pointer/keyboard actions require Accessibility permission
    guard AXIsProcessTrusted() else {
      return .failure(.permissionDenied("ACCESSIBILITY_DENIED: Accessibility permission is not granted for BatonPass Guest Agent"))
    }

    switch kind {
    case "move":
      guard let pt = parsePoint(actionDict, xKey: "x", yKey: "y") else {
        return .failure(.invalidArguments("move requires finite numeric x and y"))
      }
      smoothMovePointer(to: pt)
      return .success(["ok": true, "kind": "move"])

    case "click":
      guard let pt = parsePoint(actionDict, xKey: "x", yKey: "y") else {
        return .failure(.invalidArguments("click requires finite numeric x and y"))
      }
      let button = (actionDict["button"] as? String) ?? "left"
      postClick(at: pt, button: button, clickCount: 1)
      return .success(["ok": true, "kind": "click", "button": button])

    case "double_click":
      guard let pt = parsePoint(actionDict, xKey: "x", yKey: "y") else {
        return .failure(.invalidArguments("double_click requires finite numeric x and y"))
      }
      let button = (actionDict["button"] as? String) ?? "left"
      postClick(at: pt, button: button, clickCount: 2)
      return .success(["ok": true, "kind": "double_click", "button": button])

    case "drag":
      guard let fromPt = parsePoint(actionDict, xKey: "fromX", yKey: "fromY"),
            let toPt = parsePoint(actionDict, xKey: "toX", yKey: "toY")
      else {
        return .failure(.invalidArguments("drag requires finite fromX, fromY, toX, toY"))
      }
      let durationMs = max(80, min(5_000, GuestJson.parseNonNegativeInt(actionDict["durationMs"], maxValue: 5_000) ?? 320))
      postDrag(from: fromPt, to: toPt, durationMs: durationMs)
      return .success(["ok": true, "kind": "drag"])

    case "scroll":
      guard let pt = parsePoint(actionDict, xKey: "x", yKey: "y"),
            let dx = GuestJson.parseFiniteDouble(actionDict["deltaX"]),
            let dy = GuestJson.parseFiniteDouble(actionDict["deltaY"])
      else {
        return .failure(.invalidArguments("scroll requires finite x, y, deltaX, deltaY"))
      }
      postScroll(at: pt, deltaX: Int32(max(-5000, min(5000, Int(round(dx))))), deltaY: Int32(max(-5000, min(5000, Int(round(dy))))))
      return .success(["ok": true, "kind": "scroll"])

    case "type":
      guard let text = actionDict["text"] as? String, !text.isEmpty, text.count <= maxTypeChars else {
        return .failure(.invalidArguments("type requires non-empty text (<= \(maxTypeChars) chars)"))
      }
      postUnicodeText(text)
      return .success(["ok": true, "kind": "type", "chars": text.count])

    case "hotkey":
      guard let rawKey = actionDict["key"] as? String,
            (rawKey == " " || !rawKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      else {
        return .failure(.invalidArguments("hotkey requires non-empty key string"))
      }
      let rawMods = (actionDict["modifiers"] as? [String]) ?? []
      return postHotkey(key: rawKey, modifiers: rawMods)

    default:
      return .failure(.invalidArguments("Unsupported guest.act action kind: \(kind)"))
    }
  }

  // MARK: - Pointer Events

  private static func parsePoint(_ dict: [String: Any], xKey: String, yKey: String) -> CGPoint? {
    guard let x = GuestJson.parseFiniteDouble(dict[xKey]),
          let y = GuestJson.parseFiniteDouble(dict[yKey]),
          abs(x) <= 32_768, abs(y) <= 32_768
    else {
      return nil
    }
    return CGPoint(x: x, y: y)
  }

  private static func currentPointerStartPoint() -> CGPoint? {
    pointerLock.lock()
    let saved = lastCursorPoint
    pointerLock.unlock()
    if let saved = saved {
      return saved
    }
    return CGEvent(source: nil)?.location
  }

  private static func recordLastCursorPoint(_ pt: CGPoint) {
    pointerLock.lock()
    lastCursorPoint = pt
    pointerLock.unlock()
  }

  private static func postMouseMove(to pt: CGPoint, source: CGEventSource? = nil) {
    let src = source ?? CGEventSource(stateID: .hidSystemState)
    let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)
    ev?.post(tap: .cghidEventTap)
  }

  /// Glides the synthetic macOS cursor smoothly over ~90ms / 6 ease-out steps so native hover
  /// states, menus, and tooltips stay naturally synchronized with the host-side cyan Agent cursor.
  private static func smoothMovePointer(
    to target: CGPoint,
    steps: Int = smoothGlideSteps,
    durationSec: Double = smoothGlideDurationSec
  ) {
    let src = CGEventSource(stateID: .hidSystemState)
    if let start = currentPointerStartPoint() {
      let dx = target.x - start.x
      let dy = target.y - start.y
      let dist = hypot(dx, dy)
      if dist >= 8.0 && steps > 1 {
        let stepDelay = durationSec / Double(steps)
        for i in 1...steps {
          let rawT = Double(i) / Double(steps)
          // Cubic ease-out matches host AgentOverlayView glide curve
          let eased = 1.0 - pow(1.0 - rawT, 3.0)
          let cur = CGPoint(
            x: start.x + dx * CGFloat(eased),
            y: start.y + dy * CGFloat(eased)
          )
          postMouseMove(to: cur, source: src)
          if i < steps {
            Thread.sleep(forTimeInterval: stepDelay)
          }
        }
        recordLastCursorPoint(target)
        return
      }
    }
    postMouseMove(to: target, source: src)
    recordLastCursorPoint(target)
  }

  private static func postClick(at pt: CGPoint, button: String, clickCount: Int) {
    let src = CGEventSource(stateID: .hidSystemState)
    let downType: CGEventType
    let upType: CGEventType
    let cgButton: CGMouseButton

    switch button.lowercased() {
    case "right":
      downType = .rightMouseDown
      upType = .rightMouseUp
      cgButton = .right
    case "middle":
      downType = .otherMouseDown
      upType = .otherMouseUp
      cgButton = .center
    default:
      downType = .leftMouseDown
      upType = .leftMouseUp
      cgButton = .left
    }

    smoothMovePointer(to: pt)
    Thread.sleep(forTimeInterval: 0.015)

    for state in 1...max(1, clickCount) {
      if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgButton) {
        down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
        down.post(tap: .cghidEventTap)
      }
      Thread.sleep(forTimeInterval: 0.02)
      if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgButton) {
        up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
        up.post(tap: .cghidEventTap)
      }
      if state < clickCount {
        Thread.sleep(forTimeInterval: 0.04)
      }
    }
  }

  private static func postDrag(from start: CGPoint, to end: CGPoint, durationMs: Int) {
    let src = CGEventSource(stateID: .hidSystemState)
    let steps = max(8, min(30, durationMs / 16))
    let stepDelay = Double(durationMs) / 1000.0 / Double(steps)

    smoothMovePointer(to: start)
    Thread.sleep(forTimeInterval: 0.02)

    if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left) {
      down.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.02)

    for i in 1...steps {
      let t = CGFloat(i) / CGFloat(steps)
      let cur = CGPoint(
        x: start.x + (end.x - start.x) * t,
        y: start.y + (end.y - start.y) * t
      )
      if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left) {
        drag.post(tap: .cghidEventTap)
      }
      Thread.sleep(forTimeInterval: stepDelay)
    }

    if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) {
      up.post(tap: .cghidEventTap)
    }
    recordLastCursorPoint(end)
  }

  private static func postScroll(at pt: CGPoint, deltaX: Int32, deltaY: Int32) {
    let src = CGEventSource(stateID: .hidSystemState)
    smoothMovePointer(to: pt)
    Thread.sleep(forTimeInterval: 0.01)
    if let ev = CGEvent(
      scrollWheelEvent2Source: src,
      units: .pixel,
      wheelCount: 2,
      wheel1: deltaY,
      wheel2: deltaX,
      wheel3: 0
    ) {
      ev.post(tap: .cghidEventTap)
    }
  }

  // MARK: - Unicode Keyboard Typing (Zero Clipboard Pollution)

  private static func postUnicodeText(_ text: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")

    var chunk: [UniChar] = []
    let flushChunk = {
      guard !chunk.isEmpty else { return }
      var units = chunk
      if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
         let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
      {
        down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
      }
      chunk.removeAll(keepingCapacity: true)
      Thread.sleep(forTimeInterval: 0.008)
    }

    for scalar in normalized.unicodeScalars {
      if scalar == "\n" {
        flushChunk()
        postVirtualKey(36, flags: [], source: src) // Return
        Thread.sleep(forTimeInterval: 0.012)
      } else if scalar == "\t" {
        flushChunk()
        postVirtualKey(48, flags: [], source: src) // Tab
        Thread.sleep(forTimeInterval: 0.012)
      } else {
        for u in scalar.utf16 {
          chunk.append(u)
        }
        // Keep chunks <= 16 UTF-16 code units (macOS CGEvent unicode buffer sweet spot)
        if chunk.count >= 16 {
          flushChunk()
        }
      }
    }
    flushChunk()
  }

  // MARK: - Hotkeys & Full macOS Virtual KeyCode Table

  private static func postHotkey(key: String, modifiers: [String]) -> Result<[String: Any], GuestAgentError> {
    guard let keyCode = virtualKeyCode(for: key) else {
      return .failure(.invalidArguments("Unknown macOS hotkey key: \"\(key)\""))
    }
    var flags: CGEventFlags = []
    for raw in modifiers {
      switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      case "command", "cmd", "meta", "super":
        flags.insert(.maskCommand)
      case "control", "ctrl":
        flags.insert(.maskControl)
      case "option", "opt", "alt":
        flags.insert(.maskAlternate)
      case "shift":
        flags.insert(.maskShift)
      default:
        return .failure(.invalidArguments("Unknown macOS key modifier: \"\(raw)\""))
      }
    }

    let src = CGEventSource(stateID: .hidSystemState)
    postVirtualKey(keyCode, flags: flags, source: src)
    return .success(["ok": true, "kind": "hotkey", "key": key, "modifiers": modifiers])
  }

  private static func postVirtualKey(_ keyCode: CGKeyCode, flags: CGEventFlags, source: CGEventSource?) {
    if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true) {
      down.flags = flags
      down.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.025)
    if let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) {
      up.flags = flags
      up.post(tap: .cghidEventTap)
    }
  }

  static func virtualKeyCode(for rawKey: String) -> CGKeyCode? {
    if rawKey == " " {
      return 49
    }
    let k = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let table: [String: CGKeyCode] = [
      // Letters (ANSI US layout)
      "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
      "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
      "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46,
      // Digits
      "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29,
      // Punctuation
      "=": 24, "-": 27, "]": 30, "[": 33, "'": 39, ";": 41, "\\": 42, ",": 43, "/": 44, ".": 47, "`": 50,
      // Special keys
      "return": 36, "enter": 36,
      "tab": 48,
      "space": 49, " ": 49,
      "delete": 51, "backspace": 51,
      "escape": 53, "esc": 53,
      "forwarddelete": 117, "forward_delete": 117,
      "home": 115, "end": 119, "pageup": 116, "page_up": 116, "pagedown": 121, "page_down": 121,
      // Arrow keys
      "left": 123, "arrowleft": 123,
      "right": 124, "arrowright": 124,
      "down": 125, "arrowdown": 125,
      "up": 126, "arrowup": 126,
      // Function keys
      "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
      "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]
    return table[k]
  }

  // MARK: - Open Application (Argument Array Only, Zero Shell Injection)

  private static func openApplication(_ appIdentifier: String) -> Result<[String: Any], GuestAgentError> {
    // 1. Try bundle identifier directly via NSWorkspace
    var appURL: URL?
    let lookup = {
      appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: appIdentifier)
    }
    if Thread.isMainThread {
      lookup()
    } else {
      DispatchQueue.main.sync(execute: lookup)
    }

    if let url = appURL {
      let sem = DispatchSemaphore(value: 0)
      var openErr: Error?
      let cfg = NSWorkspace.OpenConfiguration()
      cfg.activates = true
      NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, err in
        openErr = err
        sem.signal()
      }
      _ = sem.wait(timeout: .now() + 8)
      if let err = openErr {
        return .failure(.internalError("Failed opening app \(appIdentifier): \(err.localizedDescription)"))
      }
      return .success(["ok": true, "kind": "open_app", "app": appIdentifier])
    }

    // 2. Fallback: `/usr/bin/open -a <appName>` using argv array (NEVER shell string!)
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-a", appIdentifier]
    let errPipe = Pipe()
    proc.standardError = errPipe
    proc.standardOutput = FileHandle.nullDevice
    do {
      try proc.run()
      proc.waitUntilExit()
    } catch {
      return .failure(.internalError("Failed launching /usr/bin/open: \(error.localizedDescription)"))
    }
    if proc.terminationStatus != 0 {
      let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? "exit \(proc.terminationStatus)"
      return .failure(.invalidTarget("Cannot open application \"\(appIdentifier)\": \(errText)"))
    }
    return .success(["ok": true, "kind": "open_app", "app": appIdentifier])
  }
}
