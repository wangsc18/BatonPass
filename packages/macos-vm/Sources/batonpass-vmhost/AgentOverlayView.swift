import AppKit
import Foundation
import QuartzCore

enum AgentActivityStatus: String {
  case done
  case active
  case hold
  case error
}

struct AgentActivityEntry {
  let status: AgentActivityStatus
  let text: String
}

struct NormalizedOverlayRect {
  let nx: Double
  let ny: Double
  let nw: Double
  let nh: Double

  var center: CGPoint {
    CGPoint(
      x: min(1.0, max(0.0, nx + nw * 0.5)),
      y: min(1.0, max(0.0, ny + nh * 0.5))
    )
  }

  func toDict() -> [String: Any] {
    return [
      "nx": nx,
      "ny": ny,
      "nw": nw,
      "nh": nh,
    ]
  }

  static func parse(_ raw: Any?) -> NormalizedOverlayRect? {
    guard let rectDict = raw as? [String: Any],
          let rNx = ControlServer.parseJsonFiniteDouble(rectDict["nx"]),
          let rNy = ControlServer.parseJsonFiniteDouble(rectDict["ny"]),
          let rNw = ControlServer.parseJsonFiniteDouble(rectDict["nw"]),
          let rNh = ControlServer.parseJsonFiniteDouble(rectDict["nh"]),
          rNx >= 0.0, rNx <= 1.0,
          rNy >= 0.0, rNy <= 1.0,
          rNw > 0.0, rNw <= 1.0,
          rNh > 0.0, rNh <= 1.0,
          rNx + rNw <= 1.0001,
          rNy + rNh <= 1.0001
    else {
      return nil
    }
    return NormalizedOverlayRect(
      nx: rNx,
      ny: rNy,
      nw: min(1.0 - rNx, rNw),
      nh: min(1.0 - rNy, rNh)
    )
  }
}

enum SpatialToolMode: String {
  case none
  case steer
  case allowFence
  case denyFence
}

enum SpatialFenceKind: String {
  case allow
  case deny
}

enum SpatialDirectiveStatus: String {
  case pending
  case acknowledged
}

struct SpatialFenceEntry {
  let id: String
  let kind: SpatialFenceKind
  let rect: NormalizedOverlayRect
  let label: String?
}

struct SpatialDirectiveEntry {
  let id: String
  let rect: NormalizedOverlayRect
  let instruction: String
  let status: SpatialDirectiveStatus
}

struct SpatialFlashBlocked {
  let nx: Double
  let ny: Double
  let reason: String?
}

enum SpatialParseResult {
  case valid(SpatialOverlayState)
  case invalid(String)
}

struct SpatialOverlayState {
  static let maxFences = 8
  static let maxDirectives = 6
  static let maxIdChars = 80
  static let maxFenceLabelChars = 60
  static let maxInstructionChars = 200
  static let maxFlashReasonChars = 120

  static let empty = SpatialOverlayState(fences: [], directives: [], flashBlocked: nil)

  let fences: [SpatialFenceEntry]
  let directives: [SpatialDirectiveEntry]
  let flashBlocked: SpatialFlashBlocked?

  static func sanitizeSingleLine(_ raw: String) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    for scalar in raw.unicodeScalars {
      if scalar.value == 0 || (scalar.value < 0x20) || scalar.value == 0x7F {
        if scalar == "\n" || scalar == "\r" || scalar == "\t" {
          out.append(" ")
        }
      } else {
        out.unicodeScalars.append(scalar)
      }
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func parse(from params: [String: Any]) -> SpatialParseResult {
    var parsedFences: [SpatialFenceEntry] = []
    if let rawFences = params["fences"], !(rawFences is NSNull) {
      guard let list = rawFences as? [[String: Any]] else {
        return .invalid("vm.set_spatial_state params.fences must be an array of objects")
      }
      guard list.count <= maxFences else {
        return .invalid("vm.set_spatial_state params.fences exceeds \(maxFences) item limit")
      }
      parsedFences.reserveCapacity(list.count)
      for item in list {
        guard let rawId = item["id"] as? String else {
          return .invalid("vm.set_spatial_state fence requires string id")
        }
        let id = sanitizeSingleLine(rawId)
        guard !id.isEmpty, id.count <= maxIdChars, id.utf8.count <= maxIdChars * 4 else {
          return .invalid("vm.set_spatial_state fence id must be 1..\(maxIdChars) chars")
        }
        guard let kindStr = item["kind"] as? String,
              let kind = SpatialFenceKind(rawValue: kindStr)
        else {
          return .invalid("vm.set_spatial_state fence kind must be 'allow' | 'deny'")
        }
        guard let rect = NormalizedOverlayRect.parse(item["rect"]) else {
          return .invalid("vm.set_spatial_state fence rect requires finite {nx, ny, nw, nh} in [0,1] with nw, nh > 0 and nx+nw <= 1, ny+nh <= 1")
        }
        var label: String?
        if let rawLabel = item["label"], !(rawLabel is NSNull) {
          guard let lblStr = rawLabel as? String else {
            return .invalid("vm.set_spatial_state fence label must be string")
          }
          let cleaned = sanitizeSingleLine(lblStr)
          guard cleaned.count <= maxFenceLabelChars, cleaned.utf8.count <= maxFenceLabelChars * 4 else {
            return .invalid("vm.set_spatial_state fence label exceeds \(maxFenceLabelChars) char limit")
          }
          if !cleaned.isEmpty {
            label = cleaned
          }
        }
        parsedFences.append(SpatialFenceEntry(id: id, kind: kind, rect: rect, label: label))
      }
    }

    var parsedDirectives: [SpatialDirectiveEntry] = []
    if let rawDirectives = params["directives"], !(rawDirectives is NSNull) {
      guard let list = rawDirectives as? [[String: Any]] else {
        return .invalid("vm.set_spatial_state params.directives must be an array of objects")
      }
      guard list.count <= maxDirectives else {
        return .invalid("vm.set_spatial_state params.directives exceeds \(maxDirectives) item limit")
      }
      parsedDirectives.reserveCapacity(list.count)
      for item in list {
        guard let rawId = item["id"] as? String else {
          return .invalid("vm.set_spatial_state directive requires string id")
        }
        let id = sanitizeSingleLine(rawId)
        guard !id.isEmpty, id.count <= maxIdChars, id.utf8.count <= maxIdChars * 4 else {
          return .invalid("vm.set_spatial_state directive id must be 1..\(maxIdChars) chars")
        }
        guard let rect = NormalizedOverlayRect.parse(item["rect"]) else {
          return .invalid("vm.set_spatial_state directive rect requires finite {nx, ny, nw, nh} in [0,1] with nw, nh > 0")
        }
        guard let rawInst = item["instruction"] as? String else {
          return .invalid("vm.set_spatial_state directive requires string instruction")
        }
        let inst = sanitizeSingleLine(rawInst)
        guard !inst.isEmpty, inst.count <= maxInstructionChars, inst.utf8.count <= maxInstructionChars * 4 else {
          return .invalid("vm.set_spatial_state directive instruction must be 1..\(maxInstructionChars) chars")
        }
        var status: SpatialDirectiveStatus = .pending
        if let rawStatus = item["status"], !(rawStatus is NSNull) {
          guard let statusStr = rawStatus as? String,
                let parsedStatus = SpatialDirectiveStatus(rawValue: statusStr)
          else {
            return .invalid("vm.set_spatial_state directive status must be 'pending' | 'acknowledged'")
          }
          status = parsedStatus
        }
        parsedDirectives.append(SpatialDirectiveEntry(
          id: id,
          rect: rect,
          instruction: inst,
          status: status
        ))
      }
    }

    var flashBlocked: SpatialFlashBlocked?
    if let rawFlash = params["flashBlocked"], !(rawFlash is NSNull) {
      guard let flashDict = rawFlash as? [String: Any],
            let fx = ControlServer.parseJsonFiniteDouble(flashDict["nx"]),
            let fy = ControlServer.parseJsonFiniteDouble(flashDict["ny"]),
            fx >= 0.0, fx <= 1.0,
            fy >= 0.0, fy <= 1.0
      else {
        return .invalid("vm.set_spatial_state params.flashBlocked requires finite nx, ny in [0.0, 1.0]")
      }
      var reason: String?
      if let rawReason = flashDict["reason"], !(rawReason is NSNull) {
        guard let reasonStr = rawReason as? String else {
          return .invalid("vm.set_spatial_state flashBlocked.reason must be string")
        }
        let cleaned = sanitizeSingleLine(reasonStr)
        guard cleaned.count <= maxFlashReasonChars, cleaned.utf8.count <= maxFlashReasonChars * 4 else {
          return .invalid("vm.set_spatial_state flashBlocked.reason exceeds \(maxFlashReasonChars) char limit")
        }
        if !cleaned.isEmpty {
          reason = cleaned
        }
      }
      flashBlocked = SpatialFlashBlocked(nx: fx, ny: fy, reason: reason)
    }

    return .valid(SpatialOverlayState(
      fences: parsedFences,
      directives: parsedDirectives,
      flashBlocked: flashBlocked
    ))
  }
}

enum MembraneHudParseResult {
  case valid(MembraneHudUpdate)
  case invalid(String)
}

/// Host-side Permeable File Membrane HUD update (`vm.set_membrane_hud` UDS RPC & CLI `check-membrane`).
struct MembraneHudUpdate {
  static let maxBadgeChars = 120
  static let maxFlashDropChars = 120

  let active: Bool?
  let badge: String?
  let flashDrop: String?

  static func parse(from params: [String: Any]) -> MembraneHudParseResult {
    var active: Bool?
    if let rawActive = params["active"], !(rawActive is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawActive) else {
        return .invalid("vm.set_membrane_hud params.active must be boolean")
      }
      active = parsed
    }

    var badge: String?
    if let rawBadge = params["badge"], !(rawBadge is NSNull) {
      guard let rawStr = rawBadge as? String else {
        return .invalid("vm.set_membrane_hud params.badge must be string")
      }
      let cleaned = SpatialOverlayState.sanitizeSingleLine(rawStr)
      guard cleaned.count <= maxBadgeChars, cleaned.utf8.count <= maxBadgeChars * 4 else {
        return .invalid("vm.set_membrane_hud params.badge exceeds \(maxBadgeChars) character limit")
      }
      if !cleaned.isEmpty {
        badge = cleaned
      }
    }

    var flashDrop: String?
    if let rawFlash = params["flashDrop"], !(rawFlash is NSNull) {
      guard let rawStr = rawFlash as? String else {
        return .invalid("vm.set_membrane_hud params.flashDrop must be string")
      }
      let cleaned = SpatialOverlayState.sanitizeSingleLine(rawStr)
      guard cleaned.count <= maxFlashDropChars, cleaned.utf8.count <= maxFlashDropChars * 4 else {
        return .invalid("vm.set_membrane_hud params.flashDrop exceeds \(maxFlashDropChars) character limit")
      }
      if !cleaned.isEmpty {
        flashDrop = cleaned
      }
    }

    return .valid(MembraneHudUpdate(active: active, badge: badge, flashDrop: flashDrop))
  }
}

enum OverlayParseResult {
  case valid(AgentOverlayUpdate)
  case invalid(String)
}

struct AgentOverlayUpdate {
  static let maxBadgeChars = 120
  static let maxActivityItems = 5
  static let maxActivityTextChars = 120
  static let allowedKinds: Set<String> = [
    "click",
    "double_click",
    "move",
    "drag",
    "scroll",
    "type",
    "hotkey",
    "open_app",
    "exec",
    "observe",
    "hold",
    "clear",
  ]

  static let allowedActionPhases: Set<String> = [
    "preview",
    "dispatched",
    "observed",
    "interrupted",
  ]

  static let clearUpdate = AgentOverlayUpdate(
    visible: false,
    clear: true,
    nx: nil,
    ny: nil,
    fromNx: nil,
    fromNy: nil,
    pulse: false,
    doublePulse: false,
    preview: false,
    hoverBrake: nil,
    spotlight: false,
    targetRect: nil,
    kind: "clear",
    actionPhase: nil,
    badge: nil,
    activity: []
  )

  let visible: Bool
  let clear: Bool
  let nx: Double?
  let ny: Double?
  let fromNx: Double?
  let fromNy: Double?
  let pulse: Bool
  let doublePulse: Bool
  let preview: Bool
  let hoverBrake: Bool?
  let spotlight: Bool
  let targetRect: NormalizedOverlayRect?
  let kind: String?
  let actionPhase: String?
  let badge: String?
  let activity: [AgentActivityEntry]?

  /// Returns normalized focus center `(nx, ny)` for 1:1 Focus Loupe panning (preferring `targetRect` center).
  var focusNormPoint: CGPoint? {
    if let rect = targetRect {
      return rect.center
    }
    if let nx = nx, let ny = ny {
      return CGPoint(x: nx, y: ny)
    }
    return nil
  }

  private static func sanitizeSingleLine(_ raw: String) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    for scalar in raw.unicodeScalars {
      if scalar.value == 0 || (scalar.value < 0x20) || scalar.value == 0x7F {
        if scalar == "\n" || scalar == "\r" || scalar == "\t" {
          out.append(" ")
        }
      } else {
        out.unicodeScalars.append(scalar)
      }
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func parse(from params: [String: Any]) -> OverlayParseResult {
    var clear = false
    if let rawClear = params["clear"], !(rawClear is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawClear) else {
        return .invalid("vm.agent_overlay params.clear must be boolean")
      }
      clear = parsed
    }

    var visible = !clear
    if let rawVisible = params["visible"], !(rawVisible is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawVisible) else {
        return .invalid("vm.agent_overlay params.visible must be boolean")
      }
      visible = parsed
    }

    var kind: String?
    if let rawKind = params["kind"], !(rawKind is NSNull) {
      guard let kindStr = rawKind as? String, allowedKinds.contains(kindStr) else {
        return .invalid("vm.agent_overlay params.kind is not in allowed whitelist")
      }
      kind = kindStr
      if kindStr == "clear" {
        clear = true
        visible = false
      }
    }

