import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Wave 4 + Phase 2 P0-5: Passive semantic trajectory recorder for Show-Don't-Tell human demonstrations
/// and black-box CUA observation inside the isolated macOS Guest.
///
/// Hard security & performance invariants:
/// - **Default OFF**: `recordingEnabled` starts `false`; ZERO `CGEventTap` or workspace observer
///   activity occurs until the host explicitly enables recording via `guest.set_trajectory_recording`.
/// - **Non-blocking `.listenOnly` `CGEventTap`**: runs on a dedicated background `CFRunLoop` thread,
///   NEVER calls `AXUIElement` IPC or `DispatchQueue.main.sync` inside the tap callback, enforces
///   bounded `enrichQueue` backpressure (`maxPendingEnrich = 64`, dropping & counting overflow), and
///   auto-recovers on `.tapDisabledByTimeout` / `.tapDisabledByUserInput` only while recording is enabled.
/// - **Three-state fail-closed focus classification (`allowed | sensitive | unknown`)**:
///   ANY AX failure, timeout, missing focused element, `AXUnknown` role, missing app context, or
///   app-switch transition classifies as `.unknown` (fail-closed). Both `.sensitive` and `.unknown`
///   STRICTLY forbid counting characters, recording hotkeys, target labels, window titles, or pointer
///   coordinates, coalescing into at most one minimal placeholder `{ kind: "type_summary",
///   privacyRedacted: true, charCount: 0, summary: "隐私或未知焦点（已致盲）" }` (zero length side-channel).
/// - Ordinary typing NEVER reads or stores Unicode characters or keycodes; zero `kAXValueAttribute`,
///   zero `keyboardGetUnicodeString`, zero unchecked `as!`.
final class TrajectoryRecorder {
  static let shared = TrajectoryRecorder()

  static let maxBufferedEvents: Int = 160
  static let maxPendingEnrich: Int = 64
  static let maxTimestampMs: Int = 4_102_444_800_000 // Year 2100 UTC in ms (exact in IEEE 754 Double)
  static let typingIdleFlushMs: Int64 = 700
  static let scrollAggregateWindowMs: Int64 = 500
  static let dragThresholdPt: Double = 14.0
  static let doubleClickCoalesceWindowMs: Int64 = 400
  static let doubleClickCoalesceDistancePt: Double = 6.0
  static let maxAxParentClimb: Int = 3
  static let axMessagingTimeoutSec: Float = 0.05
  static let redactedPlaceholderSummary: String = "隐私或未知焦点（已致盲）"

  // MARK: - Three-State Fail-Closed Focus Classification

  enum FocusSensitivityState: String {
    case allowed
    case sensitive
    case unknown
  }

  struct InteractionContext {
    let appName: String?
    let bundleId: String?
    let windowTitle: String?
    let targetRole: String?
    let targetLabel: String?
    let sensitivity: FocusSensitivityState

    /// Fail-closed: BOTH `.sensitive` and `.unknown` are strictly redacted.
    var isRedacted: Bool { sensitivity != .allowed }

    static func redacted(_ state: FocusSensitivityState) -> InteractionContext {
      let effective: FocusSensitivityState = (state == .sensitive) ? .sensitive : .unknown
      return InteractionContext(
        appName: nil,
        bundleId: nil,
        windowTitle: nil,
        targetRole: nil,
        targetLabel: nil,
        sensitivity: effective
      )
    }
  }

  /// Deterministic pure state machine shared between the live `CGEventTap` pipeline and
  /// `--check-trajectory-sanitize` CLI verification.
  final class StateMachine {
    private struct PendingMouseDown {
      let x: Double
      let y: Double
      let clickState: Int
      let timestampMs: Int64
    }

    private struct PendingTypingBurst {
      var startMs: Int64
      var lastMs: Int64
      var charCount: Int
      var appName: String?
      var windowTitle: String?
      var targetRole: String?
      var targetLabel: String?
    }

    private struct PendingScrollBurst {
      var startMs: Int64
      var lastMs: Int64
      var x: Double
      var y: Double
      var totalDeltaY: Double
      var appName: String?
      var windowTitle: String?
    }

    private let maxEvents: Int
    private var events: [[String: Any]] = []
    private var droppedCount: Int = 0
    private var pendingDown: PendingMouseDown?
    private var pendingTyping: PendingTypingBurst?
    private var pendingScroll: PendingScrollBurst?
    private var inRedactedBurst: Bool = false

    init(maxEvents: Int = TrajectoryRecorder.maxBufferedEvents) {
      self.maxEvents = max(1, maxEvents)
    }

    var hasPendingTyping: Bool {
      return pendingTyping != nil
    }

    func handlePrintableKey(timestampMs: Int64, ctx: InteractionContext) {
      flushScrollIfExpired(nowMs: timestampMs)

      if ctx.isRedacted {
        // Fail-closed zero-length blinding for BOTH `.sensitive` and `.unknown`:
        // discard any unflushed typing burst and NEVER accumulate charCount.
        pendingTyping = nil
        pendingScroll = nil
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }

      inRedactedBurst = false
      if var burst = pendingTyping {
        if timestampMs - burst.lastMs >= TrajectoryRecorder.typingIdleFlushMs {
          flushTyping(currentlyRedacted: false)
          pendingTyping = PendingTypingBurst(
            startMs: timestampMs,
            lastMs: timestampMs,
            charCount: 1,
            appName: ctx.appName,
            windowTitle: ctx.windowTitle,
            targetRole: ctx.targetRole,
            targetLabel: ctx.targetLabel
          )
        } else {
          burst.charCount += 1
          burst.lastMs = timestampMs
          pendingTyping = burst
        }
      } else {
        pendingTyping = PendingTypingBurst(
          startMs: timestampMs,
          lastMs: timestampMs,
          charCount: 1,
          appName: ctx.appName,
          windowTitle: ctx.windowTitle,
          targetRole: ctx.targetRole,
          targetLabel: ctx.targetLabel
        )
      }
    }

    func handleHotkey(_ hotkey: String, timestampMs: Int64, ctx: InteractionContext) {
      if ctx.isRedacted {
        // Fail-closed: NEVER record hotkeys in `.sensitive` or `.unknown` focus states.
        pendingTyping = nil
        pendingScroll = nil
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }

      flushTyping(currentlyRedacted: false)
      flushScroll()
      inRedactedBurst = false

      var ev: [String: Any] = [
        "kind": "hotkey",
        "timestamp": Int(timestampMs),
        "hotkey": hotkey,
        "summary": "快捷键 \(hotkey)",
        "privacyRedacted": false,
      ]
      attachSafeContext(to: &ev, ctx: ctx)
      appendEvent(ev)
    }

    func handleLeftMouseDown(x: Double, y: Double, clickState: Int, timestampMs: Int64, currentlyRedacted: Bool) {
      flushTyping(currentlyRedacted: currentlyRedacted)
      flushScroll()
      pendingDown = PendingMouseDown(x: x, y: y, clickState: max(1, clickState), timestampMs: timestampMs)
    }

