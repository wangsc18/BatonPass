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
      guard let rectDict = rawRect as? [String: Any],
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
        return .invalid("vm.agent_overlay params.targetRect requires finite normalized {nx, ny, nw, nh} in [0.0, 1.0] with nw, nh > 0")
      }
      targetRect = NormalizedOverlayRect(
        nx: rNx,
        ny: rNy,
        nw: min(1.0 - rNx, rNw),
        nh: min(1.0 - rNy, rNh)
      )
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
  private static let signalOrangeColor = NSColor(calibratedRed: 0.976, green: 0.451, blue: 0.086, alpha: 1.0) // #f97316

  private static let cursorSlideDuration: CFTimeInterval = 0.16
  private static let previewPulseDuration: CFTimeInterval = 0.25
  private static let inactivityFadeSeconds: TimeInterval = 6.0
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
    } else if let badge = update.badge, !spotlightActive {
      currentBadgeText = badge
      if let norm = cursorNormPoint, cursorLayer.opacity > 0.05 {
        updateBadge(near: pixelPoint(for: norm), animated: true)
      }
    }

    // 4. Schedule 6-second inactivity auto-fade (never auto-fade an active Stage A spotlight HOLD!)
    if !spotlightActive {
      let fadeWork = DispatchWorkItem { [weak self] in
        self?.fadeOutIdleVisuals()
      }
      inactivityFadeWorkItem = fadeWork
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.inactivityFadeSeconds, execute: fadeWork)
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

  private let activityContainer = NSView()
  private let activityStack = NSStackView()

  private var compactMini: Bool = false
  private var hoverBrakeVisible: Bool = false
  private var activityGeneration: UInt64 = 0
  private var currentActivity: [AgentActivityEntry] = []

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.masksToBounds = true

    setupHoverBrakeVisuals()
    setupActivityPill()
    clearAllImmediate()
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
  }

  // MARK: - Internal Layout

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