    var actionPhase: String?
    if let rawPhase = params["actionPhase"], !(rawPhase is NSNull) {
      guard let phaseStr = rawPhase as? String, allowedActionPhases.contains(phaseStr) else {
        return .invalid("vm.agent_overlay params.actionPhase must be 'preview' | 'dispatched' | 'observed' | 'interrupted'")
      }
      actionPhase = phaseStr
    }

    var nx: Double?
    var ny: Double?
    let hasNx = params["nx"] != nil && !(params["nx"] is NSNull)
    let hasNy = params["ny"] != nil && !(params["ny"] is NSNull)
    if hasNx || hasNy {
      guard hasNx && hasNy,
            let parsedNx = ControlServer.parseJsonFiniteDouble(params["nx"]),
            let parsedNy = ControlServer.parseJsonFiniteDouble(params["ny"]),
            parsedNx >= 0.0, parsedNx <= 1.0,
            parsedNy >= 0.0, parsedNy <= 1.0
      else {
        return .invalid("vm.agent_overlay requires finite normalized nx, ny in [0.0, 1.0]")
      }
      nx = parsedNx
      ny = parsedNy
    }

    var fromNx: Double?
    var fromNy: Double?
    let hasFromNx = params["fromNx"] != nil && !(params["fromNx"] is NSNull)
    let hasFromNy = params["fromNy"] != nil && !(params["fromNy"] is NSNull)
    if hasFromNx || hasFromNy {
      guard hasFromNx && hasFromNy,
            let parsedFromNx = ControlServer.parseJsonFiniteDouble(params["fromNx"]),
            let parsedFromNy = ControlServer.parseJsonFiniteDouble(params["fromNy"]),
            parsedFromNx >= 0.0, parsedFromNx <= 1.0,
            parsedFromNy >= 0.0, parsedFromNy <= 1.0
      else {
        return .invalid("vm.agent_overlay requires finite normalized fromNx, fromNy in [0.0, 1.0]")
      }
      fromNx = parsedFromNx
      fromNy = parsedFromNy
    }

    var pulse = false
    if let rawPulse = params["pulse"], !(rawPulse is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawPulse) else {
        return .invalid("vm.agent_overlay params.pulse must be boolean")
      }
      pulse = parsed
    }

    var doublePulse = false
    if let rawDoublePulse = params["doublePulse"], !(rawDoublePulse is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawDoublePulse) else {
        return .invalid("vm.agent_overlay params.doublePulse must be boolean")
      }
      doublePulse = parsed
    }

    var preview = false
    if let rawPreview = params["preview"], !(rawPreview is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawPreview) else {
        return .invalid("vm.agent_overlay params.preview must be boolean")
      }
      preview = parsed
    }

    var hoverBrake: Bool?
    if let rawBrake = params["hoverBrake"], !(rawBrake is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawBrake) else {
        return .invalid("vm.agent_overlay params.hoverBrake must be boolean")
      }
      hoverBrake = parsed
    }

    var spotlight = false
    if let rawSpot = params["spotlight"], !(rawSpot is NSNull) {
      guard let parsed = ControlServer.parseJsonBool(rawSpot) else {
        return .invalid("vm.agent_overlay params.spotlight must be boolean")
      }
      spotlight = parsed
    }

    var targetRect: NormalizedOverlayRect?
    if let rawRect = params["targetRect"], !(rawRect is NSNull) {
      guard let parsedRect = NormalizedOverlayRect.parse(rawRect) else {
        return .invalid("vm.agent_overlay params.targetRect requires finite normalized {nx, ny, nw, nh} in [0.0, 1.0] with nw, nh > 0")
      }
      targetRect = parsedRect
    }

    var badge: String?
    if let rawBadge = params["badge"], !(rawBadge is NSNull) {
      guard let rawStr = rawBadge as? String else {
        return .invalid("vm.agent_overlay params.badge must be string")
      }
      let cleaned = sanitizeSingleLine(rawStr)
      guard cleaned.count <= maxBadgeChars, cleaned.utf8.count <= maxBadgeChars * 4 else {
        return .invalid("vm.agent_overlay params.badge exceeds \(maxBadgeChars) character limit")
      }
      if !cleaned.isEmpty {
        badge = cleaned
      }
    }

    var activity: [AgentActivityEntry]?
    if let rawActivity = params["activity"], !(rawActivity is NSNull) {
      guard let rawList = rawActivity as? [[String: Any]] else {
        return .invalid("vm.agent_overlay params.activity must be an array of objects")
      }
      guard rawList.count <= maxActivityItems else {
        return .invalid("vm.agent_overlay params.activity exceeds \(maxActivityItems) item limit")
      }
      var parsedList: [AgentActivityEntry] = []
      parsedList.reserveCapacity(rawList.count)
      for item in rawList {
        guard let statusStr = item["status"] as? String,
              let status = AgentActivityStatus(rawValue: statusStr),
              let rawText = item["text"] as? String
        else {
          return .invalid("vm.agent_overlay activity entry requires valid status (done|active|hold|error) and text")
        }
        let text = sanitizeSingleLine(rawText)
        guard !text.isEmpty, text.count <= maxActivityTextChars, text.utf8.count <= maxActivityTextChars * 4 else {
          return .invalid("vm.agent_overlay activity text must be 1..\(maxActivityTextChars) chars")
        }
        parsedList.append(AgentActivityEntry(status: status, text: text))
      }
      activity = parsedList
    }

    return .valid(AgentOverlayUpdate(
      visible: visible,
      clear: clear,
      nx: nx,
      ny: ny,
      fromNx: fromNx,
      fromNy: fromNy,
      pulse: pulse,
      doublePulse: doublePulse,
      preview: preview,
      hoverBrake: hoverBrake,
      spotlight: spotlight,
      targetRect: targetRect,
      kind: kind,
      actionPhase: actionPhase,
      badge: badge,
      activity: activity
    ))
  }
}

/// Host-side 100% click-through transparent visualization layer pinned 1:1 to `VZVirtualMachineView`.
/// Renders a 60fps cyan Figma-style Agent cursor, fading trail dots, click expansion ripples,
/// dashed drag trajectory, 250ms dashed ghost target preview box, even-odd Stage A spotlight
/// cutout with signal-orange pulsing frame, and an auto-clamped action badge.
/// Never enters the guest macOS framebuffer (zero ScreenCaptureKit pollution).
final class AgentOverlayView: NSView {
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  // Visual palette
  private static let cyanColor = NSColor(calibratedRed: 0.220, green: 0.741, blue: 0.973, alpha: 1.0) // #38bdf8
  private static let dispatchBlueColor = NSColor(calibratedRed: 0.231, green: 0.510, blue: 0.965, alpha: 1.0) // #3b82f6
  private static let observedEmeraldColor = NSColor(calibratedRed: 0.204, green: 0.827, blue: 0.600, alpha: 1.0) // #34d399
  private static let interruptedAmberColor = NSColor(calibratedRed: 0.984, green: 0.749, blue: 0.141, alpha: 1.0) // #fbbf24
  private static let signalOrangeColor = NSColor(calibratedRed: 0.976, green: 0.451, blue: 0.086, alpha: 1.0) // #f97316

  private static let cursorSlideDuration: CFTimeInterval = 0.16
  private static let previewPulseDuration: CFTimeInterval = 0.25
  private static let inactivityFadeSeconds: TimeInterval = 6.0
  private static let interruptedFadeSeconds: TimeInterval = 1.2
  private static let dragFadeSeconds: TimeInterval = 1.6
  private static let maxActiveRipples = 8

  private let spotlightDimLayer = CAShapeLayer()
  private let spotlightFrameLayer = CAShapeLayer()
  private let previewBoxLayer = CAShapeLayer()
  private let dragPathLayer = CAShapeLayer()
  private let dragOriginLayer = CAShapeLayer()
  private var trailLayers: [CAShapeLayer] = []
  private var activeRippleLayers: [CAShapeLayer] = []
  private let cursorLayer = CAShapeLayer()

  private let badgeContainer = NSView()
  private let badgeDashedBorderLayer = CAShapeLayer()
  private let badgeLabel = NSTextField(labelWithString: "")

  private let spotlightPromptContainer = NSView()
  private let spotlightPromptLabel = NSTextField(labelWithString: "")

  private var compactMini: Bool = false
  private var overlayGeneration: UInt64 = 0
  private var cursorNormPoint: CGPoint?
  private var dragFromNormPoint: CGPoint?
  private var previewNormRect: NormalizedOverlayRect?
  private var previewActive: Bool = false
  private var spotlightActive: Bool = false
  private var spotlightNormRect: NormalizedOverlayRect?
  private var currentBadgeText: String?
  private var currentActionPhase: String?

  /// Visible clip rect in this view's flipped coordinate space (non-nil in 1:1 Focus Loupe mode)
  /// so floating badges & spotlight prompts clamp inside the visible 380×128 strip.
  var visibleViewportRect: NSRect? {
    didSet {
      if oldValue != visibleViewportRect {
        relayoutElements(animated: false)
      }
    }
  }

  /// Callback invoked when 6-second inactivity fade fires so `ViewportHudOverlayView` can fade non-held activity pills.
  var onInactivityFade: (() -> Void)?

  private var inactivityFadeWorkItem: DispatchWorkItem?
  private var dragFadeWorkItem: DispatchWorkItem?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.masksToBounds = true

    setupVectorLayers()
    setupBadgeView()
    setupSpotlightPromptView()
    clearImmediate()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  private func setupVectorLayers() {
    guard let root = layer else { return }

    // 1. Even-odd spotlight backdrop dimmer (illuminates native macOS target button while dimming rest)
    spotlightDimLayer.fillRule = .evenOdd
    spotlightDimLayer.fillColor = NSColor(calibratedRed: 0.016, green: 0.035, blue: 0.078, alpha: 0.56).cgColor
    spotlightDimLayer.opacity = 0
    spotlightDimLayer.zPosition = 5
    root.addSublayer(spotlightDimLayer)

    // 2. Spotlight signal-orange pulsing cutout border (#f97316)
    spotlightFrameLayer.fillColor = NSColor.clear.cgColor
    spotlightFrameLayer.strokeColor = Self.signalOrangeColor.cgColor
    spotlightFrameLayer.lineWidth = 2.6
    spotlightFrameLayer.shadowColor = Self.signalOrangeColor.cgColor
    spotlightFrameLayer.shadowOpacity = 0.90
    spotlightFrameLayer.shadowRadius = 10.0
    spotlightFrameLayer.shadowOffset = .zero
    spotlightFrameLayer.opacity = 0
    spotlightFrameLayer.zPosition = 12
    root.addSublayer(spotlightFrameLayer)

    // 3. 250ms dashed cyan ghost target preview box
    previewBoxLayer.fillColor = Self.cyanColor.withAlphaComponent(0.14).cgColor
    previewBoxLayer.strokeColor = Self.cyanColor.withAlphaComponent(0.92).cgColor
    previewBoxLayer.lineWidth = 1.8
    previewBoxLayer.lineDashPattern = [4, 3]
    previewBoxLayer.shadowColor = Self.cyanColor.cgColor
    previewBoxLayer.shadowOpacity = 0.72
    previewBoxLayer.shadowRadius = 5.0
    previewBoxLayer.shadowOffset = .zero
    previewBoxLayer.opacity = 0
    previewBoxLayer.zPosition = 10
    root.addSublayer(previewBoxLayer)

    // 4. Drag dashed trajectory line
    dragPathLayer.fillColor = NSColor.clear.cgColor
    dragPathLayer.strokeColor = Self.cyanColor.withAlphaComponent(0.85).cgColor
    dragPathLayer.lineWidth = 2.0
    dragPathLayer.lineCap = .round
    dragPathLayer.lineDashPattern = [5, 4]
    dragPathLayer.shadowColor = Self.cyanColor.cgColor
    dragPathLayer.shadowOpacity = 0.65
    dragPathLayer.shadowRadius = 4
    dragPathLayer.shadowOffset = .zero
    dragPathLayer.opacity = 0
    dragPathLayer.zPosition = 8
    root.addSublayer(dragPathLayer)

    // 5. Drag origin anchor ring
    let originPath = CGMutablePath()
    originPath.addEllipse(in: CGRect(x: -4, y: -4, width: 8, height: 8))
    dragOriginLayer.path = originPath
    dragOriginLayer.fillColor = Self.cyanColor.withAlphaComponent(0.28).cgColor
    dragOriginLayer.strokeColor = Self.cyanColor.cgColor
    dragOriginLayer.lineWidth = 1.5
    dragOriginLayer.opacity = 0
    dragOriginLayer.zPosition = 9
    root.addSublayer(dragOriginLayer)

    // 6. Three fading cyan trail dots
    let trailDiameters: [CGFloat] = [6.5, 5.0, 3.6]
    for d in trailDiameters {
      let dot = CAShapeLayer()
      let p = CGMutablePath()
      p.addEllipse(in: CGRect(x: -d / 2, y: -d / 2, width: d, height: d))
      dot.path = p
      dot.fillColor = Self.cyanColor.cgColor
      dot.shadowColor = Self.cyanColor.cgColor
      dot.shadowOpacity = 0.75
      dot.shadowRadius = 3
      dot.shadowOffset = .zero
      dot.opacity = 0
      dot.zPosition = 14
      root.addSublayer(dot)
      trailLayers.append(dot)
    }

    // 7. Figma-style cyan Agent vector arrow cursor (tip anchored exactly at (0, 0))
    let arrow = CGMutablePath()
    arrow.move(to: CGPoint(x: 0.0, y: 0.0))
    arrow.addLine(to: CGPoint(x: 0.0, y: 19.5))
    arrow.addLine(to: CGPoint(x: 4.8, y: 15.2))
    arrow.addLine(to: CGPoint(x: 8.4, y: 22.0))
    arrow.addLine(to: CGPoint(x: 11.2, y: 20.6))
    arrow.addLine(to: CGPoint(x: 7.6, y: 13.9))
    arrow.addLine(to: CGPoint(x: 14.0, y: 13.9))
    arrow.closeSubpath()

    cursorLayer.path = arrow
    cursorLayer.fillColor = Self.cyanColor.cgColor
    cursorLayer.strokeColor = NSColor.white.withAlphaComponent(0.96).cgColor
    cursorLayer.lineWidth = 1.6
    cursorLayer.lineJoin = .round
    cursorLayer.lineCap = .round
    cursorLayer.shadowColor = Self.cyanColor.cgColor
    cursorLayer.shadowOpacity = 0.85
    cursorLayer.shadowRadius = 6.0
    cursorLayer.shadowOffset = .zero
    cursorLayer.opacity = 0
    cursorLayer.zPosition = 20
    root.addSublayer(cursorLayer)
  }

