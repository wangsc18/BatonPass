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
  let kind: String?
  let badge: String?
  let activity: [AgentActivityEntry]?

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
      kind: kind,
      badge: badge,
      activity: activity
    ))
  }
}

/// Host-side 100% click-through transparent visualization layer pinned above `VZVirtualMachineView`.
/// Renders a 60fps cyan Figma-style Agent cursor, fading trail dots, click expansion ripples,
/// dashed drag trajectory, auto-clamped action badge, and a compact bottom-left Live Activity Pill.
/// Never enters the guest macOS framebuffer (zero ScreenCaptureKit pollution).
final class AgentOverlayView: NSView {
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { false }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  // Visual palette (#38bdf8 cyan accent + deep-ocean glass cards)
  private static let cyanColor = NSColor(calibratedRed: 0.220, green: 0.741, blue: 0.973, alpha: 1.0) // #38bdf8
  private static let emeraldColor = NSColor(calibratedRed: 0.204, green: 0.827, blue: 0.600, alpha: 1.0) // #34d399
  private static let amberColor = NSColor(calibratedRed: 0.984, green: 0.749, blue: 0.141, alpha: 1.0) // #fbbf24
  private static let roseColor = NSColor(calibratedRed: 0.984, green: 0.443, blue: 0.522, alpha: 1.0) // #fb7185

  private static let cursorSlideDuration: CFTimeInterval = 0.16
  private static let inactivityFadeSeconds: TimeInterval = 6.0
  private static let dragFadeSeconds: TimeInterval = 1.6
  private static let maxActiveRipples = 8

  private let dragPathLayer = CAShapeLayer()
  private let dragOriginLayer = CAShapeLayer()
  private var trailLayers: [CAShapeLayer] = []
  private var activeRippleLayers: [CAShapeLayer] = []
  private let cursorLayer = CAShapeLayer()

  private let badgeContainer = NSView()
  private let badgeLabel = NSTextField(labelWithString: "")

  private let activityContainer = NSView()
  private let activityStack = NSStackView()

  private var compactMini: Bool = false
  private var overlayGeneration: UInt64 = 0
  private var cursorNormPoint: CGPoint?
  private var dragFromNormPoint: CGPoint?
  private var currentBadgeText: String?
  private var currentActivity: [AgentActivityEntry] = []

  private var inactivityFadeWorkItem: DispatchWorkItem?
  private var dragFadeWorkItem: DispatchWorkItem?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.masksToBounds = true

    setupVectorLayers()
    setupBadgeView()
    setupActivityPill()
    clearImmediate()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  private func setupVectorLayers() {
    guard let root = layer else { return }

    // 1. Drag dashed trajectory line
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
    root.addSublayer(dragPathLayer)

    // 2. Drag origin anchor ring
    let originPath = CGMutablePath()
    originPath.addEllipse(in: CGRect(x: -4, y: -4, width: 8, height: 8))
    dragOriginLayer.path = originPath
    dragOriginLayer.fillColor = Self.cyanColor.withAlphaComponent(0.28).cgColor
    dragOriginLayer.strokeColor = Self.cyanColor.cgColor
    dragOriginLayer.lineWidth = 1.5
    dragOriginLayer.opacity = 0
    root.addSublayer(dragOriginLayer)

    // 3. Three fading cyan trail dots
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
      root.addSublayer(dot)
      trailLayers.append(dot)
    }

    // 4. Figma-style cyan Agent vector arrow cursor (tip anchored exactly at (0, 0))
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
    badgeContainer.layer?.shadowOffset = CGSize(width: 0, height: -2)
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
    activityContainer.layer?.shadowOffset = CGSize(width: 0, height: -2)
    activityContainer.isHidden = true

    activityStack.orientation = .vertical
    activityStack.alignment = .leading
    activityStack.spacing = 4.0
    activityStack.translatesAutoresizingMaskIntoConstraints = false