    func handleLeftMouseUp(x: Double, y: Double, clickState: Int, timestampMs: Int64, ctx: InteractionContext) {
      let down = pendingDown ?? PendingMouseDown(x: x, y: y, clickState: max(1, clickState), timestampMs: timestampMs)
      pendingDown = nil

      flushTyping(currentlyRedacted: ctx.isRedacted)
      flushScroll()

      if ctx.isRedacted {
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }
      inRedactedBurst = false

      let dist = hypot(x - down.x, y - down.y)
      let startPt = ["x": Int(round(down.x)), "y": Int(round(down.y))]
      let endPt = ["x": Int(round(x)), "y": Int(round(y))]

      if dist >= TrajectoryRecorder.dragThresholdPt {
        var ev: [String: Any] = [
          "kind": "drag",
          "timestamp": Int(timestampMs),
          "point": startPt,
          "toPoint": endPt,
          "summary": Self.buildDragSummary(from: startPt, to: endPt, label: ctx.targetLabel),
          "privacyRedacted": false,
        ]
        attachSafeContext(to: &ev, ctx: ctx)
        appendEvent(ev)
        return
      }

      let effectiveClicks = max(down.clickState, clickState)
      if effectiveClicks >= 2 {
        // Coalesce immediately preceding single click at same spot into clean double_click
        if let last = events.last,
           (last["kind"] as? String) == "click",
           let lastTs = last["timestamp"] as? Int,
           (timestampMs - Int64(lastTs)) <= TrajectoryRecorder.doubleClickCoalesceWindowMs,
           let lastPt = last["point"] as? [String: Int],
           let lx = lastPt["x"], let ly = lastPt["y"],
           hypot(Double(lx) - down.x, Double(ly) - down.y) <= TrajectoryRecorder.doubleClickCoalesceDistancePt
        {
          events.removeLast()
        }
        var ev: [String: Any] = [
          "kind": "double_click",
          "timestamp": Int(timestampMs),
          "point": startPt,
          "summary": Self.buildClickSummary(prefix: "双击", point: startPt, label: ctx.targetLabel, role: ctx.targetRole),
          "privacyRedacted": false,
        ]
        attachSafeContext(to: &ev, ctx: ctx)
        appendEvent(ev)
      } else {
        var ev: [String: Any] = [
          "kind": "click",
          "timestamp": Int(timestampMs),
          "point": startPt,
          "summary": Self.buildClickSummary(prefix: "点击", point: startPt, label: ctx.targetLabel, role: ctx.targetRole),
          "privacyRedacted": false,
        ]
        attachSafeContext(to: &ev, ctx: ctx)
        appendEvent(ev)
      }
    }

    func handleRightMouseDown(x: Double, y: Double, timestampMs: Int64, ctx: InteractionContext) {
      flushTyping(currentlyRedacted: ctx.isRedacted)
      flushScroll()

      if ctx.isRedacted {
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }
      inRedactedBurst = false

      let pt = ["x": Int(round(x)), "y": Int(round(y))]
      var ev: [String: Any] = [
        "kind": "right_click",
        "timestamp": Int(timestampMs),
        "point": pt,
        "summary": Self.buildClickSummary(prefix: "右键点击", point: pt, label: ctx.targetLabel, role: ctx.targetRole),
        "privacyRedacted": false,
      ]
      attachSafeContext(to: &ev, ctx: ctx)
      appendEvent(ev)
    }

    func handleScroll(x: Double, y: Double, deltaY: Double, timestampMs: Int64, ctx: InteractionContext) {
      flushTyping(currentlyRedacted: ctx.isRedacted)

      if ctx.isRedacted {
        pendingScroll = nil
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }
      inRedactedBurst = false

      if var scroll = pendingScroll {
        if timestampMs - scroll.lastMs >= TrajectoryRecorder.scrollAggregateWindowMs {
          flushScroll()
          pendingScroll = PendingScrollBurst(
            startMs: timestampMs,
            lastMs: timestampMs,
            x: x,
            y: y,
            totalDeltaY: deltaY,
            appName: ctx.appName,
            windowTitle: ctx.windowTitle
          )
        } else {
          scroll.lastMs = timestampMs
          scroll.totalDeltaY += deltaY
          pendingScroll = scroll
        }
      } else {
        pendingScroll = PendingScrollBurst(
          startMs: timestampMs,
          lastMs: timestampMs,
          x: x,
          y: y,
          totalDeltaY: deltaY,
          appName: ctx.appName,
          windowTitle: ctx.windowTitle
        )
      }
    }

    func handleAppSwitch(appName: String?, bundleId: String?, timestampMs: Int64, prevRedacted: Bool = false) {
      let cleanApp = Self.cleanShortText(appName, limit: 80)
      let sensitive = ScreenAndAx.isSensitiveApp(name: appName, bundleId: bundleId, windowTitle: nil)
      let redactedTarget = sensitive || (cleanApp == nil)
      flushTyping(currentlyRedacted: redactedTarget || prevRedacted)
      flushScroll()
      pendingDown = nil

      if redactedTarget {
        emitRedactedPlaceholderOnce(timestampMs: timestampMs)
        return
      }
      inRedactedBurst = false

      guard let validApp = cleanApp else { return }
      appendEvent([
        "kind": "app_switch",
        "timestamp": Int(timestampMs),
        "appName": validApp,
        "summary": "切换应用：\(validApp)",
        "privacyRedacted": false,
      ])
    }

    func flushTyping(currentlyRedacted: Bool) {
      guard let burst = pendingTyping else { return }
      pendingTyping = nil

      if currentlyRedacted {
        // Focus shifted into a sensitive or unknown state mid-burst -> drop count completely
        emitRedactedPlaceholderOnce(timestampMs: burst.lastMs)
        return
      }
      guard burst.charCount > 0 else { return }

      var ev: [String: Any] = [
        "kind": "type_summary",
        "timestamp": Int(burst.lastMs),
        "charCount": burst.charCount,
        "summary": "输入 \(burst.charCount) 个字符",
        "privacyRedacted": false,
      ]
      if let app = burst.appName, !app.isEmpty { ev["appName"] = app }
      if let win = burst.windowTitle, !win.isEmpty { ev["windowTitle"] = win }
      if let role = burst.targetRole, !role.isEmpty { ev["targetRole"] = role }
      if let label = burst.targetLabel, !label.isEmpty { ev["targetLabel"] = label }
      appendEvent(ev)
    }

    func flushScroll() {
      guard let scroll = pendingScroll else { return }
      pendingScroll = nil
      let pt = ["x": Int(round(scroll.x)), "y": Int(round(scroll.y))]
      let dir: String
      if scroll.totalDeltaY > 0.5 {
        dir = "向上滚动页面"
      } else if scroll.totalDeltaY < -0.5 {
        dir = "向下滚动页面"
      } else {
        dir = "滚动页面"
      }
      var ev: [String: Any] = [
        "kind": "scroll",
        "timestamp": Int(scroll.lastMs),
        "point": pt,
        "summary": dir,
        "privacyRedacted": false,
      ]
      if let app = scroll.appName, !app.isEmpty { ev["appName"] = app }
      if let win = scroll.windowTitle, !win.isEmpty { ev["windowTitle"] = win }
      appendEvent(ev)
    }

    func flushAll(currentlyRedacted: Bool) {
      flushTyping(currentlyRedacted: currentlyRedacted)
      flushScroll()
    }

    func discardPending() {
      pendingTyping = nil
      pendingScroll = nil
      pendingDown = nil
      inRedactedBurst = false
    }

    func clearBuffer() {
      events.removeAll()
      droppedCount = 0
      inRedactedBurst = false
    }

    func drain(sinceMs: Int64?, limit: Int, clear: Bool, currentlyRedacted: Bool) -> (events: [[String: Any]], droppedCount: Int) {
      flushAll(currentlyRedacted: currentlyRedacted)
      let clampedLimit = max(1, min(maxEvents, limit))
      let filtered: [[String: Any]]
      if let since = sinceMs {
        filtered = events.filter { ev in
          guard let ts = ev["timestamp"] as? Int else { return false }
          return Int64(ts) >= since
        }
      } else {
        filtered = events
      }
      let out = filtered.count > clampedLimit ? Array(filtered.suffix(clampedLimit)) : filtered
      let dropped = droppedCount
      if clear {
        events.removeAll()
        droppedCount = 0
        inRedactedBurst = false
      }
      return (out, dropped)
    }