  private func setupBadgeView() {
    badgeContainer.wantsLayer = true
    badgeContainer.layer?.backgroundColor = NSColor(
      calibratedRed: 0.047,
      green: 0.094,
      blue: 0.176,
      alpha: 0.90
    ).cgColor
    badgeContainer.layer?.borderColor = Self.cyanColor.withAlphaComponent(0.55).cgColor
    badgeContainer.layer?.borderWidth = 1.0
    badgeContainer.layer?.cornerRadius = 9.0
    badgeContainer.layer?.shadowColor = NSColor.black.cgColor
    badgeContainer.layer?.shadowOpacity = 0.42
    badgeContainer.layer?.shadowRadius = 8.0
    badgeContainer.layer?.shadowOffset = .zero
    badgeContainer.isHidden = true

    badgeDashedBorderLayer.fillColor = NSColor.clear.cgColor
    badgeDashedBorderLayer.strokeColor = Self.cyanColor.withAlphaComponent(0.95).cgColor
    badgeDashedBorderLayer.lineWidth = 1.5
    badgeDashedBorderLayer.lineDashPattern = [4, 3]
    badgeDashedBorderLayer.opacity = 0
    badgeContainer.layer?.addSublayer(badgeDashedBorderLayer)

    badgeLabel.isEditable = false
    badgeLabel.isSelectable = false
    badgeLabel.isBezeled = false
    badgeLabel.drawsBackground = false
    badgeLabel.lineBreakMode = .byTruncatingTail
    badgeLabel.maximumNumberOfLines = 1
    badgeLabel.font = NSFont.systemFont(ofSize: 11.0, weight: .medium)
    badgeLabel.textColor = NSColor(calibratedRed: 0.88, green: 0.95, blue: 1.0, alpha: 0.98)

    badgeContainer.addSubview(badgeLabel)
    addSubview(badgeContainer)
  }

  private func setupSpotlightPromptView() {
    spotlightPromptContainer.wantsLayer = true
    spotlightPromptContainer.layer?.backgroundColor = NSColor(
      calibratedRed: 0.16,
      green: 0.07,
      blue: 0.02,
      alpha: 0.92
    ).cgColor
    spotlightPromptContainer.layer?.borderColor = Self.signalOrangeColor.withAlphaComponent(0.90).cgColor
    spotlightPromptContainer.layer?.borderWidth = 1.2
    spotlightPromptContainer.layer?.cornerRadius = 9.0
    spotlightPromptContainer.layer?.shadowColor = Self.signalOrangeColor.cgColor
    spotlightPromptContainer.layer?.shadowOpacity = 0.45
    spotlightPromptContainer.layer?.shadowRadius = 10.0
    spotlightPromptContainer.layer?.shadowOffset = .zero
    spotlightPromptContainer.isHidden = true

    spotlightPromptLabel.isEditable = false
    spotlightPromptLabel.isSelectable = false
    spotlightPromptLabel.isBezeled = false
    spotlightPromptLabel.drawsBackground = false
    spotlightPromptLabel.lineBreakMode = .byTruncatingTail
    spotlightPromptLabel.maximumNumberOfLines = 1
    spotlightPromptLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
    spotlightPromptLabel.textColor = NSColor(calibratedRed: 1.0, green: 0.93, blue: 0.84, alpha: 0.99)

    spotlightPromptContainer.addSubview(spotlightPromptLabel)
    addSubview(spotlightPromptContainer)
  }

  // MARK: - Public API (Main Thread Only)

  func setCompactMini(_ mini: Bool) {
    if compactMini == mini { return }
    compactMini = mini
    relayoutElements(animated: false)
  }

  func clearImmediate() {
    overlayGeneration &+= 1
    inactivityFadeWorkItem?.cancel()
    inactivityFadeWorkItem = nil
    dragFadeWorkItem?.cancel()
    dragFadeWorkItem = nil

    cursorNormPoint = nil
    dragFromNormPoint = nil
    previewNormRect = nil
    previewActive = false
    spotlightActive = false
    spotlightNormRect = nil
    currentBadgeText = nil
    currentActionPhase = nil

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    spotlightDimLayer.removeAllAnimations()
    spotlightDimLayer.opacity = 0
    spotlightDimLayer.path = nil

    spotlightFrameLayer.removeAllAnimations()
    spotlightFrameLayer.opacity = 0
    spotlightFrameLayer.path = nil

    previewBoxLayer.removeAllAnimations()
    previewBoxLayer.opacity = 0
    previewBoxLayer.path = nil

    cursorLayer.removeAllAnimations()
    cursorLayer.opacity = 0

    dragPathLayer.removeAllAnimations()
    dragPathLayer.opacity = 0
    dragPathLayer.path = nil

    dragOriginLayer.removeAllAnimations()
    dragOriginLayer.opacity = 0

    for dot in trailLayers {
      dot.removeAllAnimations()
      dot.opacity = 0
    }
    for ripple in activeRippleLayers {
      ripple.removeAllAnimations()
      ripple.removeFromSuperlayer()
    }
    activeRippleLayers.removeAll()
    CATransaction.commit()

    badgeContainer.alphaValue = 0
    badgeContainer.isHidden = true
    badgeLabel.stringValue = ""
    badgeDashedBorderLayer.opacity = 0
    badgeDashedBorderLayer.path = nil

    spotlightPromptContainer.alphaValue = 0
    spotlightPromptContainer.isHidden = true
    spotlightPromptLabel.stringValue = ""
  }

  func apply(_ update: AgentOverlayUpdate) {
    if update.clear || !update.visible {
      clearImmediate()
      return
    }

    overlayGeneration &+= 1
    inactivityFadeWorkItem?.cancel()

    if let badge = update.badge {
      currentBadgeText = badge
    }
    currentActionPhase = update.actionPhase

    // 1. Update Stage A Spotlight cutout + signal-orange pulse
    if update.spotlight {
      spotlightActive = true
      spotlightNormRect = update.targetRect
      renderSpotlight(animated: true)
    } else if spotlightActive {
      hideSpotlight()
    }

    // 2. Update 250ms dashed cyan ghost preview box
    if update.preview && !update.spotlight {
      previewActive = true
      previewNormRect = update.targetRect
    } else {
      hidePreviewBox()
    }

    // 3. Update cursor, trail, drag path, preview box, ripples & badge
    if let nx = update.nx, let ny = update.ny {
      let nextNorm = CGPoint(x: nx, y: ny)
      let prevPt: CGPoint?
      if cursorLayer.opacity > 0.05 {
        prevPt = cursorLayer.presentation()?.position ?? cursorLayer.position
      } else if let oldNorm = cursorNormPoint {
        prevPt = pixelPoint(for: oldNorm)
      } else {
        prevPt = nil
      }

      cursorNormPoint = nextNorm
      let targetPt = pixelPoint(for: nextNorm)
      moveCursor(to: targetPt, from: prevPt, bounce: update.pulse || update.doublePulse)

      if let from = prevPt {
        animateTrailDots(from: from, to: targetPt)
      }

      if previewActive {
        renderPreviewBox(anchorPoint: targetPt, animated: true)
      }

      if update.kind == "drag", let fx = update.fromNx, let fy = update.fromNy {
        dragFromNormPoint = CGPoint(x: fx, y: fy)
        showDragPath(from: pixelPoint(for: CGPoint(x: fx, y: fy)), to: targetPt)
      } else if update.kind != "drag" {
        hideDragPath()
      }

      if update.pulse || update.doublePulse {
        spawnRipple(at: targetPt, delay: 0.0)
        if update.doublePulse {
          spawnRipple(at: targetPt, delay: 0.11)
        }
      }

      if spotlightActive {
        // Spotlight prompt already communicates the Stage A hold cleanly; hide duplicate cyan badge
        badgeContainer.alphaValue = 0
        badgeContainer.isHidden = true
      } else {
        updateBadge(near: targetPt, animated: prevPt != nil)
      }
    } else if previewActive, let rect = previewNormRect {
      renderPreviewBox(anchorPoint: pixelPoint(for: rect.center), animated: true)
    } else if (update.badge != nil || update.actionPhase != nil), !spotlightActive {
      if let badge = update.badge {
        currentBadgeText = badge
      }
      if let norm = cursorNormPoint, cursorLayer.opacity > 0.05 {
        updateBadge(near: pixelPoint(for: norm), animated: true)
      }
    }

    // 4. Schedule inactivity auto-fade (fast 1.2s fade for "interrupted"; never auto-fade Stage A spotlight HOLD!)
    if !spotlightActive {
      let fadeDelay = (currentActionPhase == "interrupted")
        ? Self.interruptedFadeSeconds
        : Self.inactivityFadeSeconds
      let fadeWork = DispatchWorkItem { [weak self] in
        self?.fadeOutIdleVisuals()
      }
      inactivityFadeWorkItem = fadeWork
      DispatchQueue.main.asyncAfter(deadline: .now() + fadeDelay, execute: fadeWork)
    }
  }

  override func layout() {
    super.layout()
    relayoutElements(animated: false)
  }

  // MARK: - Internal Rendering & Animations

  private var effectiveClampBounds: NSRect {
    if let vis = visibleViewportRect, vis.width >= 40, vis.height >= 40 {
      return vis
    }
    return bounds
  }

  private func pixelPoint(for norm: CGPoint) -> CGPoint {
    let w = max(1.0, bounds.width)
    let h = max(1.0, bounds.height)
    let clampedX = min(1.0, max(0.0, norm.x))
    let clampedY = min(1.0, max(0.0, norm.y))
    return CGPoint(x: clampedX * w, y: clampedY * h)
  }

  private func pixelRect(for normRect: NormalizedOverlayRect) -> CGRect {
    let w = max(1.0, bounds.width)
    let h = max(1.0, bounds.height)
    return CGRect(
      x: normRect.nx * w,
      y: normRect.ny * h,
      width: max(16.0, normRect.nw * w),
      height: max(16.0, normRect.nh * h)
    )
  }

  private func relayoutElements(animated: Bool) {
    if spotlightActive {
      renderSpotlight(animated: false)
    }
    if previewActive {
      let anchor = cursorNormPoint.map { pixelPoint(for: $0) }
        ?? previewNormRect.map { pixelPoint(for: $0.center) }
      if let pt = anchor {
        renderPreviewBox(anchorPoint: pt, animated: false)
      }
    }
    if let norm = cursorNormPoint, cursorLayer.opacity > 0.01 {
      let pt = pixelPoint(for: norm)
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      cursorLayer.position = pt
      if let fromNorm = dragFromNormPoint, dragPathLayer.opacity > 0.01 {
        let fromPt = pixelPoint(for: fromNorm)
        let path = CGMutablePath()
        path.move(to: fromPt)
        path.addLine(to: pt)
        dragPathLayer.path = path
        dragOriginLayer.position = fromPt
      }
      CATransaction.commit()
      if !spotlightActive {
        updateBadge(near: pt, animated: animated)
      }
    }
  }

  private func renderPreviewBox(anchorPoint: CGPoint, animated: Bool) {
    let rect: CGRect
    if let normRect = previewNormRect {
      rect = pixelRect(for: normRect).insetBy(dx: -3.0, dy: -3.0)
    } else {
      let boxW: CGFloat = compactMini ? 36.0 : 48.0
      let boxH: CGFloat = compactMini ? 24.0 : 32.0
      rect = CGRect(
        x: anchorPoint.x - boxW * 0.5,
        y: anchorPoint.y - boxH * 0.5,
        width: boxW,
        height: boxH
      )
    }
    let clamped = rect.intersection(bounds)
    guard !clamped.isNull, clamped.width >= 4, clamped.height >= 4 else { return }

    let corner: CGFloat = min(8.0, min(clamped.width, clamped.height) * 0.25)
    let boxPath = CGPath(roundedRect: clamped, cornerWidth: corner, cornerHeight: corner, transform: nil)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewBoxLayer.path = boxPath
    previewBoxLayer.opacity = 1.0
    if animated {
      previewBoxLayer.removeAnimation(forKey: "agentPreviewPulse")
      let pulse = CABasicAnimation(keyPath: "opacity")
      pulse.fromValue = Float(0.35)
      pulse.toValue = Float(1.0)
      pulse.duration = Self.previewPulseDuration
      pulse.timingFunction = CAMediaTimingFunction(name: .easeOut)
      previewBoxLayer.add(pulse, forKey: "agentPreviewPulse")
    }
    CATransaction.commit()
  }

  private func hidePreviewBox() {
    previewActive = false
    previewNormRect = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    previewBoxLayer.removeAllAnimations()
    previewBoxLayer.opacity = 0.0
    previewBoxLayer.path = nil
    CATransaction.commit()
  }

  private func renderSpotlight(animated: Bool) {
    guard bounds.width >= 20, bounds.height >= 20 else { return }

    let rawCutout: CGRect
    if let normRect = spotlightNormRect {
      rawCutout = pixelRect(for: normRect).insetBy(dx: -6.0, dy: -6.0)
    } else if let normPt = cursorNormPoint {
      let pt = pixelPoint(for: normPt)
      rawCutout = CGRect(x: pt.x - 42.0, y: pt.y - 20.0, width: 84.0, height: 40.0)
    } else {
      rawCutout = CGRect(x: bounds.midX - 48.0, y: bounds.midY - 22.0, width: 96.0, height: 44.0)
    }

    let cutout = rawCutout.intersection(bounds.insetBy(dx: 2.0, dy: 2.0))
    guard !cutout.isNull, cutout.width >= 8.0, cutout.height >= 8.0 else { return }

    let corner: CGFloat = min(10.0, min(cutout.width, cutout.height) * 0.28)
    let holePath = CGPath(roundedRect: cutout, cornerWidth: corner, cornerHeight: corner, transform: nil)

    // Even-odd mask path: dims the entire view except the illuminated target cutout
    let dimPath = CGMutablePath()
    dimPath.addRect(bounds)
    dimPath.addPath(holePath)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    spotlightDimLayer.path = dimPath
    spotlightDimLayer.opacity = 1.0
    spotlightFrameLayer.path = holePath
    spotlightFrameLayer.opacity = 1.0

    if animated {
      let dimIn = CABasicAnimation(keyPath: "opacity")
      dimIn.fromValue = Float(0.0)
      dimIn.toValue = Float(1.0)
      dimIn.duration = 0.18
      spotlightDimLayer.add(dimIn, forKey: "agentSpotlightDimIn")

      spotlightFrameLayer.removeAnimation(forKey: "agentSpotlightPulse")
      let pulse = CABasicAnimation(keyPath: "opacity")
      pulse.fromValue = Float(1.0)
      pulse.toValue = Float(0.52)
      pulse.duration = 0.78
      pulse.autoreverses = true
      pulse.repeatCount = .infinity
      pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      spotlightFrameLayer.add(pulse, forKey: "agentSpotlightPulse")
    }
    CATransaction.commit()

    positionSpotlightPrompt(near: cutout)
  }