    activityContainer.addSubview(activityStack)
    NSLayoutConstraint.activate([
      activityStack.topAnchor.constraint(equalTo: activityContainer.topAnchor, constant: 7),
      activityStack.bottomAnchor.constraint(equalTo: activityContainer.bottomAnchor, constant: -7),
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
    currentBadgeText = nil
    currentActivity = []

    CATransaction.begin()
    CATransaction.setDisableActions(true)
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

    for v in activityStack.arrangedSubviews {
      activityStack.removeArrangedSubview(v)
      v.removeFromSuperview()
    }
    activityContainer.alphaValue = 0
    activityContainer.isHidden = true
  }

  func apply(_ update: AgentOverlayUpdate) {
    if update.clear || !update.visible {
      clearImmediate()
      return
    }

    overlayGeneration &+= 1
    inactivityFadeWorkItem?.cancel()

    // 1. Update Live Activity Pill entries if supplied
    if let incomingActivity = update.activity {
      currentActivity = Array(incomingActivity.suffix(4))
      rebuildActivityPill()
    }

    // 2. Update cursor, trail, drag path, ripples & badge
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

      if let badge = update.badge {
        currentBadgeText = badge
      }
      updateBadge(near: targetPt, animated: prevPt != nil)
    } else if let badge = update.badge {
      currentBadgeText = badge
      if let norm = cursorNormPoint, cursorLayer.opacity > 0.05 {
        updateBadge(near: pixelPoint(for: norm), animated: true)
      }
    }

    // 3. Schedule 6-second inactivity auto-fade
    let fadeWork = DispatchWorkItem { [weak self] in
      self?.fadeOutIdleVisuals()
    }
    inactivityFadeWorkItem = fadeWork
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.inactivityFadeSeconds, execute: fadeWork)
  }

  override func layout() {
    super.layout()
    relayoutElements(animated: false)
  }

  // MARK: - Internal Rendering & Animations

  private func pixelPoint(for norm: CGPoint) -> CGPoint {
    let w = max(1.0, bounds.width)
    let h = max(1.0, bounds.height)
    let clampedX = min(1.0, max(0.0, norm.x))
    let clampedY = min(1.0, max(0.0, norm.y))
    return CGPoint(x: clampedX * w, y: clampedY * h)
  }

  private func relayoutElements(animated: Bool) {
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
      updateBadge(near: pt, animated: animated)
    }
    positionActivityPill()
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

    // Cap concurrent ripple layers against rapid click floods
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
    guard let text = currentBadgeText, !text.isEmpty, bounds.width >= 80, bounds.height >= 60 else {
      badgeContainer.isHidden = true
      badgeContainer.alphaValue = 0
      return
    }

    let fontSize: CGFloat = compactMini ? 10.0 : 11.0
    badgeLabel.font = NSFont.systemFont(ofSize: fontSize, weight: .medium)
    badgeLabel.stringValue = text

    let padX: CGFloat = compactMini ? 7.0 : 9.0
    let padY: CGFloat = compactMini ? 3.5 : 4.5
    let maxBadgeWidth = max(72.0, min(compactMini ? 190.0 : 250.0, bounds.width - 20.0))
    let measured = badgeLabel.sizeThatFits(NSSize(width: maxBadgeWidth - padX * 2, height: 24))
    let labelW = min(ceil(measured.width), maxBadgeWidth - padX * 2)
    let labelH = ceil(measured.height)
    let pillW = labelW + padX * 2
    let pillH = labelH + padY * 2

    badgeLabel.frame = NSRect(x: padX, y: padY, width: labelW, height: labelH)

    // Default bottom-right of cursor, auto-flip & clamp inside viewport bounds so never clipped
    let margin: CGFloat = 8.0
    var bx = cursorPt.x + 16.0
    var by = cursorPt.y + 18.0
    if bx + pillW > bounds.width - margin {
      bx = cursorPt.x - pillW - 10.0
    }
    if by + pillH > bounds.height - margin {
      by = cursorPt.y - pillH - 10.0
    }
    bx = max(margin, min(bounds.width - pillW - margin, bx))
    by = max(margin, min(bounds.height - pillH - margin, by))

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
      // Compact 1-line bar in 380x240 mini mode: prioritize hold/active, else latest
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
    guard !activityContainer.isHidden, bounds.width >= 100, bounds.height >= 60 else { return }

    let margin: CGFloat = compactMini ? 8.0 : 12.0
    let maxPillWidth = max(110.0, min(compactMini ? 280.0 : 320.0, bounds.width - margin * 2))
    activityContainer.layoutSubtreeIfNeeded()
    let fitting = activityContainer.fittingSize
    let pillW = min(maxPillWidth, max(110.0, ceil(fitting.width)))
    let pillH = min(bounds.height - margin * 2, max(26.0, ceil(fitting.height)))
    let y = max(margin, bounds.height - pillH - margin)

    activityContainer.frame = NSRect(x: margin, y: round(y), width: pillW, height: pillH)
  }

  private func fadeOutIdleVisuals() {
    let expectedGen = overlayGeneration
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.35)
    cursorLayer.opacity = 0.0
    dragPathLayer.opacity = 0.0
    dragOriginLayer.opacity = 0.0
    CATransaction.commit()

    let keepHoldPill = currentActivity.contains(where: { $0.status == .hold })

    NSAnimationContext.runAnimationGroup({ ctx in
      ctx.duration = 0.35
      badgeContainer.animator().alphaValue = 0.0
      if !keepHoldPill {
        activityContainer.animator().alphaValue = 0.0
      }
    }, completionHandler: { [weak self] in
      guard let self = self, self.overlayGeneration == expectedGen else { return }
      if self.badgeContainer.alphaValue <= 0.02 {
        self.badgeContainer.isHidden = true
      }
      if !keepHoldPill && self.activityContainer.alphaValue <= 0.02 {
        self.activityContainer.isHidden = true
      }
    })
  }
}