    private func flushScrollIfExpired(nowMs: Int64) {
      if let scroll = pendingScroll, nowMs - scroll.lastMs >= TrajectoryRecorder.scrollAggregateWindowMs {
        flushScroll()
      }
    }

    private func emitRedactedPlaceholderOnce(timestampMs: Int64) {
      guard !inRedactedBurst else { return }
      inRedactedBurst = true
      appendEvent([
        "kind": "type_summary",
        "timestamp": Int(timestampMs),
        "charCount": 0,
        "summary": TrajectoryRecorder.redactedPlaceholderSummary,
        "privacyRedacted": true,
      ])
    }

    private func attachSafeContext(to ev: inout [String: Any], ctx: InteractionContext) {
      guard !ctx.isRedacted else { return }
      if let app = ctx.appName, !app.isEmpty { ev["appName"] = app }
      if let win = ctx.windowTitle, !win.isEmpty { ev["windowTitle"] = win }
      if let role = ctx.targetRole, !role.isEmpty { ev["targetRole"] = role }
      if let label = ctx.targetLabel, !label.isEmpty { ev["targetLabel"] = label }
    }

    private func appendEvent(_ ev: [String: Any]) {
      if events.count >= maxEvents {
        events.removeFirst()
        droppedCount += 1
      }
      events.append(ev)
    }

    private static func cleanShortText(_ raw: String?, limit: Int) -> String? {
      guard let raw = raw else { return nil }
      var out = ""
      out.reserveCapacity(min(limit, raw.count))
      var prevSpace = false
      for scalar in raw.unicodeScalars {
        if scalar == "\n" || scalar == "\r" || scalar == "\t" || scalar == " " {
          if !prevSpace && !out.isEmpty {
            out.append(" ")
            prevSpace = true
          }
        } else if scalar.value >= 0x20 && scalar.value != 0x7F {
          out.unicodeScalars.append(scalar)
          prevSpace = false
        }
      }
      let trimmed = out.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return nil }
      if trimmed.count <= limit { return trimmed }
      return String(trimmed.prefix(limit)) + "…"
    }

    private static func buildClickSummary(prefix: String, point: [String: Int], label: String?, role: String?) -> String {
      if let lbl = label, !lbl.isEmpty {
        return "\(prefix)「\(lbl)」"
      }
      if let r = role, !r.isEmpty, r != "AXUnknown" {
        return "\(prefix) \(r) (\(point["x"] ?? 0), \(point["y"] ?? 0))"
      }
      return "\(prefix) (\(point["x"] ?? 0), \(point["y"] ?? 0))"
    }