  private func positionSpotlightPrompt(near cutout: CGRect) {
    let clamp = effectiveClampBounds
    guard clamp.width >= 90, clamp.height >= 44 else {
      spotlightPromptContainer.isHidden = true
      return
    }

    let promptText: String
    if let badge = currentBadgeText, !badge.isEmpty {
      promptText = badge.hasPrefix("⛨") ? badge : "⛨ \(badge)"
    } else {
      promptText = "⛨ 高危原生控件 · 请在确认卡批准或点击接管"
    }

    let fontSize: CGFloat = compactMini ? 10.0 : 11.5
    spotlightPromptLabel.font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
    spotlightPromptLabel.stringValue = promptText

    let padX: CGFloat = compactMini ? 7.0 : 10.0
    let padY: CGFloat = compactMini ? 4.0 : 5.0
    let maxW = max(84.0, min(compactMini ? 240.0 : 320.0, clamp.width - 16.0))
    let measured = spotlightPromptLabel.sizeThatFits(NSSize(width: maxW - padX * 2, height: 24))
    let labelW = min(ceil(measured.width), maxW - padX * 2)
    let labelH = ceil(measured.height)
    let pillW = labelW + padX * 2
    let pillH = labelH + padY * 2

    spotlightPromptLabel.frame = NSRect(x: padX, y: padY, width: labelW, height: labelH)

    let margin: CGFloat = 8.0
    var px = cutout.midX - pillW * 0.5
    var py = cutout.minY - pillH - 10.0
    if py < clamp.minY + margin {
      py = cutout.maxY + 10.0
    }
    px = max(clamp.minX + margin, min(clamp.maxX - pillW - margin, px))
    py = max(clamp.minY + margin, min(clamp.maxY - pillH - margin, py))

    spotlightPromptContainer.frame = NSRect(x: round(px), y: round(py), width: pillW, height: pillH)
    spotlightPromptContainer.isHidden = false
    spotlightPromptContainer.alphaValue = 1.0
  }

  private func hideSpotlight() {
    spotlightActive = false
    spotlightNormRect = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    spotlightDimLayer.removeAllAnimations()
    spotlightDimLayer.opacity = 0.0
    spotlightDimLayer.path = nil
    spotlightFrameLayer.removeAllAnimations()
    spotlightFrameLayer.opacity = 0.0
    spotlightFrameLayer.path = nil
    CATransaction.commit()

    spotlightPromptContainer.alphaValue = 0
    spotlightPromptContainer.isHidden = true
    spotlightPromptLabel.stringValue = ""
  }

  private func moveCursor(to target: CGPoint, from previous: CGPoint?, bounce: Bool) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    if let start = previous, hypot(target.x - start.x, target.y - start.y) >= 1.5 {
      let slide = CABasicAnimation(keyPath: "position")
      slide.fromValue = NSValue(point: start)
      slide.toValue = NSValue(point: target)
      slide.duration = Self.cursorSlideDuration
      slide.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
      cursorLayer.add(slide, forKey: "agentCursorSlide")
    }

    if cursorLayer.opacity < 0.95 {
      let fadeIn = CABasicAnimation(keyPath: "opacity")
      fadeIn.fromValue = cursorLayer.presentation()?.opacity ?? cursorLayer.opacity
      fadeIn.toValue = Float(1.0)
      fadeIn.duration = 0.14
      cursorLayer.add(fadeIn, forKey: "agentCursorFade")
    }

    cursorLayer.position = target
    cursorLayer.opacity = 1.0

    if bounce {
      let tap = CAKeyframeAnimation(keyPath: "transform.scale")
      tap.values = [1.0, 0.86, 1.04, 1.0]
      tap.keyTimes = [0.0, 0.35, 0.72, 1.0]
      tap.duration = 0.18
      cursorLayer.add(tap, forKey: "agentCursorTap")
    }

    CATransaction.commit()
  }

  private func animateTrailDots(from start: CGPoint, to end: CGPoint) {
    let dist = hypot(end.x - start.x, end.y - start.y)
    guard dist >= 6.0 else { return }

    let fractions: [CGFloat] = [0.72, 0.48, 0.24]
    let startOpacities: [Float] = [0.58, 0.40, 0.24]
    let durations: [CFTimeInterval] = [0.30, 0.36, 0.42]

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for (idx, dot) in trailLayers.enumerated() where idx < fractions.count {
      let t = fractions[idx]
      let pt = CGPoint(
        x: start.x + (end.x - start.x) * t,
        y: start.y + (end.y - start.y) * t
      )
      dot.removeAllAnimations()
      dot.position = pt
      dot.opacity = 0.0

      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = startOpacities[idx]
      fade.toValue = Float(0.0)
      fade.duration = durations[idx]
      fade.timingFunction = CAMediaTimingFunction(name: .easeOut)

      let shrink = CABasicAnimation(keyPath: "transform.scale")
      shrink.fromValue = 1.0
      shrink.toValue = 0.45
      shrink.duration = durations[idx]
      shrink.timingFunction = CAMediaTimingFunction(name: .easeOut)

      let group = CAAnimationGroup()
      group.animations = [fade, shrink]
      group.duration = durations[idx]
      group.isRemovedOnCompletion = true
      dot.add(group, forKey: "agentTrailFade")
    }
    CATransaction.commit()
  }

  private func spawnRipple(at center: CGPoint, delay: CFTimeInterval) {
    guard let root = layer else { return }

    while activeRippleLayers.count >= Self.maxActiveRipples {
      let oldest = activeRippleLayers.removeFirst()
      oldest.removeAllAnimations()
      oldest.removeFromSuperlayer()
    }

    let ripple = CAShapeLayer()
    let baseRadius: CGFloat = 17.0
    let path = CGMutablePath()
    path.addEllipse(in: CGRect(x: -baseRadius, y: -baseRadius, width: baseRadius * 2, height: baseRadius * 2))
    ripple.path = path
    ripple.position = center
    ripple.fillColor = Self.cyanColor.withAlphaComponent(0.18).cgColor
    ripple.strokeColor = Self.cyanColor.cgColor
    ripple.lineWidth = 2.2
    ripple.opacity = 0.0
    ripple.zPosition = 15
    root.addSublayer(ripple)
    activeRippleLayers.append(ripple)

    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 0.20
    scale.toValue = 1.15
    scale.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.30, 1.0)

    let opacity = CABasicAnimation(keyPath: "opacity")
    opacity.fromValue = Float(0.90)
    opacity.toValue = Float(0.0)
    opacity.timingFunction = CAMediaTimingFunction(name: .easeOut)

    let group = CAAnimationGroup()
    group.animations = [scale, opacity]
    group.duration = 0.42
    group.beginTime = CACurrentMediaTime() + delay
    group.fillMode = .forwards
    group.isRemovedOnCompletion = false
    ripple.add(group, forKey: "agentClickRipple")

    let cleanupDelay = delay + 0.46
    DispatchQueue.main.asyncAfter(deadline: .now() + cleanupDelay) { [weak self, weak ripple] in
      guard let self = self, let ripple = ripple else { return }
      ripple.removeAllAnimations()
      ripple.removeFromSuperlayer()
      self.activeRippleLayers.removeAll(where: { $0 === ripple })
    }
  }

  private func showDragPath(from start: CGPoint, to end: CGPoint) {
    dragFadeWorkItem?.cancel()

    let path = CGMutablePath()
    path.move(to: start)
    path.addLine(to: end)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dragPathLayer.removeAllAnimations()
    dragOriginLayer.removeAllAnimations()
    dragPathLayer.path = path
    dragPathLayer.opacity = 1.0
    dragOriginLayer.position = start
    dragOriginLayer.opacity = 1.0
    CATransaction.commit()

    let fadeWork = DispatchWorkItem { [weak self] in
      self?.hideDragPath()
    }
    dragFadeWorkItem = fadeWork
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.dragFadeSeconds, execute: fadeWork)
  }

  private func hideDragPath() {
    dragFadeWorkItem?.cancel()
    dragFadeWorkItem = nil
    dragFromNormPoint = nil

    CATransaction.begin()
    CATransaction.setAnimationDuration(0.24)
    dragPathLayer.opacity = 0.0
    dragOriginLayer.opacity = 0.0
    CATransaction.commit()
  }

  private func updateBadge(near cursorPt: CGPoint, animated: Bool) {
    let clamp = effectiveClampBounds
    guard let text = currentBadgeText, !text.isEmpty, clamp.width >= 80, clamp.height >= 48 else {
      badgeContainer.isHidden = true
      badgeContainer.alphaValue = 0
      return
    }

    let fontSize: CGFloat = compactMini ? 10.0 : 11.0
    badgeLabel.font = NSFont.systemFont(ofSize: fontSize, weight: .medium)
    badgeLabel.stringValue = text

    let padX: CGFloat = compactMini ? 7.0 : 9.0
    let padY: CGFloat = compactMini ? 3.5 : 4.5
    let maxBadgeWidth = max(72.0, min(compactMini ? 190.0 : 250.0, clamp.width - 20.0))
    let measured = badgeLabel.sizeThatFits(NSSize(width: maxBadgeWidth - padX * 2, height: 24))
    let labelW = min(ceil(measured.width), maxBadgeWidth - padX * 2)
    let labelH = ceil(measured.height)
    let pillW = labelW + padX * 2
    let pillH = labelH + padY * 2

    badgeLabel.frame = NSRect(x: padX, y: padY, width: labelW, height: labelH)

    // Default bottom-right of cursor, auto-flip & clamp inside visible viewport bounds so never clipped
    let margin: CGFloat = 8.0
    var bx = cursorPt.x + 16.0
    var by = cursorPt.y + 18.0
    if bx + pillW > clamp.maxX - margin {
      bx = cursorPt.x - pillW - 10.0
    }
    if by + pillH > clamp.maxY - margin {
      by = cursorPt.y - pillH - 10.0
    }
    bx = max(clamp.minX + margin, min(clamp.maxX - pillW - margin, bx))
    by = max(clamp.minY + margin, min(clamp.maxY - pillH - margin, by))

    let targetFrame = NSRect(x: round(bx), y: round(by), width: pillW, height: pillH)
    applyBadgePhaseStyle(for: targetFrame.size)
    let wasHidden = badgeContainer.isHidden || badgeContainer.alphaValue < 0.05
    badgeContainer.isHidden = false

    if animated && !wasHidden {
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = Self.cursorSlideDuration
        ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
        badgeContainer.animator().frame = targetFrame
        badgeContainer.animator().alphaValue = 1.0
      }
    } else {
      badgeContainer.frame = targetFrame
      badgeContainer.alphaValue = 1.0
    }
  }

  private func applyBadgePhaseStyle(for size: NSSize) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    switch currentActionPhase {
    case "preview":
      // Distinct cyan dashed border signaling an interruptible preview stage
      badgeContainer.layer?.backgroundColor = NSColor(
        calibratedRed: 0.039, green: 0.114, blue: 0.196, alpha: 0.92
      ).cgColor
      badgeContainer.layer?.borderColor = NSColor.clear.cgColor
      badgeContainer.layer?.borderWidth = 0.0
      badgeLabel.textColor = NSColor(calibratedRed: 0.84, green: 0.97, blue: 1.0, alpha: 0.99)

      let insetRect = CGRect(origin: .zero, size: size).insetBy(dx: 0.75, dy: 0.75)
      if insetRect.width > 2, insetRect.height > 2 {
        badgeDashedBorderLayer.frame = CGRect(origin: .zero, size: size)
        badgeDashedBorderLayer.path = CGPath(
          roundedRect: insetRect,
          cornerWidth: 8.5,
          cornerHeight: 8.5,
          transform: nil
        )
        badgeDashedBorderLayer.strokeColor = Self.cyanColor.withAlphaComponent(0.95).cgColor
        badgeDashedBorderLayer.lineWidth = 1.5
        badgeDashedBorderLayer.lineDashPattern = [4, 3]
        badgeDashedBorderLayer.opacity = 1.0
      }

    case "dispatched":
      // Solid royal blue executing state
      badgeContainer.layer?.backgroundColor = NSColor(
        calibratedRed: 0.055, green: 0.118, blue: 0.255, alpha: 0.94
      ).cgColor
      badgeContainer.layer?.borderColor = Self.dispatchBlueColor.withAlphaComponent(0.92).cgColor
      badgeContainer.layer?.borderWidth = 1.4
      badgeLabel.textColor = NSColor(calibratedRed: 0.90, green: 0.95, blue: 1.0, alpha: 0.99)
      badgeDashedBorderLayer.opacity = 0.0

    case "observed":
      // Calm emerald/teal completion confirmed state
      badgeContainer.layer?.backgroundColor = NSColor(
        calibratedRed: 0.035, green: 0.145, blue: 0.125, alpha: 0.92
      ).cgColor
      badgeContainer.layer?.borderColor = Self.observedEmeraldColor.withAlphaComponent(0.78).cgColor
      badgeContainer.layer?.borderWidth = 1.2
      badgeLabel.textColor = NSColor(calibratedRed: 0.84, green: 0.98, blue: 0.92, alpha: 0.98)
      badgeDashedBorderLayer.opacity = 0.0

    case "interrupted":
      // Warm amber interruption indicator (paired with fast 1.2s auto-fade)
      badgeContainer.layer?.backgroundColor = NSColor(
        calibratedRed: 0.180, green: 0.114, blue: 0.024, alpha: 0.94
      ).cgColor
      badgeContainer.layer?.borderColor = Self.interruptedAmberColor.withAlphaComponent(0.92).cgColor
      badgeContainer.layer?.borderWidth = 1.4
      badgeLabel.textColor = NSColor(calibratedRed: 1.0, green: 0.94, blue: 0.78, alpha: 0.99)
      badgeDashedBorderLayer.opacity = 0.0

    default:
      // Backwards-compatible default appearance when actionPhase is nil
      badgeContainer.layer?.backgroundColor = NSColor(
        calibratedRed: 0.047, green: 0.094, blue: 0.176, alpha: 0.90
      ).cgColor
      badgeContainer.layer?.borderColor = Self.cyanColor.withAlphaComponent(0.55).cgColor
      badgeContainer.layer?.borderWidth = 1.0
      badgeLabel.textColor = NSColor(calibratedRed: 0.88, green: 0.95, blue: 1.0, alpha: 0.98)
      badgeDashedBorderLayer.opacity = 0.0
    }
    CATransaction.commit()
  }

  private func fadeOutIdleVisuals() {
    let expectedGen = overlayGeneration
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.35)
    cursorLayer.opacity = 0.0
    previewBoxLayer.opacity = 0.0
    dragPathLayer.opacity = 0.0
    dragOriginLayer.opacity = 0.0
    CATransaction.commit()

    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.35
      badgeContainer.animator().alphaValue = 0.0
    }, completionHandler: { [weak self] in
      guard let self = self, self.overlayGeneration == expectedGen else { return }
      if self.badgeContainer.alphaValue <= 0.02 {
        self.badgeContainer.isHidden = true
      }
    })

    onInactivityFade?()
  }
}