    private static func buildDragSummary(from: [String: Int], to: [String: Int], label: String?) -> String {
      let coords = "(\(from["x"] ?? 0), \(from["y"] ?? 0)) → (\(to["x"] ?? 0), \(to["y"] ?? 0))"
      if let lbl = label, !lbl.isEmpty {
        return "拖拽「\(lbl)」\(coords)"
      }
      return "拖拽 \(coords)"
    }
  }

  // MARK: - Hotkey Whitelist Classifier (Zero Plaintext Typing Storage)

  private static let modifierKeyCodes: Set<Int64> = [54, 55, 56, 57, 58, 59, 60, 61, 62, 63]

  private static let structuralNavKeys: [Int64: String] = [
    36: "Return",
    76: "Return",
    48: "Tab",
    53: "Escape",
    51: "Delete",
    117: "ForwardDelete",
  ]

  private static let shortcutKeyNames: [Int64: String] = [
    0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V",
    11: "B", 12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T",
    18: "1", 19: "2", 20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9",
    26: "7", 27: "-", 28: "8", 29: "0", 30: "]", 31: "O", 32: "U", 33: "[",
    34: "I", 35: "P", 36: "Return", 37: "L", 38: "J", 39: "'", 40: "K",
    41: ";", 42: "\\", 43: ",", 44: "/", 45: "N", 46: "M", 47: ".",
    48: "Tab", 49: "Space", 50: "`", 51: "Delete", 53: "Escape", 76: "Return",
    96: "F5", 97: "F6", 98: "F7", 99: "F3", 100: "F8", 101: "F9",
    103: "F11", 109: "F10", 111: "F12", 115: "Home", 116: "PageUp",
    117: "ForwardDelete", 118: "F4", 119: "End", 120: "F2", 121: "PageDown",
    122: "F1", 123: "Left", 124: "Right", 125: "Down", 126: "Up",
  ]

  enum KeyClassification: Equatable {
    case ignore
    case printableKey
    case hotkey(String)
  }

  /// Classifies a `keyDown` strictly without ever reading Unicode characters:
  /// - Modifier-only keycodes -> `.ignore`
  /// - `Cmd`/`Ctrl`/`Opt` combinations -> `.hotkey("Cmd+S")` (only for whitelisted keycodes)
  /// - Structural navigation keys (`Return`/`Tab`/`Escape`/`Delete`/`ForwardDelete`) -> `.hotkey(...)`
  /// - All other ordinary typing keys -> `.printableKey` (zero keycode retained!)
  static func classifyKeyDown(
    keyCode: Int64,
    hasCmd: Bool,
    hasCtrl: Bool,
    hasOpt: Bool,
    hasShift: Bool
  ) -> KeyClassification {
    if modifierKeyCodes.contains(keyCode) {
      return .ignore
    }
    if hasCmd || hasCtrl || hasOpt {
      guard let keyName = shortcutKeyNames[keyCode] else {
        return .ignore
      }
      var parts: [String] = []
      if hasCtrl { parts.append("Ctrl") }
      if hasOpt { parts.append("Opt") }
      if hasShift { parts.append("Shift") }
      if hasCmd { parts.append("Cmd") }
      parts.append(keyName)
      return .hotkey(parts.joined(separator: "+"))
    }
    if let nav = structuralNavKeys[keyCode] {
      if nav == "Tab" && hasShift {
        return .hotkey("Shift+Tab")
      }
      return .hotkey(nav)
    }
    return .printableKey
  }

  /// Pure three-state focus classifier used by `--check-trajectory-sanitize` and aligned 1:1 with live AX probes:
  /// - `.sensitive`: sensitive app, sensitive window title, `AXSecureTextField`, or sensitive AX metadata
  /// - `.unknown`: AX probe failed/timed out, missing appName, or missing/`AXUnknown` element role (fail-closed!)
  /// - `.allowed`: ONLY when frontmost app is confirmed non-sensitive AND a valid non-sensitive AX role is resolved
  static func classifySyntheticFocusState(
    appName: String?,
    bundleId: String?,
    windowTitle: String?,
    role: String?,
    subrole: String?,
    label: String?,
    identifier: String?,
    axFailed: Bool
  ) -> FocusSensitivityState {
    if ScreenAndAx.isSensitiveApp(name: appName, bundleId: bundleId, windowTitle: windowTitle) {
      return .sensitive
    }
    let trimmedRole = role?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if ScreenAndAx.isSensitiveAxElement(
      role: trimmedRole,
      subrole: subrole,
      title: label,
      label: label,
      helpText: nil,
      linkedLabel: nil,
      identifier: identifier
    ) {
      return .sensitive
    }
    let cleanApp = sanitizeInlineText(appName, limit: 80)
    if axFailed || cleanApp == nil || trimmedRole.isEmpty || trimmedRole == "AXUnknown" {
      return .unknown
    }
    return .allowed
  }

  // MARK: - Pure CLI Self-Test Entrypoint (`--check-trajectory-sanitize`)

  static func evaluateSanitizeCheck(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let inputs = params["inputs"] as? [[String: Any]] else {
      return .failure(.invalidArguments("--check-trajectory-sanitize requires array params.inputs"))
    }
    let machine = StateMachine(maxEvents: maxBufferedEvents)
    var lastRedacted = true

    for item in inputs {
      guard let kind = item["type"] as? String else { continue }
      let ts = Int64(GuestJson.parseNonNegativeInt(item["timestampMs"], maxValue: maxTimestampMs) ?? 1_700_000_000_000)
      let appName = item["appName"] as? String
      let bundleId = item["bundleId"] as? String
      let windowTitle = item["windowTitle"] as? String
      let role = (item["focusedRole"] as? String) ?? (item["targetRole"] as? String)
      let subrole = (item["focusedSubrole"] as? String) ?? (item["targetSubrole"] as? String)
      let label = (item["focusedLabel"] as? String) ?? (item["targetLabel"] as? String)
      let axFailed = GuestJson.parseBool(item["axFailed"]) ?? false

      let state = classifySyntheticFocusState(
        appName: appName,
        bundleId: bundleId,
        windowTitle: windowTitle,
        role: role,
        subrole: subrole,
        label: label,
        identifier: item["identifier"] as? String,
        axFailed: axFailed
      )

      let ctx: InteractionContext
      if state == .allowed {
        ctx = InteractionContext(
          appName: sanitizeInlineText(appName, limit: 80),
          bundleId: bundleId,
          windowTitle: sanitizeInlineText(windowTitle, limit: 100),
          targetRole: role?.trimmingCharacters(in: .whitespacesAndNewlines),
          targetLabel: sanitizeInlineText(label, limit: 80),
          sensitivity: .allowed
        )
      } else {
        ctx = InteractionContext.redacted(state)
      }

      switch kind {
      case "key":
        lastRedacted = ctx.isRedacted
        let keyCode = Int64(GuestJson.parseNonNegativeInt(item["keyCode"], maxValue: 255) ?? 0)
        let hasCmd = GuestJson.parseBool(item["hasCmd"]) ?? false
        let hasCtrl = GuestJson.parseBool(item["hasCtrl"]) ?? false
        let hasOpt = GuestJson.parseBool(item["hasOpt"]) ?? false
        let hasShift = GuestJson.parseBool(item["hasShift"]) ?? false
        // Explicitly ignore any synthetic "text" field — production never reads typed plaintext!
        switch classifyKeyDown(
          keyCode: keyCode,
          hasCmd: hasCmd,
          hasCtrl: hasCtrl,
          hasOpt: hasOpt,
          hasShift: hasShift
        ) {
        case .ignore:
          break
        case .printableKey:
          machine.handlePrintableKey(timestampMs: ts, ctx: ctx)
        case .hotkey(let hk):
          machine.handleHotkey(hk, timestampMs: ts, ctx: ctx)
        }

      case "mouse_down":
        let x = GuestJson.parseFiniteDouble(item["x"]) ?? 0
        let y = GuestJson.parseFiniteDouble(item["y"]) ?? 0
        let clickState = GuestJson.parseNonNegativeInt(item["clickState"], maxValue: 10) ?? 1
        let button = (item["button"] as? String) ?? "left"
        if button == "right" {
          lastRedacted = ctx.isRedacted
          machine.handleRightMouseDown(x: x, y: y, timestampMs: ts, ctx: ctx)
        } else {
          // For leftMouseDown, if caller explicitly passed focused/target role or axFailed, check it;
          // otherwise preserve prior focus redaction state for flushing any pending typing burst.
          let hasExplicitDownFocus = (role != nil) || axFailed || ScreenAndAx.isSensitiveApp(name: appName, bundleId: bundleId, windowTitle: windowTitle)
          let downRedacted = hasExplicitDownFocus ? ctx.isRedacted : lastRedacted
          machine.handleLeftMouseDown(x: x, y: y, clickState: clickState, timestampMs: ts, currentlyRedacted: downRedacted)
        }

      case "mouse_up":
        lastRedacted = ctx.isRedacted
        let x = GuestJson.parseFiniteDouble(item["x"]) ?? 0
        let y = GuestJson.parseFiniteDouble(item["y"]) ?? 0
        let clickState = GuestJson.parseNonNegativeInt(item["clickState"], maxValue: 10) ?? 1
        machine.handleLeftMouseUp(x: x, y: y, clickState: clickState, timestampMs: ts, ctx: ctx)

      case "scroll":
        lastRedacted = ctx.isRedacted
        let x = GuestJson.parseFiniteDouble(item["x"]) ?? 0
        let y = GuestJson.parseFiniteDouble(item["y"]) ?? 0
        let deltaY = GuestJson.parseFiniteDouble(item["deltaY"]) ?? -3
        machine.handleScroll(x: x, y: y, deltaY: deltaY, timestampMs: ts, ctx: ctx)

      case "app_switch":
        let switchSens = ScreenAndAx.isSensitiveApp(name: appName, bundleId: bundleId, windowTitle: nil)
        machine.handleAppSwitch(appName: appName, bundleId: bundleId, timestampMs: ts, prevRedacted: lastRedacted)
        // App switch transitions focus into `.unknown` until next confirmed non-sensitive AX element
        lastRedacted = switchSens || true

      default:
        break
      }
    }

    let drained = machine.drain(sinceMs: nil, limit: maxBufferedEvents, clear: true, currentlyRedacted: lastRedacted)
    return .success([
      "ok": true,
      "events": drained.events,
      "droppedCount": drained.droppedCount,
    ])
  }

  // MARK: - Live Recorder Runtime State

  private struct FrontAppSnapshot {
    var pid: pid_t = 0
    var appName: String?
    var bundleId: String?
    var isSensitiveApp: Bool = false
    var transitioning: Bool = true
  }

  private struct FocusCache {
    var checkedAtMs: Int64
    var pid: pid_t
    var ctx: InteractionContext
  }

  private enum RawTapEvent {
    case leftMouseDown(x: Double, y: Double, clickState: Int, timestampMs: Int64)
    case leftMouseUp(x: Double, y: Double, clickState: Int, timestampMs: Int64)
    case rightMouseDown(x: Double, y: Double, timestampMs: Int64)
    case scroll(x: Double, y: Double, deltaY: Double, timestampMs: Int64)
    case printableKey(timestampMs: Int64)
    case hotkey(String, timestampMs: Int64)
  }

  /// Strict lock order DAG: `enrichQueue` -> `controlLock` / `frontAppLock` (NEVER reverse).
  private let controlLock = NSLock()
  private let frontAppLock = NSLock()
  private let enrichQueue = DispatchQueue(label: "dev.batonpass.guest.trajectory.enrich", qos: .utility)

  /// Default OFF (P0-5): zero passive capture until host explicitly sends `guest.set_trajectory_recording({ enabled: true })`.
  private var recordingEnabled: Bool = false
  private var stopped: Bool = false
  private var tapActive: Bool = false
  private var tapStarting: Bool = false
  private var tapPort: CFMachPort?
  private var tapRunLoop: CFRunLoop?
  private var workspaceObserver: NSObjectProtocol?
  private var pendingEnrichCount: Int = 0
  private var droppedBackpressureCount: Int = 0

  private var frontApp = FrontAppSnapshot()
  private let stateMachine = StateMachine(maxEvents: TrajectoryRecorder.maxBufferedEvents)
  private var focusCache: FocusCache?
  private var lastKnownFocusRedacted: Bool = true
  private var lastLeftDownPoint: (x: Double, y: Double)?
  private var lastLeftDownRedacted: Bool = true
  private var typingFlushTimer: DispatchWorkItem?
  private var scrollFlushTimer: DispatchWorkItem?

  private init() {}

  // MARK: - Lifecycle

  /// Starts passive capture ONLY when `recordingEnabled == true` AND Accessibility is granted.
  func startIfPermitted() {
    controlLock.lock()
    let shouldStart = recordingEnabled && !stopped && !tapActive && !tapStarting
    if shouldStart {
      tapStarting = true
    }
    let recOn = recordingEnabled && !stopped
    controlLock.unlock()

    guard recOn else { return }
    installWorkspaceObserverOnce()
    refreshFrontAppSnapshotAsync()

    guard shouldStart else { return }
    guard AXIsProcessTrusted() else {
      controlLock.lock()
      tapStarting = false
      controlLock.unlock()
      return
    }

    let tapThread = Thread { [weak self] in
      self?.runEventTapLoop()
    }
    tapThread.name = "dev.batonpass.guest.trajectory.tap"
    tapThread.start()
  }

  func stop() {
    var rl: CFRunLoop?
    var port: CFMachPort?
    var obs: NSObjectProtocol?

    controlLock.lock()
    stopped = true
    recordingEnabled = false
    tapActive = false
    tapStarting = false
    rl = tapRunLoop
    tapRunLoop = nil
    port = tapPort
    tapPort = nil
    obs = workspaceObserver
    workspaceObserver = nil
    controlLock.unlock()

    if let p = port {
      CGEvent.tapEnable(tap: p, enable: false)
    }
    if let r = rl {
      CFRunLoopStop(r)
    }
    if let o = obs {
      DispatchQueue.main.async {
        NSWorkspace.shared.notificationCenter.removeObserver(o)
      }
    }
    enrichQueue.async { [weak self] in
      self?.cancelFlushTimersOnEnrichQueue()
      self?.stateMachine.discardPending()
    }
  }

  // MARK: - Guest RPC Handlers

  func handleDrainTrajectory(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    var sinceMs: Int64?
    if let rawSince = params["sinceMs"], !(rawSince is NSNull) {
      guard let parsed = GuestJson.parseNonNegativeInt(rawSince, maxValue: Self.maxTimestampMs) else {
        return .failure(.invalidArguments("guest.drain_trajectory params.sinceMs must be a non-negative integer"))
      }
      sinceMs = Int64(parsed)
    }

    var limit = Self.maxBufferedEvents
    if let rawLimit = params["limit"], !(rawLimit is NSNull) {
      guard let parsed = GuestJson.parseNonNegativeInt(rawLimit, maxValue: Self.maxBufferedEvents), parsed >= 1 else {
        return .failure(.invalidArguments("guest.drain_trajectory params.limit must be an integer in 1..\(Self.maxBufferedEvents)"))
      }
      limit = parsed
    }

    var clear = true
    if let rawClear = params["clear"], !(rawClear is NSNull) {
      guard let parsed = GuestJson.parseBool(rawClear) else {
        return .failure(.invalidArguments("guest.drain_trajectory params.clear must be a boolean"))
      }
      clear = parsed
    }

    let accTrusted = AXIsProcessTrusted()
    controlLock.lock()
    let shouldLazyStart = recordingEnabled && !stopped && !tapActive
    controlLock.unlock()
    if accTrusted && shouldLazyStart {
      startIfPermitted()
    }

    let drained = enrichQueue.sync { () -> (events: [[String: Any]], droppedCount: Int) in
      self.cancelFlushTimersOnEnrichQueue()
      let redactedNow = self.probeCurrentFocusContext(forceRefresh: true).isRedacted
      return self.stateMachine.drain(
        sinceMs: sinceMs,
        limit: limit,
        clear: clear,
        currentlyRedacted: redactedNow
      )
    }

    controlLock.lock()
    let isRec = recordingEnabled
    let isTap = tapActive
    let backpressureDrops = droppedBackpressureCount
    if clear {
      droppedBackpressureCount = 0
    }
    controlLock.unlock()

    return .success([
      "recordingEnabled": isRec,
      "tapActive": isTap,
      "accessibility": accTrusted,
      "events": drained.events,
      "droppedCount": drained.droppedCount + backpressureDrops,
    ])
  }

  func handleSetTrajectoryRecording(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let enabled = GuestJson.parseBool(params["enabled"]) else {
      return .failure(.invalidArguments("guest.set_trajectory_recording requires boolean params.enabled"))
    }
    var clearBuffer = false
    if let rawClear = params["clearBuffer"], !(rawClear is NSNull) {
      guard let parsed = GuestJson.parseBool(rawClear) else {
        return .failure(.invalidArguments("guest.set_trajectory_recording params.clearBuffer must be boolean"))
      }
      clearBuffer = parsed
    }

    controlLock.lock()
    recordingEnabled = enabled
    if clearBuffer {
      droppedBackpressureCount = 0
    }
    var teardownPort: CFMachPort?
    var teardownRunLoop: CFRunLoop?
    if !enabled {
      teardownPort = tapPort
      teardownRunLoop = tapRunLoop
      tapPort = nil
      tapRunLoop = nil
      tapActive = false
      tapStarting = false
    }
    controlLock.unlock()

    if let p = teardownPort {
      CGEvent.tapEnable(tap: p, enable: false)
    }
    if let r = teardownRunLoop {
      CFRunLoopStop(r)
    }

    enrichQueue.sync {
      self.cancelFlushTimersOnEnrichQueue()
      self.focusCache = nil
      if !enabled {
        // Immediately discard any unflushed typing/scroll burst and reset focus to fail-closed
        self.lastKnownFocusRedacted = true
        self.stateMachine.discardPending()
      }
      if clearBuffer {
        self.stateMachine.clearBuffer()
      }
    }

    let accTrusted = AXIsProcessTrusted()
    if enabled && accTrusted {
      startIfPermitted()
    }

    controlLock.lock()
    let isRec = recordingEnabled
    let isTap = tapActive
    controlLock.unlock()

    return .success([
      "ok": true,
      "recordingEnabled": isRec,
      "bufferCleared": clearBuffer,
      "tapActive": isTap,
      "accessibility": accTrusted,
    ])
  }

  // MARK: - Dedicated Background CFRunLoop CGEventTap (.listenOnly)

  private func runEventTapLoop() {
    let mask: CGEventMask =
      (1 << CGEventType.leftMouseDown.rawValue)
      | (1 << CGEventType.leftMouseUp.rawValue)
      | (1 << CGEventType.rightMouseDown.rawValue)
      | (1 << CGEventType.scrollWheel.rawValue)
      | (1 << CGEventType.keyDown.rawValue)

    let callback: CGEventTapCallBack = { _, type, event, userInfo in
      guard let info = userInfo else {
        return Unmanaged.passUnretained(event)
      }
      let recorder = Unmanaged<TrajectoryRecorder>.fromOpaque(info).takeUnretainedValue()
      recorder.handleTapCallback(type: type, event: event)
      return Unmanaged.passUnretained(event)
    }

    guard let port = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .tailAppendEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: callback,
      userInfo: Unmanaged.passUnretained(self).toOpaque()
    ) else {
      controlLock.lock()
      tapActive = false
      tapStarting = false
      controlLock.unlock()
      guestLog("TrajectoryRecorder: CGEvent.tapCreate returned nil (Accessibility permission pending)")
      return
    }

    guard let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0) else {
      CFMachPortInvalidate(port)
      controlLock.lock()
      tapActive = false
      tapStarting = false
      controlLock.unlock()
      return
    }

    let rl = CFRunLoopGetCurrent()
    CFRunLoopAddSource(rl, runLoopSource, .commonModes)

    controlLock.lock()
    if stopped || !recordingEnabled {
      tapActive = false
      tapStarting = false
      controlLock.unlock()
      CFRunLoopRemoveSource(rl, runLoopSource, .commonModes)
      CFMachPortInvalidate(port)
      return
    }
    tapPort = port
    tapRunLoop = rl
    tapActive = true
    tapStarting = false
    let enabled = recordingEnabled
    controlLock.unlock()

    CGEvent.tapEnable(tap: port, enable: enabled)
    guestLog("TrajectoryRecorder: passive listenOnly CGEventTap active (recordingEnabled=\(enabled))")

    CFRunLoopRun()

    CGEvent.tapEnable(tap: port, enable: false)
    CFRunLoopRemoveSource(rl, runLoopSource, .commonModes)
    CFMachPortInvalidate(port)

    controlLock.lock()
    if tapPort === port {
      tapPort = nil
      tapRunLoop = nil
      tapActive = false
      tapStarting = false
    }
    controlLock.unlock()
  }

  private func decrementPendingEnrich() {
    controlLock.lock()
    pendingEnrichCount = max(0, pendingEnrichCount - 1)
    controlLock.unlock()
  }

  /// Runs synchronously on the dedicated `CGEventTap` thread.
  /// STRICTLY NON-BLOCKING: zero `AXUIElement` IPC, zero `DispatchQueue.main.sync`, zero typed text access,
  /// and bounded backpressure (`pendingEnrichCount < maxPendingEnrich`).
  private func handleTapCallback(type: CGEventType, event: CGEvent) {
    if type == .tapDisabledByTimeout {
      controlLock.lock()
      let shouldReenable = recordingEnabled && !stopped
      let port = tapPort
      controlLock.unlock()
      if shouldReenable, let p = port {
        CGEvent.tapEnable(tap: p, enable: true)
      }
      return
    }
    if type == .tapDisabledByUserInput {
      // Do NOT force-reenable when disabled by user/system input; report degraded tap status honestly.
      controlLock.lock()
      tapActive = false
      controlLock.unlock()
      return
    }

    controlLock.lock()
    let active = recordingEnabled && !stopped
    controlLock.unlock()
    guard active else { return }

    let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
    let rawEvent: RawTapEvent

    switch type {
    case .leftMouseDown:
      let loc = event.location
      let clicks = Int(event.getIntegerValueField(.mouseEventClickState))
      rawEvent = .leftMouseDown(x: Double(loc.x), y: Double(loc.y), clickState: clicks, timestampMs: nowMs)

    case .leftMouseUp:
      let loc = event.location
      let clicks = Int(event.getIntegerValueField(.mouseEventClickState))
      rawEvent = .leftMouseUp(x: Double(loc.x), y: Double(loc.y), clickState: clicks, timestampMs: nowMs)

    case .rightMouseDown:
      let loc = event.location
      rawEvent = .rightMouseDown(x: Double(loc.x), y: Double(loc.y), timestampMs: nowMs)

    case .scrollWheel:
      let loc = event.location
      let deltaY = event.getDoubleValueField(.scrollWheelEventPointDeltaAxis1)
      rawEvent = .scroll(x: Double(loc.x), y: Double(loc.y), deltaY: deltaY, timestampMs: nowMs)

    case .keyDown:
      let flags = event.flags
      let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
      switch Self.classifyKeyDown(
        keyCode: keyCode,
        hasCmd: flags.contains(.maskCommand),
        hasCtrl: flags.contains(.maskControl),
        hasOpt: flags.contains(.maskAlternate),
        hasShift: flags.contains(.maskShift)
      ) {
      case .ignore:
        return
      case .printableKey:
        // Zero keycode / character payload escapes the tap callback
        rawEvent = .printableKey(timestampMs: nowMs)
      case .hotkey(let hk):
        rawEvent = .hotkey(hk, timestampMs: nowMs)
      }

    default:
      return
    }

    // Bounded enrichQueue backpressure: drop overflow immediately instead of growing memory unboundedly
    controlLock.lock()
    let canEnqueue = recordingEnabled && !stopped && (pendingEnrichCount < Self.maxPendingEnrich)
    if canEnqueue {
      pendingEnrichCount += 1
    } else if recordingEnabled && !stopped {
      droppedBackpressureCount += 1
    }
    controlLock.unlock()

    guard canEnqueue else { return }

    enrichQueue.async { [weak self] in
      defer { self?.decrementPendingEnrich() }
      self?.processRawTapEventOnEnrichQueue(rawEvent)
    }
  }

  // MARK: - Serial Enrichment & Bounded AX Inspection (Zero kAXValueAttribute)

  private func processRawTapEventOnEnrichQueue(_ raw: RawTapEvent) {
    controlLock.lock()
    let active = recordingEnabled && !stopped
    controlLock.unlock()
    guard active else { return }

    switch raw {
    case .leftMouseDown(let x, let y, let clickState, let ts):
      let redactedNow = probeCurrentFocusContext(forceRefresh: true).isRedacted
      let downPointRedacted = redactedNow || probePointContext(x: x, y: y).isRedacted
      lastLeftDownPoint = (x, y)
      lastLeftDownRedacted = downPointRedacted
      focusCache = nil
      cancelTypingTimerOnEnrichQueue()
      cancelScrollTimerOnEnrichQueue()
      stateMachine.handleLeftMouseDown(x: x, y: y, clickState: clickState, timestampMs: ts, currentlyRedacted: redactedNow)

    case .leftMouseUp(let x, let y, let clickState, let ts):
      let downPt = lastLeftDownPoint
      let downRedacted = lastLeftDownRedacted
      lastLeftDownPoint = nil
      lastLeftDownRedacted = true
      focusCache = nil
      cancelTypingTimerOnEnrichQueue()
      cancelScrollTimerOnEnrichQueue()
      let isDrag = downPt.map { hypot(x - $0.x, y - $0.y) >= Self.dragThresholdPt } ?? false
      let upCtx = probePointContext(x: x, y: y)
      let ctx: InteractionContext
      if downRedacted || upCtx.isRedacted {
        let state: FocusSensitivityState = (upCtx.sensitivity == .sensitive) ? .sensitive : .unknown
        ctx = InteractionContext.redacted(state)
      } else if isDrag, let dp = downPt {
        let downCtx = probePointContext(x: dp.x, y: dp.y)
        ctx = downCtx.isRedacted ? InteractionContext.redacted(downCtx.sensitivity) : downCtx
      } else {
        ctx = upCtx
      }
      stateMachine.handleLeftMouseUp(x: x, y: y, clickState: clickState, timestampMs: ts, ctx: ctx)

    case .rightMouseDown(let x, let y, let ts):
      focusCache = nil
      cancelTypingTimerOnEnrichQueue()
      cancelScrollTimerOnEnrichQueue()
      let ctx = probePointContext(x: x, y: y)
      stateMachine.handleRightMouseDown(x: x, y: y, timestampMs: ts, ctx: ctx)

    case .scroll(let x, let y, let deltaY, let ts):
      cancelTypingTimerOnEnrichQueue()
      let ctx = probeCurrentFocusContext(forceRefresh: stateMachine.hasPendingTyping)
      stateMachine.handleScroll(x: x, y: y, deltaY: deltaY, timestampMs: ts, ctx: ctx)
      if !ctx.isRedacted {
        scheduleScrollFlushOnEnrichQueue()
      } else {
        cancelScrollTimerOnEnrichQueue()
      }

    case .printableKey(let ts):
      let ctx = probeCurrentFocusContext(forceRefresh: false)
      stateMachine.handlePrintableKey(timestampMs: ts, ctx: ctx)
      if !ctx.isRedacted {
        scheduleTypingFlushOnEnrichQueue()
      } else {
        cancelTypingTimerOnEnrichQueue()
      }

    case .hotkey(let hk, let ts):
      let ctx = probeCurrentFocusContext(forceRefresh: true)
      focusCache = nil
      cancelTypingTimerOnEnrichQueue()
      cancelScrollTimerOnEnrichQueue()
      stateMachine.handleHotkey(hk, timestampMs: ts, ctx: ctx)
    }
  }

  private func scheduleTypingFlushOnEnrichQueue() {
    cancelTypingTimerOnEnrichQueue()
    let work = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      self.typingFlushTimer = nil
      let redactedNow = self.probeCurrentFocusContext(forceRefresh: true).isRedacted
      self.stateMachine.flushTyping(currentlyRedacted: redactedNow)
    }
    typingFlushTimer = work
    enrichQueue.asyncAfter(deadline: .now() + .milliseconds(Int(Self.typingIdleFlushMs)), execute: work)
  }

  private func scheduleScrollFlushOnEnrichQueue() {
    cancelScrollTimerOnEnrichQueue()
    let work = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      self.scrollFlushTimer = nil
      self.stateMachine.flushScroll()
    }
    scrollFlushTimer = work
    enrichQueue.asyncAfter(deadline: .now() + .milliseconds(Int(Self.scrollAggregateWindowMs)), execute: work)
  }

  private func cancelTypingTimerOnEnrichQueue() {
    typingFlushTimer?.cancel()
    typingFlushTimer = nil
  }

  private func cancelScrollTimerOnEnrichQueue() {
    scrollFlushTimer?.cancel()
    scrollFlushTimer = nil
  }

  private func cancelFlushTimersOnEnrichQueue() {
    cancelTypingTimerOnEnrichQueue()
    cancelScrollTimerOnEnrichQueue()
  }

  // MARK: - NSWorkspace Frontmost App Tracking

  private func installWorkspaceObserverOnce() {
    controlLock.lock()
    let alreadyInstalled = (workspaceObserver != nil) || stopped
    controlLock.unlock()
    if alreadyInstalled { return }

    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.controlLock.lock()
      if self.workspaceObserver != nil || self.stopped {
        self.controlLock.unlock()
        return
      }
      let token = NSWorkspace.shared.notificationCenter.addObserver(
        forName: NSWorkspace.didActivateApplicationNotification,
        object: nil,
        queue: nil
      ) { [weak self] note in
        guard let self = self else { return }
        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        let pid = app?.processIdentifier ?? 0
        let name = app?.localizedName
        let bundleId = app?.bundleIdentifier
        let isSens = ScreenAndAx.isSensitiveApp(name: name, bundleId: bundleId, windowTitle: nil)

        self.frontAppLock.lock()
        self.frontApp = FrontAppSnapshot(
          pid: pid,
          appName: name,
          bundleId: bundleId,
          isSensitiveApp: isSens,
          transitioning: pid <= 0 || name == nil
        )
        self.frontAppLock.unlock()

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        self.enrichQueue.async { [weak self] in
          guard let self = self else { return }
          self.controlLock.lock()
          let active = self.recordingEnabled && !self.stopped
          self.controlLock.unlock()
          guard active else { return }
          let prevRedacted = self.lastKnownFocusRedacted
          self.lastKnownFocusRedacted = true
          self.focusCache = nil
          self.cancelFlushTimersOnEnrichQueue()
          self.stateMachine.handleAppSwitch(appName: name, bundleId: bundleId, timestampMs: nowMs, prevRedacted: prevRedacted)
        }
      }
      self.workspaceObserver = token
      self.controlLock.unlock()
    }
  }

  private func refreshFrontAppSnapshotAsync() {
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      let app = NSWorkspace.shared.frontmostApplication
      let pid = app?.processIdentifier ?? 0
      let name = app?.localizedName
      let bundleId = app?.bundleIdentifier
      let isSens = ScreenAndAx.isSensitiveApp(name: name, bundleId: bundleId, windowTitle: nil)
      self.frontAppLock.lock()
      self.frontApp = FrontAppSnapshot(
        pid: pid,
        appName: name,
        bundleId: bundleId,
        isSensitiveApp: isSens,
        transitioning: pid <= 0 || name == nil
      )
      self.frontAppLock.unlock()
    }
  }

  private func snapshotFrontApp() -> FrontAppSnapshot {
    frontAppLock.lock()
    defer { frontAppLock.unlock() }
    return frontApp
  }

  // MARK: - Bounded 50ms AX Probes (Zero `kAXValueAttribute`, Zero `as!`, Fail-Closed `.unknown`)

  private static func checkedAxElement(_ ref: CFTypeRef) -> AXUIElement? {
    guard CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
    let elem = unsafeBitCast(ref, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(elem, axMessagingTimeoutSec)
    return elem
  }

  private static func axString(_ el: AXUIElement, _ attr: CFString) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &ref) == .success, let val = ref else {
      return nil
    }
    if let s = val as? String { return s }
    return nil
  }

  private static func axElement(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &ref) == .success, let val = ref else {
      return nil
    }
    return checkedAxElement(val)
  }

  private static func axLinkedStaticLabel(_ el: AXUIElement) -> String? {
    guard let titleEl = axElement(el, kAXTitleUIElementAttribute as CFString) else { return nil }
    guard axString(titleEl, kAXRoleAttribute as CFString) == "AXStaticText" else { return nil }
    let parts = [
      axString(titleEl, kAXTitleAttribute as CFString),
      axString(titleEl, kAXDescriptionAttribute as CFString),
    ].compactMap { $0 }.filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }

  private struct LightAxMeta {
    let role: String
    let label: String?
    let isSensitive: Bool
  }

  private static func readLightAxMeta(_ el: AXUIElement) -> LightAxMeta {
    let role = axString(el, kAXRoleAttribute as CFString) ?? "AXUnknown"
    let subrole = axString(el, kAXSubroleAttribute as CFString)
    let title = axString(el, kAXTitleAttribute as CFString)
    let desc = axString(el, kAXDescriptionAttribute as CFString)
    let placeholder = axString(el, kAXPlaceholderValueAttribute as CFString)
    let help = axString(el, kAXHelpAttribute as CFString)
    let identifier = axString(el, kAXIdentifierAttribute as CFString)
    let linkedLabel = axLinkedStaticLabel(el)

    let labelCandidate = [title, desc, linkedLabel, placeholder].compactMap { $0 }.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    let sensitive = ScreenAndAx.isSensitiveAxElement(
      role: role,
      subrole: subrole,
      title: title,
      label: [desc, placeholder].compactMap { $0 }.joined(separator: " "),
      helpText: help,
      linkedLabel: linkedLabel,
      identifier: identifier
    )
    return LightAxMeta(
      role: role,
      label: sensitive ? nil : sanitizeInlineText(labelCandidate, limit: 80),
      isSensitive: sensitive
    )
  }

  private static func resolveWindowTitle(for el: AXUIElement) -> String? {
    if let win = axElement(el, kAXWindowAttribute as CFString),
       let title = axString(win, kAXTitleAttribute as CFString)
    {
      return sanitizeInlineText(title, limit: 100)
    }
    return nil
  }

  /// Resolves live focus into `.allowed | .sensitive | .unknown`.
  /// FAIL-CLOSED: any missing permission, missing PID, transitioning app, AX timeout/error,
  /// missing focused element, or `AXUnknown` role returns `.unknown` (NEVER falls back to `.allowed`).
  private func probeCurrentFocusContext(forceRefresh: Bool) -> InteractionContext {
    let front = snapshotFrontApp()
    if front.isSensitiveApp {
      lastKnownFocusRedacted = true
      return InteractionContext.redacted(.sensitive)
    }
    guard !front.transitioning,
          front.pid > 0,
          let safeAppName = Self.sanitizeInlineText(front.appName, limit: 80)
    else {
      lastKnownFocusRedacted = true
      return InteractionContext.redacted(.unknown)
    }

    let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
    // Fail-closed cache: ONLY short-cache redacted states (150ms); NEVER cache `.allowed`
    // so mid-PID focus shifts into password fields never inherit a stale `.allowed` verdict.
    if !forceRefresh,
       let cached = focusCache,
       cached.pid == front.pid,
       cached.ctx.isRedacted,
       (nowMs - cached.checkedAtMs) < 150
    {
      lastKnownFocusRedacted = true
      return cached.ctx
    }

    guard AXIsProcessTrusted() else {
      let unk = InteractionContext.redacted(.unknown)
      lastKnownFocusRedacted = true
      focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: unk)
      return unk
    }

    let appElem = AXUIElementCreateApplication(front.pid)
    AXUIElementSetMessagingTimeout(appElem, Self.axMessagingTimeoutSec)

    var windowTitle: String?
    if let focusedWin = Self.axElement(appElem, kAXFocusedWindowAttribute as CFString) {
      windowTitle = Self.sanitizeInlineText(Self.axString(focusedWin, kAXTitleAttribute as CFString), limit: 100)
    }
    if ScreenAndAx.isSensitiveApp(name: front.appName, bundleId: front.bundleId, windowTitle: windowTitle) {
      let sens = InteractionContext.redacted(.sensitive)
      lastKnownFocusRedacted = true
      focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: sens)
      return sens
    }

    // Fail-closed: require a positively resolved focused AX element with a known non-sensitive role
    guard let focused = Self.axElement(appElem, kAXFocusedUIElementAttribute as CFString) else {
      let unk = InteractionContext.redacted(.unknown)
      lastKnownFocusRedacted = true
      focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: unk)
      return unk
    }

    let meta = Self.readLightAxMeta(focused)
    if meta.isSensitive {
      let sens = InteractionContext.redacted(.sensitive)
      lastKnownFocusRedacted = true
      focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: sens)
      return sens
    }
    var cursor = focused
    for _ in 0..<2 {
      guard let parent = Self.axElement(cursor, kAXParentAttribute as CFString) else { break }
      if Self.readLightAxMeta(parent).isSensitive {
        let sens = InteractionContext.redacted(.sensitive)
        lastKnownFocusRedacted = true
        focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: sens)
        return sens
      }
      cursor = parent
    }

    if meta.role.isEmpty || meta.role == "AXUnknown" {
      let unk = InteractionContext.redacted(.unknown)
      lastKnownFocusRedacted = true
      focusCache = FocusCache(checkedAtMs: nowMs, pid: front.pid, ctx: unk)
      return unk
    }

    let ctx = InteractionContext(
      appName: safeAppName,
      bundleId: front.bundleId,
      windowTitle: windowTitle,
      targetRole: meta.role,
      targetLabel: meta.label,
      sensitivity: .allowed
    )
    lastKnownFocusRedacted = false
    focusCache = nil
    return ctx
  }

  private static let interactiveRoles: Set<String> = [
    "AXButton", "AXMenuItem", "AXMenuBarItem", "AXLink",
    "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTab",
    "AXMenuButton", "AXToolbarButton", "AXSecureTextField",
    "AXTextField", "AXTextArea", "AXComboBox", "AXCell",
  ]

  /// Resolves pointer hit into `.allowed | .sensitive | .unknown` (fail-closed on AX failure or unknown role).
  private func probePointContext(x: Double, y: Double) -> InteractionContext {
    let front = snapshotFrontApp()
    if front.isSensitiveApp {
      return InteractionContext.redacted(.sensitive)
    }

    guard AXIsProcessTrusted(), x.isFinite, y.isFinite else {
      return InteractionContext.redacted(.unknown)
    }

    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, Self.axMessagingTimeoutSec)
    var hitRef: AXUIElement?
    guard AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &hitRef) == .success,
          let rawHit = hitRef
    else {
      return InteractionContext.redacted(.unknown)
    }
    AXUIElementSetMessagingTimeout(rawHit, Self.axMessagingTimeoutSec)

    var chosenEl = rawHit
    var chosenMeta = Self.readLightAxMeta(rawHit)
    var isSensitive = chosenMeta.isSensitive

    // Climb at most 3 parent levels (50ms timeout per element, zero kAXValueAttribute)
    var cursor = rawHit
    for _ in 0..<Self.maxAxParentClimb {
      guard let parent = Self.axElement(cursor, kAXParentAttribute as CFString) else { break }
      let pMeta = Self.readLightAxMeta(parent)
      if pMeta.isSensitive {
        isSensitive = true
        break
      }
      if !Self.interactiveRoles.contains(chosenMeta.role) && Self.interactiveRoles.contains(pMeta.role) {
        chosenEl = parent
        chosenMeta = pMeta
      } else if chosenMeta.label == nil && pMeta.label != nil && Self.interactiveRoles.contains(pMeta.role) {
        chosenEl = parent
        chosenMeta = pMeta
      }
      cursor = parent
    }

    var ownerPid: pid_t = 0
    _ = AXUIElementGetPid(chosenEl, &ownerPid)
    let runningApp = ownerPid > 0 ? NSRunningApplication(processIdentifier: ownerPid) : nil
    let ownerName = runningApp?.localizedName ?? front.appName
    let ownerBundle = runningApp?.bundleIdentifier ?? front.bundleId
    let winTitle = Self.resolveWindowTitle(for: chosenEl)

    if isSensitive || ScreenAndAx.isSensitiveApp(name: ownerName, bundleId: ownerBundle, windowTitle: winTitle) {
      return InteractionContext.redacted(.sensitive)
    }
    guard let safeOwnerName = Self.sanitizeInlineText(ownerName, limit: 80),
          !chosenMeta.role.isEmpty,
          chosenMeta.role != "AXUnknown"
    else {
      return InteractionContext.redacted(.unknown)
    }

    return InteractionContext(
      appName: safeOwnerName,
      bundleId: ownerBundle,
      windowTitle: winTitle,
      targetRole: chosenMeta.role,
      targetLabel: chosenMeta.label,
      sensitivity: .allowed
    )
  }

  private static func sanitizeInlineText(_ raw: String?, limit: Int) -> String? {
    guard let raw = raw else { return nil }
    var out = ""
    out.reserveCapacity(min(limit, raw.count))
    var prevSpace = false
    for scalar in raw.unicodeScalars {
      if scalar == "\n" || scalar == "\r" || scalar == "\t" || scalar == " " {
        if !prevSpace && !out.isEmpty {
          out.append(" ")
          prevSpace = true
        }
      } else if scalar.value >= 0x20 && scalar.value != 0x7F {
        out.unicodeScalars.append(scalar)
        prevSpace = false
      }
    }
    let trimmed = out.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed.count <= limit { return trimmed }
    return String(trimmed.prefix(limit)) + "…"
  }
}