/// Visible-viewport-anchored click-through HUD overlay pinned 1:1 to `vmViewportContainer`.
/// Hosts the bottom-left Live Activity Pill and the indigo `#6366f1` Hover-Brake breathing frame,
/// guaranteeing they remain cleanly visible and unclipped even while `vmView` pans in 1:1 Focus Loupe mode.
final class ViewportHudOverlayView: NSView {
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  private static let cyanColor = NSColor(calibratedRed: 0.220, green: 0.741, blue: 0.973, alpha: 1.0) // #38bdf8
  private static let indigoColor = NSColor(calibratedRed: 0.388, green: 0.400, blue: 0.945, alpha: 1.0) // #6366f1
  private static let emeraldColor = NSColor(calibratedRed: 0.204, green: 0.827, blue: 0.600, alpha: 1.0) // #34d399
  private static let amberColor = NSColor(calibratedRed: 0.984, green: 0.749, blue: 0.141, alpha: 1.0) // #fbbf24
  private static let roseColor = NSColor(calibratedRed: 0.984, green: 0.443, blue: 0.522, alpha: 1.0) // #fb7185

  private let hoverBrakeFrameLayer = CAShapeLayer()
  private let hoverBrakePill = NSView()
  private let hoverBrakeLabel = NSTextField(labelWithString: "⏸ 悬停软刹车 · 移开继续 / 点击接管")

  private let dropSeamLayer = CAShapeLayer()
  private let dropConfirmPulseLayer = CAShapeLayer()
  private let dropSeamPill = NSView()
  private let dropSeamLabel = NSTextField(labelWithString: "")

  private let coEditPill = NSView()
  private let coEditLabel = NSTextField(labelWithString: "")

  private let dropToastPill = NSView()
  private let dropToastLabel = NSTextField(labelWithString: "")

  private let activityContainer = NSView()
  private let activityStack = NSStackView()

  private var compactMini: Bool = false
  private var hoverBrakeVisible: Bool = false
  private var dropSeamVisible: Bool = false
  private var dropSeamCount: Int = 0
  private var coEditActive: Bool = false
  private var coEditBadgeText: String = ""
  private var dropPulseGeneration: UInt64 = 0
  private var dropToastGeneration: UInt64 = 0
  private var dropToastWorkItem: DispatchWorkItem?
  private var activityGeneration: UInt64 = 0
  private var currentActivity: [AgentActivityEntry] = []

  private static let dropConfirmPulseSeconds: CFTimeInterval = 1.4
  private static let dropToastSeconds: TimeInterval = 2.6

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.masksToBounds = true

    setupHoverBrakeVisuals()
    setupMembraneVisuals()
    setupActivityPill()
    clearAllImmediate()
    clearMembraneHudImmediate()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  private func setupHoverBrakeVisuals() {
    guard let root = layer else { return }

    hoverBrakeFrameLayer.fillColor = NSColor.clear.cgColor
    hoverBrakeFrameLayer.strokeColor = Self.indigoColor.withAlphaComponent(0.92).cgColor
    hoverBrakeFrameLayer.lineWidth = 2.6
    hoverBrakeFrameLayer.shadowColor = Self.indigoColor.cgColor
    hoverBrakeFrameLayer.shadowOpacity = 0.85
    hoverBrakeFrameLayer.shadowRadius = 8.0
    hoverBrakeFrameLayer.shadowOffset = .zero
    hoverBrakeFrameLayer.opacity = 0
    hoverBrakeFrameLayer.zPosition = 25
    root.addSublayer(hoverBrakeFrameLayer)

    hoverBrakePill.wantsLayer = true
    hoverBrakePill.layer?.backgroundColor = NSColor(
      calibratedRed: 0.10,
      green: 0.11,
      blue: 0.28,
      alpha: 0.92
    ).cgColor
    hoverBrakePill.layer?.borderColor = Self.indigoColor.withAlphaComponent(0.85).cgColor
    hoverBrakePill.layer?.borderWidth = 1.2
    hoverBrakePill.layer?.cornerRadius = 11.0
    hoverBrakePill.layer?.shadowColor = Self.indigoColor.cgColor
    hoverBrakePill.layer?.shadowOpacity = 0.45
    hoverBrakePill.layer?.shadowRadius = 10.0
    hoverBrakePill.layer?.shadowOffset = .zero
    hoverBrakePill.isHidden = true

    hoverBrakeLabel.isEditable = false
    hoverBrakeLabel.isSelectable = false
    hoverBrakeLabel.isBezeled = false
    hoverBrakeLabel.drawsBackground = false
    hoverBrakeLabel.lineBreakMode = .byTruncatingTail
    hoverBrakeLabel.maximumNumberOfLines = 1
    hoverBrakeLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
    hoverBrakeLabel.textColor = NSColor(calibratedRed: 0.88, green: 0.91, blue: 1.0, alpha: 0.99)

    hoverBrakePill.addSubview(hoverBrakeLabel)
    addSubview(hoverBrakePill)
  }

  private func setupMembraneVisuals() {
    guard let root = layer else { return }

    // 1. Glowing dashed emerald permeable drop seam
    dropSeamLayer.fillColor = Self.emeraldColor.withAlphaComponent(0.08).cgColor
    dropSeamLayer.strokeColor = Self.emeraldColor.withAlphaComponent(0.95).cgColor
    dropSeamLayer.lineWidth = 2.6
    dropSeamLayer.lineDashPattern = [8, 6]
    dropSeamLayer.shadowColor = Self.emeraldColor.cgColor
    dropSeamLayer.shadowOpacity = 0.85
    dropSeamLayer.shadowRadius = 10.0
    dropSeamLayer.shadowOffset = .zero
    dropSeamLayer.opacity = 0
    dropSeamLayer.zPosition = 28
    root.addSublayer(dropSeamLayer)

    // 2. 1.4s emerald confirmation pulse on drop completion
    dropConfirmPulseLayer.fillColor = Self.emeraldColor.withAlphaComponent(0.06).cgColor
    dropConfirmPulseLayer.strokeColor = Self.emeraldColor.cgColor
    dropConfirmPulseLayer.lineWidth = 3.2
    dropConfirmPulseLayer.shadowColor = Self.emeraldColor.cgColor
    dropConfirmPulseLayer.shadowOpacity = 0.92
    dropConfirmPulseLayer.shadowRadius = 12.0
    dropConfirmPulseLayer.shadowOffset = .zero
    dropConfirmPulseLayer.opacity = 0
    dropConfirmPulseLayer.zPosition = 29
    root.addSublayer(dropConfirmPulseLayer)

    // 3. Center drop seam banner pill
    dropSeamPill.wantsLayer = true
    dropSeamPill.layer?.backgroundColor = NSColor(calibratedRed: 0.024, green: 0.145, blue: 0.105, alpha: 0.94).cgColor
    dropSeamPill.layer?.borderColor = Self.emeraldColor.withAlphaComponent(0.90).cgColor
    dropSeamPill.layer?.borderWidth = 1.2
    dropSeamPill.layer?.cornerRadius = 12.0
    dropSeamPill.layer?.shadowColor = Self.emeraldColor.cgColor
    dropSeamPill.layer?.shadowOpacity = 0.48
    dropSeamPill.layer?.shadowRadius = 12.0
    dropSeamPill.layer?.shadowOffset = .zero
    dropSeamPill.isHidden = true

    dropSeamLabel.isEditable = false
    dropSeamLabel.isSelectable = false
    dropSeamLabel.isBezeled = false
    dropSeamLabel.drawsBackground = false
    dropSeamLabel.lineBreakMode = .byTruncatingTail
    dropSeamLabel.maximumNumberOfLines = 1
    dropSeamLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
    dropSeamLabel.textColor = NSColor(calibratedRed: 0.84, green: 0.99, blue: 0.93, alpha: 0.99)
    dropSeamPill.addSubview(dropSeamLabel)
    addSubview(dropSeamPill)

    // 4. Top-right Co-Edit yield capsule (`✏️ 协编避让：...`)
    coEditPill.wantsLayer = true
    coEditPill.layer?.backgroundColor = NSColor(calibratedRed: 0.125, green: 0.095, blue: 0.035, alpha: 0.91).cgColor
    coEditPill.layer?.borderColor = Self.amberColor.withAlphaComponent(0.78).cgColor
    coEditPill.layer?.borderWidth = 1.1
    coEditPill.layer?.cornerRadius = 9.0
    coEditPill.layer?.shadowColor = NSColor.black.cgColor
    coEditPill.layer?.shadowOpacity = 0.40
    coEditPill.layer?.shadowRadius = 8.0
    coEditPill.layer?.shadowOffset = .zero
    coEditPill.isHidden = true

    coEditLabel.isEditable = false
    coEditLabel.isSelectable = false
    coEditLabel.isBezeled = false
    coEditLabel.drawsBackground = false
    coEditLabel.lineBreakMode = .byTruncatingTail
    coEditLabel.maximumNumberOfLines = 1
    coEditLabel.font = NSFont.systemFont(ofSize: 11.0, weight: .semibold)
    coEditLabel.textColor = NSColor(calibratedRed: 0.996, green: 0.953, blue: 0.780, alpha: 0.98)
    coEditPill.addSubview(coEditLabel)
    addSubview(coEditPill)

    // 5. Top-right drop confirmation flash toast (`📥 ...`)
    dropToastPill.wantsLayer = true
    dropToastPill.layer?.backgroundColor = NSColor(calibratedRed: 0.024, green: 0.145, blue: 0.105, alpha: 0.92).cgColor
    dropToastPill.layer?.borderColor = Self.emeraldColor.withAlphaComponent(0.85).cgColor
    dropToastPill.layer?.borderWidth = 1.1
    dropToastPill.layer?.cornerRadius = 9.0
    dropToastPill.layer?.shadowColor = NSColor.black.cgColor
    dropToastPill.layer?.shadowOpacity = 0.42
    dropToastPill.layer?.shadowRadius = 8.0
    dropToastPill.layer?.shadowOffset = .zero
    dropToastPill.isHidden = true

    dropToastLabel.isEditable = false
    dropToastLabel.isSelectable = false
    dropToastLabel.isBezeled = false
    dropToastLabel.drawsBackground = false
    dropToastLabel.lineBreakMode = .byTruncatingTail
    dropToastLabel.maximumNumberOfLines = 1
    dropToastLabel.font = NSFont.systemFont(ofSize: 11.0, weight: .semibold)
    dropToastLabel.textColor = NSColor(calibratedRed: 0.82, green: 0.99, blue: 0.92, alpha: 0.98)
    dropToastPill.addSubview(dropToastLabel)
    addSubview(dropToastPill)
  }

  private func setupActivityPill() {
    activityContainer.wantsLayer = true
    activityContainer.layer?.backgroundColor = NSColor(
      calibratedRed: 0.039,
      green: 0.078,
      blue: 0.149,
      alpha: 0.86
    ).cgColor
    activityContainer.layer?.borderColor = Self.cyanColor.withAlphaComponent(0.32).cgColor
    activityContainer.layer?.borderWidth = 1.0
    activityContainer.layer?.cornerRadius = 10.0
    activityContainer.layer?.shadowColor = NSColor.black.cgColor
    activityContainer.layer?.shadowOpacity = 0.45
    activityContainer.layer?.shadowRadius = 10.0
    activityContainer.layer?.shadowOffset = .zero
    activityContainer.isHidden = true

    activityStack.orientation = .vertical
    activityStack.alignment = .leading
    activityStack.spacing = 4.0
    activityStack.translatesAutoresizingMaskIntoConstraints = false

    activityContainer.addSubview(activityStack)
    NSLayoutConstraint.activate([
      activityStack.topAnchor.constraint(equalTo: activityContainer.topAnchor, constant: 6),
      activityStack.bottomAnchor.constraint(equalTo: activityContainer.bottomAnchor, constant: -6),
      activityStack.leadingAnchor.constraint(equalTo: activityContainer.leadingAnchor, constant: 10),
      activityStack.trailingAnchor.constraint(equalTo: activityContainer.trailingAnchor, constant: -10),
    ])

    addSubview(activityContainer)
  }

  // MARK: - Public API (Main Thread Only)

  func setCompactMini(_ mini: Bool) {
    if compactMini == mini { return }
    compactMini = mini
    rebuildActivityPill()
    positionHoverBrakeVisuals()
    positionMembraneVisuals()
  }

  func setDropZoneHighlight(active: Bool, itemCount: Int) {
    let clampedCount = max(1, min(12, itemCount))
    if active {
      let needsAnim = !dropSeamVisible
      dropSeamVisible = true
      dropSeamCount = clampedCount
      dropSeamLabel.stringValue = "⬡ 松手即写时复制投喂沙盒（\(clampedCount) 项）· 宿主机原件 0 风险"
      positionDropSeamVisuals()

      CATransaction.begin()
      CATransaction.setDisableActions(true)
      dropSeamLayer.opacity = 1.0
      if needsAnim {
        dropSeamLayer.removeAnimation(forKey: "membraneDashMarch")
        let march = CABasicAnimation(keyPath: "lineDashPhase")
        march.fromValue = 0
        march.toValue = 28
        march.duration = 0.75
        march.repeatCount = .infinity
        dropSeamLayer.add(march, forKey: "membraneDashMarch")
      }
      CATransaction.commit()

      dropSeamPill.isHidden = false
      dropSeamPill.alphaValue = 1.0
    } else {
      clearDropSeamImmediate()
    }
  }

  func setDragOutHighlight(active: Bool, fileNames: [String]) {
    guard active, !fileNames.isEmpty else {
      clearDropSeamImmediate()
      return
    }
    let needsAnim = !dropSeamVisible
    dropSeamVisible = true
    dropSeamCount = min(8, fileNames.count)
    let first = SpatialOverlayState.sanitizeSingleLine(fileNames[0])
    let displayFirst = first.count > 28 ? String(first.prefix(27)) + "…" : first
    if fileNames.count == 1 {
      dropSeamLabel.stringValue = "⬡ 穿玻璃提取：\(displayFirst) · 松手落到宿主机"
    } else {
      dropSeamLabel.stringValue = "⬡ 穿玻璃提取：\(displayFirst) 等 \(fileNames.count) 项 · 松手落到宿主机"
    }
    positionDropSeamVisuals()

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dropSeamLayer.opacity = 1.0
    if needsAnim {
      dropSeamLayer.removeAnimation(forKey: "membraneDashMarch")
      let march = CABasicAnimation(keyPath: "lineDashPhase")
      march.fromValue = 0
      march.toValue = 28
      march.duration = 0.75
      march.repeatCount = .infinity
      dropSeamLayer.add(march, forKey: "membraneDashMarch")
    }
    CATransaction.commit()

    dropSeamPill.isHidden = false
    dropSeamPill.alphaValue = 1.0
  }

  func showDragOutConfirm(fileNames: [String]) {
    guard !fileNames.isEmpty else { return }
    triggerDropConfirmPulse()
    let first = SpatialOverlayState.sanitizeSingleLine(fileNames[0])
    let displayFirst = first.count > 28 ? String(first.prefix(27)) + "…" : first
    let text: String
    if fileNames.count == 1 {
      text = "📤 已穿玻璃提取：\(displayFirst)"
    } else {
      text = "📤 已穿玻璃提取 \(fileNames.count) 个文件（\(displayFirst) 等）"
    }
    showDropToast(text)
  }

  func clearDropSeamImmediate() {
    dropSeamVisible = false
    dropSeamCount = 0
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dropSeamLayer.removeAllAnimations()
    dropSeamLayer.opacity = 0.0
    dropSeamLayer.path = nil
    CATransaction.commit()
    dropSeamPill.alphaValue = 0.0
    dropSeamPill.isHidden = true
    dropSeamLabel.stringValue = ""
  }

  func triggerDropConfirmPulse() {
    clearDropSeamImmediate()
    guard bounds.width >= 40, bounds.height >= 40 else { return }

    dropPulseGeneration &+= 1
    let expectedGen = dropPulseGeneration
    let insetRect = bounds.insetBy(dx: 5.0, dy: 5.0)
    let path = CGPath(roundedRect: insetRect, cornerWidth: 11.0, cornerHeight: 11.0, transform: nil)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dropConfirmPulseLayer.removeAllAnimations()
    dropConfirmPulseLayer.path = path
    dropConfirmPulseLayer.opacity = 0.0

    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = Float(0.95)
    fade.toValue = Float(0.0)
    fade.duration = Self.dropConfirmPulseSeconds
    fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
    fade.fillMode = .forwards
    fade.isRemovedOnCompletion = false
    dropConfirmPulseLayer.add(fade, forKey: "membraneConfirmPulse")
    CATransaction.commit()

    DispatchQueue.main.asyncAfter(deadline: .now() + Self.dropConfirmPulseSeconds + 0.05) { [weak self] in
      guard let self = self, self.dropPulseGeneration == expectedGen else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      self.dropConfirmPulseLayer.removeAllAnimations()
      self.dropConfirmPulseLayer.opacity = 0.0
      self.dropConfirmPulseLayer.path = nil
      CATransaction.commit()
    }
  }

  func applyMembraneHud(_ update: MembraneHudUpdate) {
    if let nextActive = update.active {
      coEditActive = nextActive
      if nextActive {
        let raw = update.badge ?? "协编避让中"
        coEditBadgeText = raw.hasPrefix("✏️") ? raw : "✏️ 协编避让：\(raw)"
        coEditLabel.stringValue = coEditBadgeText
        coEditPill.isHidden = false
        coEditPill.alphaValue = 1.0
      } else {
        coEditBadgeText = ""
        coEditPill.alphaValue = 0.0
        coEditPill.isHidden = true
        coEditLabel.stringValue = ""
      }
    } else if let raw = update.badge, coEditActive {
      coEditBadgeText = raw.hasPrefix("✏️") ? raw : "✏️ 协编避让：\(raw)"
      coEditLabel.stringValue = coEditBadgeText
    }

    if let flash = update.flashDrop, !flash.isEmpty {
      showDropToast(flash)
    }
    positionMembraneVisuals()
  }

  private func showDropToast(_ rawText: String) {
    dropToastGeneration &+= 1
    let expectedGen = dropToastGeneration
    dropToastWorkItem?.cancel()

    let hasPrefixEmoji = rawText.hasPrefix("📥") || rawText.hasPrefix("📤")
    dropToastLabel.stringValue = hasPrefixEmoji ? rawText : "📥 \(rawText)"
    dropToastPill.isHidden = false
    dropToastPill.alphaValue = 1.0
    positionMembraneVisuals()

    let work = DispatchWorkItem { [weak self] in
      guard let self = self, self.dropToastGeneration == expectedGen else { return }
      NSAnimationContext.runAnimationGroup({ ctx in
        ctx.duration = 0.32
        self.dropToastPill.animator().alphaValue = 0.0
      }, completionHandler: { [weak self] in
        guard let self = self, self.dropToastGeneration == expectedGen else { return }
        self.dropToastPill.isHidden = true
        self.dropToastLabel.stringValue = ""
      })
    }
    dropToastWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.dropToastSeconds, execute: work)
  }

  func clearMembraneHudImmediate() {
    clearDropSeamImmediate()
    dropPulseGeneration &+= 1
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dropConfirmPulseLayer.removeAllAnimations()
    dropConfirmPulseLayer.opacity = 0.0
    dropConfirmPulseLayer.path = nil
    CATransaction.commit()

    coEditActive = false
    coEditBadgeText = ""
    coEditPill.alphaValue = 0.0
    coEditPill.isHidden = true
    coEditLabel.stringValue = ""

    dropToastGeneration &+= 1
    dropToastWorkItem?.cancel()
    dropToastWorkItem = nil
    dropToastPill.alphaValue = 0.0
    dropToastPill.isHidden = true
    dropToastLabel.stringValue = ""
  }

  func setHoverBrake(_ active: Bool) {
    if hoverBrakeVisible == active { return }
    hoverBrakeVisible = active
    if active {
      positionHoverBrakeVisuals()
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      hoverBrakeFrameLayer.opacity = 1.0
      hoverBrakeFrameLayer.removeAnimation(forKey: "agentHoverBrakeBreath")
      let breath = CABasicAnimation(keyPath: "opacity")
      breath.fromValue = Float(1.0)
      breath.toValue = Float(0.52)
      breath.duration = 1.05
      breath.autoreverses = true
      breath.repeatCount = .infinity
      breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      hoverBrakeFrameLayer.add(breath, forKey: "agentHoverBrakeBreath")
      CATransaction.commit()

      hoverBrakePill.isHidden = false
      hoverBrakePill.alphaValue = 1.0
    } else {
      clearHoverBrakeImmediate()
    }
  }

  func clearHoverBrakeImmediate() {
    hoverBrakeVisible = false
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    hoverBrakeFrameLayer.removeAllAnimations()
    hoverBrakeFrameLayer.opacity = 0.0
    hoverBrakeFrameLayer.path = nil
    CATransaction.commit()
    hoverBrakePill.alphaValue = 0.0
    hoverBrakePill.isHidden = true
  }

  func updateActivity(_ items: [AgentActivityEntry]) {
    activityGeneration &+= 1
    currentActivity = Array(items.suffix(4))
    rebuildActivityPill()
  }

  func clearActivityImmediate() {
    activityGeneration &+= 1
    currentActivity = []
    for v in activityStack.arrangedSubviews {
      activityStack.removeArrangedSubview(v)
      v.removeFromSuperview()
    }
    activityContainer.alphaValue = 0
    activityContainer.isHidden = true
  }

  func clearAllImmediate() {
    clearHoverBrakeImmediate()
    clearDropSeamImmediate()
    clearActivityImmediate()
  }

  func fadeOutActivityIfNotHeld() {
    let expectedGen = activityGeneration
    let keepHoldPill = currentActivity.contains(where: { $0.status == .hold })
    guard !keepHoldPill, !activityContainer.isHidden else { return }

    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.35
      activityContainer.animator().alphaValue = 0.0
    }, completionHandler: { [weak self] in
      guard let self = self, self.activityGeneration == expectedGen else { return }
      if self.activityContainer.alphaValue <= 0.02 {
        self.activityContainer.isHidden = true
      }
    })
  }

  override func layout() {
    super.layout()
    positionActivityPill()
    positionHoverBrakeVisuals()
    positionMembraneVisuals()
  }

  // MARK: - Internal Layout

  private func positionDropSeamVisuals() {
    guard dropSeamVisible, bounds.width >= 40, bounds.height >= 40 else { return }
    let insetRect = bounds.insetBy(dx: 6.0, dy: 6.0)
    let path = CGPath(roundedRect: insetRect, cornerWidth: 12.0, cornerHeight: 12.0, transform: nil)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    dropSeamLayer.path = path
    CATransaction.commit()

    let padX: CGFloat = 14.0
    let padY: CGFloat = 7.0
    let maxPillW = max(160.0, min(420.0, bounds.width - 28.0))
    let measured = dropSeamLabel.sizeThatFits(NSSize(width: maxPillW - padX * 2, height: 26))
    let lw = min(ceil(measured.width), maxPillW - padX * 2)
    let lh = ceil(measured.height)
    let pw = lw + padX * 2
    let ph = lh + padY * 2
    dropSeamLabel.frame = NSRect(x: padX, y: padY, width: lw, height: lh)
    dropSeamPill.frame = NSRect(
      x: round((bounds.width - pw) * 0.5),
      y: round((bounds.height - ph) * 0.5),
      width: pw,
      height: ph
    )
  }

  private func positionMembraneVisuals() {
    positionDropSeamVisuals()
    guard bounds.width >= 100, bounds.height >= 48 else { return }

    let margin: CGFloat = compactMini ? 6.0 : 12.0
    let topStart: CGFloat = compactMini ? 6.0 : 10.0
    let maxW = max(96.0, min(compactMini ? 240.0 : 320.0, bounds.width - margin * 2))
    let fontSize: CGFloat = compactMini ? 10.0 : 11.0
    var nextY = topStart

    if !coEditPill.isHidden {
      coEditLabel.font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
      let padX: CGFloat = compactMini ? 7.0 : 10.0
      let padY: CGFloat = compactMini ? 3.5 : 5.0
      let measured = coEditLabel.sizeThatFits(NSSize(width: maxW - padX * 2, height: 22))
      let lw = min(ceil(measured.width), maxW - padX * 2)
      let lh = ceil(measured.height)
      let pw = lw + padX * 2
      let ph = lh + padY * 2
      coEditLabel.frame = NSRect(x: padX, y: padY, width: lw, height: lh)
      coEditPill.frame = NSRect(x: round(bounds.width - pw - margin), y: round(nextY), width: pw, height: ph)
      nextY += ph + 6.0
    }

    if !dropToastPill.isHidden {
      dropToastLabel.font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
      let padX: CGFloat = compactMini ? 7.0 : 10.0
      let padY: CGFloat = compactMini ? 3.5 : 5.0
      let measured = dropToastLabel.sizeThatFits(NSSize(width: maxW - padX * 2, height: 22))
      let lw = min(ceil(measured.width), maxW - padX * 2)
      let lh = ceil(measured.height)
      let pw = lw + padX * 2
      let ph = lh + padY * 2
      dropToastLabel.frame = NSRect(x: padX, y: padY, width: lw, height: lh)
      dropToastPill.frame = NSRect(x: round(bounds.width - pw - margin), y: round(nextY), width: pw, height: ph)
    }
  }

  private func positionHoverBrakeVisuals() {
    guard hoverBrakeVisible, bounds.width >= 40, bounds.height >= 40 else { return }

    let insetRect = bounds.insetBy(dx: 2.0, dy: 2.0)
    let framePath = CGPath(roundedRect: insetRect, cornerWidth: 6.0, cornerHeight: 6.0, transform: nil)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    hoverBrakeFrameLayer.path = framePath
    CATransaction.commit()

    let padX: CGFloat = 12.0
    let padY: CGFloat = 5.0
    let maxPillW = max(120.0, min(320.0, bounds.width - 24.0))
    let measured = hoverBrakeLabel.sizeThatFits(NSSize(width: maxPillW - padX * 2, height: 22))
    let labelW = min(ceil(measured.width), maxPillW - padX * 2)
    let labelH = ceil(measured.height)
    let pillW = labelW + padX * 2
    let pillH = labelH + padY * 2

    hoverBrakeLabel.frame = NSRect(x: padX, y: padY, width: labelW, height: labelH)
    let px = round((bounds.width - pillW) * 0.5)
    hoverBrakePill.frame = NSRect(x: max(8.0, px), y: 10.0, width: pillW, height: pillH)
  }

  private func rebuildActivityPill() {
    for v in activityStack.arrangedSubviews {
      activityStack.removeArrangedSubview(v)
      v.removeFromSuperview()
    }

    guard !currentActivity.isEmpty else {
      activityContainer.isHidden = true
      activityContainer.alphaValue = 0
      return
    }

    let visibleEntries: [AgentActivityEntry]
    if compactMini {
      if let pinned = currentActivity.last(where: { $0.status == .hold || $0.status == .active }) {
        visibleEntries = [pinned]
      } else if let latest = currentActivity.last {
        visibleEntries = [latest]
      } else {
        visibleEntries = []
      }
    } else {
      visibleEntries = Array(currentActivity.suffix(4))
    }

    guard !visibleEntries.isEmpty else {
      activityContainer.isHidden = true
      activityContainer.alphaValue = 0
      return
    }

    activityStack.spacing = compactMini ? 2.0 : 4.0

    for entry in visibleEntries {
      let row = makeActivityRow(entry: entry, mini: compactMini)
      activityStack.addArrangedSubview(row)
    }

    activityContainer.isHidden = false
    activityContainer.alphaValue = 1.0
    positionActivityPill()
  }

  private func makeActivityRow(entry: AgentActivityEntry, mini: Bool) -> NSView {
    let iconLabel = NSTextField(labelWithString: "")
    iconLabel.isEditable = false
    iconLabel.isSelectable = false
    iconLabel.isBezeled = false
    iconLabel.drawsBackground = false
    iconLabel.wantsLayer = true
    iconLabel.font = NSFont.systemFont(ofSize: mini ? 10.5 : 11.5, weight: .bold)
    iconLabel.setContentHuggingPriority(.required, for: .horizontal)
    iconLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

    let textLabel = NSTextField(labelWithString: entry.text)
    textLabel.isEditable = false
    textLabel.isSelectable = false
    textLabel.isBezeled = false
    textLabel.drawsBackground = false
    textLabel.lineBreakMode = .byTruncatingTail
    textLabel.maximumNumberOfLines = 1
    textLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    switch entry.status {
    case .done:
      iconLabel.stringValue = "✓"
      iconLabel.textColor = Self.emeraldColor
      textLabel.font = NSFont.systemFont(ofSize: mini ? 10.0 : 11.0, weight: .regular)
      textLabel.textColor = NSColor(calibratedRed: 0.79, green: 0.84, blue: 0.90, alpha: 0.86)
    case .active:
      iconLabel.stringValue = "⟳"
      iconLabel.textColor = Self.cyanColor
      textLabel.font = NSFont.systemFont(ofSize: mini ? 10.5 : 11.5, weight: .medium)
      textLabel.textColor = NSColor(calibratedRed: 0.94, green: 0.98, blue: 1.0, alpha: 0.98)
      addPulseOpacityAnimation(to: iconLabel.layer)
    case .hold:
      iconLabel.stringValue = "⛨"
      iconLabel.textColor = Self.amberColor
      textLabel.font = NSFont.systemFont(ofSize: mini ? 10.5 : 11.5, weight: .semibold)
      textLabel.textColor = NSColor(calibratedRed: 0.99, green: 0.92, blue: 0.72, alpha: 0.98)
      addPulseOpacityAnimation(to: iconLabel.layer)
    case .error:
      iconLabel.stringValue = "✕"
      iconLabel.textColor = Self.roseColor
      textLabel.font = NSFont.systemFont(ofSize: mini ? 10.0 : 11.0, weight: .medium)
      textLabel.textColor = NSColor(calibratedRed: 0.99, green: 0.78, blue: 0.82, alpha: 0.96)
    }

    let row = NSStackView(views: [iconLabel, textLabel])
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 6.0
    row.translatesAutoresizingMaskIntoConstraints = false
    return row
  }

  private func addPulseOpacityAnimation(to targetLayer: CALayer?) {
    guard let l = targetLayer else { return }
    let pulse = CABasicAnimation(keyPath: "opacity")
    pulse.fromValue = Float(1.0)
    pulse.toValue = Float(0.38)
    pulse.duration = 0.75
    pulse.autoreverses = true
    pulse.repeatCount = .infinity
    pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    l.add(pulse, forKey: "agentStatusPulse")
  }

  private func positionActivityPill() {
    guard !activityContainer.isHidden, bounds.width >= 100, bounds.height >= 48 else { return }

    let margin: CGFloat = compactMini ? 6.0 : 12.0
    let maxPillWidth = max(110.0, min(compactMini ? 300.0 : 320.0, bounds.width - margin * 2))
    activityContainer.layoutSubtreeIfNeeded()
    let fitting = activityContainer.fittingSize
    let pillW = min(maxPillWidth, max(110.0, ceil(fitting.width)))
    let pillH = min(bounds.height - margin * 2, max(24.0, ceil(fitting.height)))
    let y = max(margin, bounds.height - pillH - margin)

    activityContainer.frame = NSRect(x: margin, y: round(y), width: pillW, height: pillH)
  }
}

/// Persistent host-side Sketch-to-Steer & Visual Geofence visualization canvas pinned 1:1 to `vmView`.
/// Keeps `hitTest(_) -> nil` at all times (drawing gestures are intercepted before `super.sendEvent`
/// in `NonActivatingVmPanel`) and NEVER pollutes Guest macOS ScreenCaptureKit frames.
final class SpatialOverlayView: NSView {
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  // Wave 2 spatial palette
  private static let allowGreenColor = NSColor(calibratedRed: 0.063, green: 0.725, blue: 0.506, alpha: 1.0) // #10b981
  private static let denyRedColor = NSColor(calibratedRed: 0.937, green: 0.267, blue: 0.267, alpha: 1.0) // #ef4444
  private static let steerPurpleColor = NSColor(calibratedRed: 0.659, green: 0.333, blue: 0.969, alpha: 1.0) // #a855f7
  private static let steerAckPurpleColor = NSColor(calibratedRed: 0.753, green: 0.518, blue: 0.988, alpha: 1.0) // #c084fc

  private static let flashFadeDurationSeconds: TimeInterval = 1.8
  private static let maxActiveFlashRipples = 6

  private let persistentContainerLayer = CALayer()
  private var persistentBadgeViews: [NSView] = []

  private let draftBoxLayer = CAShapeLayer()
  private let draftBadgeContainer = NSView()
  private let draftBadgeLabel = NSTextField(labelWithString: "")

  private var activeFlashRipples: [CAShapeLayer] = []
  private let flashBadgeContainer = NSView()
  private let flashBadgeLabel = NSTextField(labelWithString: "")
  private var flashGeneration: UInt64 = 0
  private var flashFadeWorkItem: DispatchWorkItem?
  private var flashAnchorNorm: CGPoint?

  private var currentState: SpatialOverlayState = .empty
  private var draftRectNorm: NormalizedOverlayRect?
  private var draftTool: SpatialToolMode = .none
  private var compactMini: Bool = false

  var visibleViewportRect: NSRect? {
    didSet {
      if oldValue != visibleViewportRect {
        relayoutAll()
      }
    }
  }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.masksToBounds = true

    if let root = layer {
      persistentContainerLayer.zPosition = 2
      root.addSublayer(persistentContainerLayer)

      draftBoxLayer.zPosition = 18
      draftBoxLayer.opacity = 0
      root.addSublayer(draftBoxLayer)
    }

    setupPill(container: draftBadgeContainer, label: draftBadgeLabel, bg: NSColor(calibratedRed: 0.08, green: 0.06, blue: 0.16, alpha: 0.92), border: Self.steerPurpleColor)
    setupPill(container: flashBadgeContainer, label: flashBadgeLabel, bg: NSColor(calibratedRed: 0.24, green: 0.04, blue: 0.06, alpha: 0.94), border: Self.denyRedColor)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  private func setupPill(container: NSView, label: NSTextField, bg: NSColor, border: NSColor) {
    container.wantsLayer = true
    container.layer?.backgroundColor = bg.cgColor
    container.layer?.borderColor = border.withAlphaComponent(0.85).cgColor
    container.layer?.borderWidth = 1.1
    container.layer?.cornerRadius = 8.0
    container.layer?.shadowColor = NSColor.black.cgColor
    container.layer?.shadowOpacity = 0.45
    container.layer?.shadowRadius = 7.0
    container.layer?.shadowOffset = .zero
    container.isHidden = true

    label.isEditable = false
    label.isSelectable = false
    label.isBezeled = false
    label.drawsBackground = false
    label.lineBreakMode = .byTruncatingTail
    label.maximumNumberOfLines = 1
    label.font = NSFont.systemFont(ofSize: 11.0, weight: .semibold)
    label.textColor = NSColor(calibratedRed: 0.96, green: 0.97, blue: 1.0, alpha: 0.98)

    container.addSubview(label)
    addSubview(container)
  }

  // MARK: - Public API (Main Thread Only)

  func setCompactMini(_ mini: Bool) {
    if compactMini == mini { return }
    compactMini = mini
    relayoutAll()
  }

  func applySpatialState(_ state: SpatialOverlayState) {
    currentState = SpatialOverlayState(
      fences: state.fences,
      directives: state.directives,
      flashBlocked: nil
    )
    rebuildPersistentElements()
    if let flash = state.flashBlocked {
      triggerBlockedFlash(flash)
    }
  }

  func updateDraftRect(_ normRect: NormalizedOverlayRect?, tool: SpatialToolMode) {
    draftRectNorm = normRect
    draftTool = tool
    renderDraftRect()
  }

  func clearDraftImmediate() {
    draftRectNorm = nil
    draftTool = .none
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    draftBoxLayer.removeAllAnimations()
    draftBoxLayer.opacity = 0
    draftBoxLayer.path = nil
    CATransaction.commit()
    draftBadgeContainer.alphaValue = 0
    draftBadgeContainer.isHidden = true
    draftBadgeLabel.stringValue = ""
  }

  func clearAllImmediate() {
    clearDraftImmediate()
    clearFlashImmediate()
    currentState = .empty
    rebuildPersistentElements()
  }

  override func layout() {
    super.layout()
    relayoutAll()
  }

  // MARK: - Rendering

  private var effectiveClampBounds: NSRect {
    if let vis = visibleViewportRect, vis.width >= 40, vis.height >= 40 {
      return vis
    }
    return bounds
  }

  private func pixelRect(for norm: NormalizedOverlayRect) -> CGRect {
    let w = max(1.0, bounds.width)
    let h = max(1.0, bounds.height)
    return CGRect(
      x: norm.nx * w,
      y: norm.ny * h,
      width: max(6.0, norm.nw * w),
      height: max(6.0, norm.nh * h)
    )
  }

  private func pixelPoint(nx: Double, ny: Double) -> CGPoint {
    let w = max(1.0, bounds.width)
    let h = max(1.0, bounds.height)
    return CGPoint(
      x: min(1.0, max(0.0, nx)) * w,
      y: min(1.0, max(0.0, ny)) * h
    )
  }

  private func relayoutAll() {
    persistentContainerLayer.frame = bounds
    rebuildPersistentElements()
    renderDraftRect()
    if let anchor = flashAnchorNorm, !flashBadgeContainer.isHidden {
      positionFlashBadge(at: pixelPoint(nx: Double(anchor.x), ny: Double(anchor.y)))
    }
  }

  private func rebuildPersistentElements() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    persistentContainerLayer.sublayers?.forEach { $0.removeFromSuperlayer() }
    CATransaction.commit()

    for badge in persistentBadgeViews {
      badge.removeFromSuperview()
    }
    persistentBadgeViews.removeAll()

    guard bounds.width >= 20, bounds.height >= 20 else { return }

    // 1. Render allow (green) & deny (red 45-degree hatched) Visual Geofences
    for fence in currentState.fences {
      let rect = pixelRect(for: fence.rect).intersection(bounds)
      guard !rect.isNull, rect.width >= 4, rect.height >= 4 else { continue }
      let corner: CGFloat = min(8.0, min(rect.width, rect.height) * 0.18)
      let boxPath = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)

      if fence.kind == .allow {
        let shape = CAShapeLayer()
        shape.path = boxPath
        shape.fillColor = Self.allowGreenColor.withAlphaComponent(0.06).cgColor
        shape.strokeColor = Self.allowGreenColor.withAlphaComponent(0.92).cgColor
        shape.lineWidth = 2.0
        shape.lineDashPattern = [7, 5]
        shape.shadowColor = Self.allowGreenColor.cgColor
        shape.shadowOpacity = 0.55
        shape.shadowRadius = 6.0
        shape.shadowOffset = .zero
        persistentContainerLayer.addSublayer(shape)

        let title = fence.label.map { "🚧 \($0)" } ?? "🚧 允许工作区"
        let pill = makeFloatingTag(
          text: title,
          bg: NSColor(calibratedRed: 0.024, green: 0.157, blue: 0.110, alpha: 0.88),
          border: Self.allowGreenColor,
          fg: NSColor(calibratedRed: 0.78, green: 0.99, blue: 0.90, alpha: 0.98)
        )
        placeTag(pill, anchorTopLeft: CGPoint(x: rect.minX + 6, y: rect.minY + 6), maxWidth: min(210, rect.width - 8))
      } else {
        // Red deny fence: solid crimson border + clipped 45° red diagonal hatch lines
        let fillWash = CAShapeLayer()
        fillWash.path = boxPath
        fillWash.fillColor = Self.denyRedColor.withAlphaComponent(0.08).cgColor
        fillWash.strokeColor = NSColor.clear.cgColor
        persistentContainerLayer.addSublayer(fillWash)

        let hatchLayer = makeDiagonalHatchLayer(in: rect, clipPath: boxPath, strokeColor: Self.denyRedColor.withAlphaComponent(0.22).cgColor)
        persistentContainerLayer.addSublayer(hatchLayer)

        let border = CAShapeLayer()
        border.path = boxPath
        border.fillColor = NSColor.clear.cgColor
        border.strokeColor = Self.denyRedColor.withAlphaComponent(0.95).cgColor
        border.lineWidth = 2.2
        border.shadowColor = Self.denyRedColor.cgColor
        border.shadowOpacity = 0.55
        border.shadowRadius = 6.0
        border.shadowOffset = .zero
        persistentContainerLayer.addSublayer(border)

        let title = fence.label.map { "⛔ \($0)" } ?? "⛔ 禁触区"
        let pill = makeFloatingTag(
          text: title,
          bg: NSColor(calibratedRed: 0.21, green: 0.04, blue: 0.06, alpha: 0.90),
          border: Self.denyRedColor,
          fg: NSColor(calibratedRed: 1.0, green: 0.84, blue: 0.85, alpha: 0.98)
        )
        placeTag(pill, anchorTopLeft: CGPoint(x: rect.minX + 6, y: rect.minY + 6), maxWidth: min(210, rect.width - 8))
      }
    }

    // 2. Render purple Sketch-to-Steer human directives
    for directive in currentState.directives {
      let rect = pixelRect(for: directive.rect).intersection(bounds)
      guard !rect.isNull, rect.width >= 4, rect.height >= 4 else { continue }
      let corner: CGFloat = min(9.0, min(rect.width, rect.height) * 0.22)
      let boxPath = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)
      let isPending = (directive.status == .pending)

      let shape = CAShapeLayer()
      shape.path = boxPath
      if isPending {
        shape.fillColor = Self.steerPurpleColor.withAlphaComponent(0.10).cgColor
        shape.strokeColor = Self.steerPurpleColor.cgColor
        shape.lineWidth = 2.2
        shape.lineDashPattern = [6, 4]
        shape.shadowColor = Self.steerPurpleColor.cgColor
        shape.shadowOpacity = 0.78
        shape.shadowRadius = 8.0
        shape.shadowOffset = .zero

        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = Float(1.0)
        pulse.toValue = Float(0.56)
        pulse.duration = 0.90
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        shape.add(pulse, forKey: "spatialSteerPulse")
      } else {
        shape.fillColor = Self.steerAckPurpleColor.withAlphaComponent(0.05).cgColor
        shape.strokeColor = Self.steerAckPurpleColor.withAlphaComponent(0.62).cgColor
        shape.lineWidth = 1.5
      }
      persistentContainerLayer.addSublayer(shape)

      let prefix = isPending ? "🎯 人类指引：" : "✓ 已接收："
      let pill = makeFloatingTag(
        text: "\(prefix)\(directive.instruction)",
        bg: isPending
          ? NSColor(calibratedRed: 0.14, green: 0.06, blue: 0.24, alpha: 0.92)
          : NSColor(calibratedRed: 0.10, green: 0.07, blue: 0.18, alpha: 0.78),
        border: isPending ? Self.steerPurpleColor : Self.steerAckPurpleColor.withAlphaComponent(0.60),
        fg: isPending
          ? NSColor(calibratedRed: 0.95, green: 0.89, blue: 1.0, alpha: 0.99)
          : NSColor(calibratedRed: 0.85, green: 0.78, blue: 0.96, alpha: 0.88)
      )
      let preferredY = rect.minY >= 34 ? (rect.minY - 26) : (rect.maxY + 6)
      placeTag(pill, anchorTopLeft: CGPoint(x: rect.minX, y: preferredY), maxWidth: compactMini ? 220 : 300)
    }
  }

  private func makeDiagonalHatchLayer(in rect: CGRect, clipPath: CGPath, strokeColor: CGColor) -> CAShapeLayer {
    let hatch = CAShapeLayer()
    let spacing: CGFloat = 12.0
    let path = CGMutablePath()
    let span = rect.width + rect.height
    var offset: CGFloat = -rect.height
    while offset < span {
      let start = CGPoint(x: rect.minX + offset, y: rect.minY)
      let end = CGPoint(x: rect.minX + offset + rect.height, y: rect.maxY)
      path.move(to: start)
      path.addLine(to: end)
      offset += spacing
    }
    hatch.path = path
    hatch.strokeColor = strokeColor
    hatch.lineWidth = 1.4
    hatch.fillColor = NSColor.clear.cgColor

    let mask = CAShapeLayer()
    mask.path = clipPath
    hatch.mask = mask
    return hatch
  }

  private func makeFloatingTag(text: String, bg: NSColor, border: NSColor, fg: NSColor) -> NSView {
    let container = NSView()
    container.wantsLayer = true
    container.layer?.backgroundColor = bg.cgColor
    container.layer?.borderColor = border.withAlphaComponent(0.82).cgColor
    container.layer?.borderWidth = 1.0
    container.layer?.cornerRadius = 7.0
    container.layer?.shadowColor = NSColor.black.cgColor
    container.layer?.shadowOpacity = 0.35
    container.layer?.shadowRadius = 6.0
    container.layer?.shadowOffset = .zero

    let label = NSTextField(labelWithString: text)
    label.isEditable = false
    label.isSelectable = false
    label.isBezeled = false
    label.drawsBackground = false
    label.lineBreakMode = .byTruncatingTail
    label.maximumNumberOfLines = 1
    label.font = NSFont.systemFont(ofSize: compactMini ? 9.5 : 10.5, weight: .semibold)
    label.textColor = fg

    container.addSubview(label)
    addSubview(container, positioned: .below, relativeTo: draftBadgeContainer)
    persistentBadgeViews.append(container)
    return container
  }

  private func placeTag(_ container: NSView, anchorTopLeft: CGPoint, maxWidth: CGFloat) {
    guard let label = container.subviews.first as? NSTextField else { return }
    let clamp = effectiveClampBounds
    let padX: CGFloat = compactMini ? 5.0 : 7.0
    let padY: CGFloat = compactMini ? 2.5 : 3.5
    let usableMaxW = max(64.0, min(max(64.0, maxWidth), clamp.width - 12.0))
    let measured = label.sizeThatFits(NSSize(width: usableMaxW - padX * 2, height: 22))
    let lw = min(ceil(measured.width), usableMaxW - padX * 2)
    let lh = ceil(measured.height)
    let pw = lw + padX * 2
    let ph = lh + padY * 2
    label.frame = NSRect(x: padX, y: padY, width: lw, height: lh)

    let margin: CGFloat = 6.0
    let x = max(clamp.minX + margin, min(clamp.maxX - pw - margin, anchorTopLeft.x))
    let y = max(clamp.minY + margin, min(clamp.maxY - ph - margin, anchorTopLeft.y))
    container.frame = NSRect(x: round(x), y: round(y), width: pw, height: ph)
  }

  private func renderDraftRect() {
    guard let norm = draftRectNorm, draftTool != .none, bounds.width >= 20, bounds.height >= 20 else {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      draftBoxLayer.opacity = 0
      draftBoxLayer.path = nil
      CATransaction.commit()
      draftBadgeContainer.isHidden = true
      return
    }

    let rect = pixelRect(for: norm).intersection(bounds)
    guard !rect.isNull, rect.width >= 2, rect.height >= 2 else { return }

    let color: NSColor
    let hintText: String
    let dashed: Bool
    switch draftTool {
    case .allowFence:
      color = Self.allowGreenColor
      hintText = "🚧 划定允许工作区"
      dashed = true
    case .denyFence:
      color = Self.denyRedColor
      hintText = "⛔ 划定禁触红区"
      dashed = false
    case .steer, .none:
      color = Self.steerPurpleColor
      hintText = "🎯 圈选指引目标"
      dashed = true
    }

    let corner: CGFloat = min(8.0, min(rect.width, rect.height) * 0.20)
    let path = CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    draftBoxLayer.path = path
    draftBoxLayer.fillColor = color.withAlphaComponent(0.12).cgColor
    draftBoxLayer.strokeColor = color.cgColor
    draftBoxLayer.lineWidth = 2.2
    draftBoxLayer.lineDashPattern = dashed ? [6, 4] : nil
    draftBoxLayer.shadowColor = color.cgColor
    draftBoxLayer.shadowOpacity = 0.75
    draftBoxLayer.shadowRadius = 7.0
    draftBoxLayer.shadowOffset = .zero
    draftBoxLayer.opacity = 1.0
    CATransaction.commit()

    draftBadgeContainer.layer?.borderColor = color.withAlphaComponent(0.90).cgColor
    draftBadgeLabel.stringValue = hintText
    let clamp = effectiveClampBounds
    let padX: CGFloat = 8.0
    let padY: CGFloat = 4.0
    let maxW = max(80.0, min(220.0, clamp.width - 16.0))
    let measured = draftBadgeLabel.sizeThatFits(NSSize(width: maxW - padX * 2, height: 22))
    let lw = min(ceil(measured.width), maxW - padX * 2)
    let lh = ceil(measured.height)
    let pw = lw + padX * 2
    let ph = lh + padY * 2
    draftBadgeLabel.frame = NSRect(x: padX, y: padY, width: lw, height: lh)
    var bx = rect.minX
    var by = rect.minY - ph - 6.0
    if by < clamp.minY + 6.0 { by = rect.maxY + 6.0 }
    bx = max(clamp.minX + 6.0, min(clamp.maxX - pw - 6.0, bx))
    by = max(clamp.minY + 6.0, min(clamp.maxY - ph - 6.0, by))
    draftBadgeContainer.frame = NSRect(x: round(bx), y: round(by), width: pw, height: ph)
    draftBadgeContainer.isHidden = false
    draftBadgeContainer.alphaValue = 1.0
  }

  private func triggerBlockedFlash(_ flash: SpatialFlashBlocked) {
    flashGeneration &+= 1
    let expectedGen = flashGeneration
    flashFadeWorkItem?.cancel()
    flashAnchorNorm = CGPoint(x: flash.nx, y: flash.ny)

    let pt = pixelPoint(nx: flash.nx, ny: flash.ny)
    spawnBlockedShieldRipple(at: pt, delay: 0.0)
    spawnBlockedShieldRipple(at: pt, delay: 0.14)

    if let reason = flash.reason, !reason.isEmpty {
      flashBadgeLabel.stringValue = "⛔ 电子围栏拦截 · \(reason)"
    } else {
      flashBadgeLabel.stringValue = "⛔ 电子围栏拦截"
    }
    positionFlashBadge(at: pt)
    flashBadgeContainer.isHidden = false
    flashBadgeContainer.alphaValue = 1.0

    let work = DispatchWorkItem { [weak self] in
      guard let self = self, self.flashGeneration == expectedGen else { return }
      NSAnimationContext.runAnimationGroup({ ctx in
        ctx.duration = 0.32
        self.flashBadgeContainer.animator().alphaValue = 0.0
      }, completionHandler: { [weak self] in
        guard let self = self, self.flashGeneration == expectedGen else { return }
        self.flashBadgeContainer.isHidden = true
        self.flashAnchorNorm = nil
      })
    }
    flashFadeWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.flashFadeDurationSeconds, execute: work)
  }

  private func positionFlashBadge(at pt: CGPoint) {
    let clamp = effectiveClampBounds
    let padX: CGFloat = 9.0
    let padY: CGFloat = 5.0
    let maxW = max(100.0, min(280.0, clamp.width - 16.0))
    let measured = flashBadgeLabel.sizeThatFits(NSSize(width: maxW - padX * 2, height: 24))
    let lw = min(ceil(measured.width), maxW - padX * 2)
    let lh = ceil(measured.height)
    let pw = lw + padX * 2
    let ph = lh + padY * 2
    flashBadgeLabel.frame = NSRect(x: padX, y: padY, width: lw, height: lh)

    var bx = pt.x - pw * 0.5
    var by = pt.y - ph - 18.0
    if by < clamp.minY + 8.0 { by = pt.y + 18.0 }
    bx = max(clamp.minX + 8.0, min(clamp.maxX - pw - 8.0, bx))
    by = max(clamp.minY + 8.0, min(clamp.maxY - ph - 8.0, by))
    flashBadgeContainer.frame = NSRect(x: round(bx), y: round(by), width: pw, height: ph)
  }

  private func spawnBlockedShieldRipple(at center: CGPoint, delay: CFTimeInterval) {
    guard let root = layer else { return }
    while activeFlashRipples.count >= Self.maxActiveFlashRipples {
      let oldest = activeFlashRipples.removeFirst()
      oldest.removeAllAnimations()
      oldest.removeFromSuperlayer()
    }

    let ripple = CAShapeLayer()
    let r: CGFloat = 22.0
    let path = CGMutablePath()
    path.addEllipse(in: CGRect(x: -r, y: -r, width: r * 2, height: r * 2))
    ripple.path = path
    ripple.position = center
    ripple.fillColor = Self.denyRedColor.withAlphaComponent(0.22).cgColor
    ripple.strokeColor = Self.denyRedColor.cgColor
    ripple.lineWidth = 2.6
    ripple.opacity = 0
    ripple.zPosition = 24
    root.addSublayer(ripple)
    activeFlashRipples.append(ripple)

    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 0.25
    scale.toValue = 1.45
    scale.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.30, 1.0)

    let opacity = CABasicAnimation(keyPath: "opacity")
    opacity.fromValue = Float(0.95)
    opacity.toValue = Float(0.0)
    opacity.timingFunction = CAMediaTimingFunction(name: .easeOut)

    let group = CAAnimationGroup()
    group.animations = [scale, opacity]
    group.duration = 0.55
    group.beginTime = CACurrentMediaTime() + delay
    group.fillMode = .forwards
    group.isRemovedOnCompletion = false
    ripple.add(group, forKey: "spatialBlockedRipple")

    DispatchQueue.main.asyncAfter(deadline: .now() + delay + 0.60) { [weak self, weak ripple] in
      guard let self = self, let ripple = ripple else { return }
      ripple.removeAllAnimations()
      ripple.removeFromSuperlayer()
      self.activeFlashRipples.removeAll(where: { $0 === ripple })
    }
  }

  private func clearFlashImmediate() {
    flashGeneration &+= 1
    flashFadeWorkItem?.cancel()
    flashFadeWorkItem = nil
    flashAnchorNorm = nil
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for r in activeFlashRipples {
      r.removeAllAnimations()
      r.removeFromSuperlayer()
    }
    activeFlashRipples.removeAll()
    CATransaction.commit()
    flashBadgeContainer.alphaValue = 0
    flashBadgeContainer.isHidden = true
    flashBadgeLabel.stringValue = ""
  }
}
