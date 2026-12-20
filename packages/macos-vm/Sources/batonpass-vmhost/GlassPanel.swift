import AppKit
import Foundation
import Virtualization

enum VmWindowMode: String {
  case full
  case mini
  case hidden
}

enum VmHudAction {
  case openStudio
  case redock
  case expandFromMini
  case togglePause
  case suspend
  case humanTakeoverInput(String)
  case hoverBrake(Bool)
}

struct DockFrameState {
  let docked: Bool
  let visible: Bool
  let windowMode: VmWindowMode
  let pinned: Bool
  let miniLoupe: Bool
}

struct ElectronDipRect {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

/// Non-activating NSPanel that never steals host focus on programmatic show/update,
/// while permitting human keyboard interaction inside `VZVirtualMachineView` when explicitly clicked
/// in `full` (standalone or docked visible) mode.
final class NonActivatingVmPanel: NSPanel {
  var allowKey: Bool = true
  var onDirectMouseInput: ((NSEvent) -> Void)?
  override var canBecomeKey: Bool { allowKey }
  override var canBecomeMain: Bool { false }

  override func sendEvent(_ event: NSEvent) {
    switch event.type {
    case .leftMouseDown, .rightMouseDown, .scrollWheel:
      onDirectMouseInput?(event)
    default:
      break
    }
    super.sendEvent(event)
  }
}

/// Draggable translucent deep-ocean HUD topbar container.
/// Clicking empty background drags the VM panel without stealing focus from host apps;
/// clicking child buttons fires their target-action normally.
private final class DraggableHudBarView: NSView {
  private let blurView = NSVisualEffectView()
  private let tintView = NSView()
  private let dividerView = NSView()

  override var mouseDownCanMoveWindow: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true

    blurView.translatesAutoresizingMaskIntoConstraints = false
    blurView.material = .hudWindow
    blurView.blendingMode = .withinWindow
    blurView.state = .active
    blurView.appearance = NSAppearance(named: .darkAqua)
    addSubview(blurView)

    tintView.translatesAutoresizingMaskIntoConstraints = false
    tintView.wantsLayer = true
    tintView.layer?.backgroundColor = NSColor(
      calibratedRed: 0.055,
      green: 0.090,
      blue: 0.168,
      alpha: 0.88
    ).cgColor
    addSubview(tintView)

    dividerView.translatesAutoresizingMaskIntoConstraints = false
    dividerView.wantsLayer = true
    dividerView.layer?.backgroundColor = NSColor(
      calibratedRed: 0.58,
      green: 0.64,
      blue: 0.72,
      alpha: 0.24
    ).cgColor
    addSubview(dividerView)

    NSLayoutConstraint.activate([
      blurView.topAnchor.constraint(equalTo: topAnchor),
      blurView.leadingAnchor.constraint(equalTo: leadingAnchor),
      blurView.trailingAnchor.constraint(equalTo: trailingAnchor),
      blurView.bottomAnchor.constraint(equalTo: bottomAnchor),

      tintView.topAnchor.constraint(equalTo: topAnchor),
      tintView.leadingAnchor.constraint(equalTo: leadingAnchor),
      tintView.trailingAnchor.constraint(equalTo: trailingAnchor),
      tintView.bottomAnchor.constraint(equalTo: bottomAnchor),

      dividerView.leadingAnchor.constraint(equalTo: leadingAnchor),
      dividerView.trailingAnchor.constraint(equalTo: trailingAnchor),
      dividerView.bottomAnchor.constraint(equalTo: bottomAnchor),
      dividerView.heightAnchor.constraint(equalToConstant: 1),
    ])
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func mouseDown(with event: NSEvent) {
    window?.performDrag(with: event)
  }
}

/// Masks `VZVirtualMachineView` + `AgentOverlayView` (enabling zero-CPU 1:1 Focus Loupe panning)
/// and installs a non-activating `.activeAlways` hover tracking area for the Hover-Brake safety rail.
private final class ViewportTrackingContainerView: NSView {
  var onMouseEntered: (() -> Void)?
  var onMouseExited: (() -> Void)?
  var onLayoutChanged: (() -> Void)?
  private var trackingRef: NSTrackingArea?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = true
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let old = trackingRef {
      removeTrackingArea(old)
    }
    let area = NSTrackingArea(
      rect: .zero,
      options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingRef = area
  }

  override func mouseEntered(with event: NSEvent) {
    onMouseEntered?()
  }

  override func mouseExited(with event: NSEvent) {
    onMouseExited?()
  }

  override func layout() {
    super.layout()
    onLayoutChanged?()
  }
}

/// Compact native pill button designed for the dark translucent VM HUD topbar.
/// Refuses first responder so HUD clicks never steal keyboard focus.
private final class HudPillButton: NSButton {
  enum Style {
    case neutral
    case accentBlue
    case accentEmerald
    case accentAmber
    case muted
  }

  private var pillStyle: Style = .neutral
  private var compact: Bool = false
  private var hovered: Bool = false
  private var trackingRef: NSTrackingArea?

  override var acceptsFirstResponder: Bool { false }
  override var mouseDownCanMoveWindow: Bool { false }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    isBordered = false
    bezelStyle = .regularSquare
    setButtonType(.momentaryChange)
    refusesFirstResponder = true
    focusRingType = .none
    wantsLayer = true
    layer?.cornerRadius = 6
    layer?.borderWidth = 1
    lineBreakMode = .byTruncatingTail
    applyVisuals()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override var intrinsicContentSize: NSSize {
    let base = super.intrinsicContentSize
    let padX: CGFloat = compact ? 10 : 16
    let h: CGFloat = compact ? 20 : 24
    return NSSize(width: ceil(base.width + padX), height: h)
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let old = trackingRef {
      removeTrackingArea(old)
    }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingRef = area
  }

  override func mouseEntered(with event: NSEvent) {
    hovered = true
    applyVisuals()
  }

  override func mouseExited(with event: NSEvent) {
    hovered = false
    applyVisuals()
  }

  func configure(title: String, style: Style, compact: Bool, enabled: Bool = true, tooltip: String? = nil) {
    self.pillStyle = style
    self.compact = compact
    self.isEnabled = enabled
    self.toolTip = tooltip
    self.title = title
    applyVisuals()
    invalidateIntrinsicContentSize()
  }

  private func applyVisuals() {
    let fontSize: CGFloat = compact ? 10.5 : 11.5
    let font = NSFont.systemFont(ofSize: fontSize, weight: .medium)

    let fg: NSColor
    let bg: NSColor
    let border: NSColor

    switch pillStyle {
    case .neutral:
      fg = NSColor(calibratedRed: 0.91, green: 0.94, blue: 0.98, alpha: isEnabled ? 0.96 : 0.42)
      bg = NSColor(calibratedRed: 0.14, green: 0.20, blue: 0.32, alpha: hovered && isEnabled ? 0.92 : 0.72)
      border = NSColor(calibratedRed: 0.58, green: 0.68, blue: 0.82, alpha: hovered && isEnabled ? 0.42 : 0.24)
    case .accentBlue:
      fg = NSColor(calibratedRed: 0.75, green: 0.89, blue: 1.0, alpha: isEnabled ? 1.0 : 0.45)
      bg = NSColor(calibratedRed: 0.14, green: 0.34, blue: 0.58, alpha: hovered && isEnabled ? 0.92 : 0.72)
      border = NSColor(calibratedRed: 0.38, green: 0.70, blue: 0.98, alpha: 0.55)
    case .accentEmerald:
      fg = NSColor(calibratedRed: 0.72, green: 0.98, blue: 0.85, alpha: isEnabled ? 1.0 : 0.45)
      bg = NSColor(calibratedRed: 0.08, green: 0.36, blue: 0.26, alpha: hovered && isEnabled ? 0.92 : 0.76)
      border = NSColor(calibratedRed: 0.20, green: 0.83, blue: 0.60, alpha: 0.55)
    case .accentAmber:
      fg = NSColor(calibratedRed: 0.99, green: 0.86, blue: 0.48, alpha: isEnabled ? 1.0 : 0.45)
      bg = NSColor(calibratedRed: 0.45, green: 0.28, blue: 0.06, alpha: hovered && isEnabled ? 0.94 : 0.78)
      border = NSColor(calibratedRed: 0.96, green: 0.68, blue: 0.18, alpha: 0.64)
    case .muted:
      fg = NSColor(calibratedRed: 0.64, green: 0.72, blue: 0.82, alpha: isEnabled ? 0.85 : 0.40)
      bg = NSColor(calibratedRed: 0.11, green: 0.16, blue: 0.25, alpha: hovered && isEnabled ? 0.85 : 0.54)
      border = NSColor(calibratedRed: 0.48, green: 0.56, blue: 0.68, alpha: 0.20)
    }

    let para = NSMutableParagraphStyle()
    para.alignment = .center
    para.lineBreakMode = .byTruncatingTail

    attributedTitle = NSAttributedString(
      string: title,
      attributes: [
        .font: font,
        .foregroundColor: fg,
        .paragraphStyle: para,
      ]
    )
    layer?.backgroundColor = bg.cgColor
    layer?.borderColor = border.cgColor
  }
}

final class GlassPanelController: NSObject, NSWindowDelegate {
  private let panel: NonActivatingVmPanel
  private let vmViewportContainer = ViewportTrackingContainerView()
  private let vmView: VZVirtualMachineView
  private let overlayView = AgentOverlayView()
  private let viewportHudOverlay = ViewportHudOverlayView()
  private let hudBar = DraggableHudBarView()
  private var hudHeightConstraint: NSLayoutConstraint?

  private let statusDot = NSView()
  private let statusLabel = NSTextField(labelWithString: "启动中")
  private let folderButton = HudPillButton()
  private let pauseButton = HudPillButton()
  private let pinButton = HudPillButton()
  private let redockButton = HudPillButton()
  private let loupeButton = HudPillButton()
  private let modeButton = HudPillButton()
  private let suspendButton = HudPillButton()

  private let windowTitle: String
  private(set) var mode: VmWindowMode
  private(set) var isPinned: Bool = true
  private(set) var isDocked: Bool = false
  private(set) var isDockVisible: Bool = false
  private(set) var isHumanControl: Bool = false
  private(set) var isMiniLoupe: Bool = false
  private var humanControlManaged: Bool = false
  private var isHoverBrakeActive: Bool = false
  private var isSpotlightHold: Bool = false
  private var hoverExitDebounceWork: DispatchWorkItem?
  private var guestLogicalSize: CGSize = CGSize(width: 1440, height: 900)
  private var loupeFocusNorm: CGPoint = CGPoint(x: 0.5, y: 0.5)
  private var wasDockedBeforeMini: Bool = false
  private var isBorderlessChrome: Bool = false
  private var lastDockedCocoaRect: NSRect?
  private var vmState: String = "starting"
  private var activeFolderCount: Int = 0
  private var pendingChangeCount: Int = 0
  private var savedFullFrame: NSRect

  private let onWindowModeChanged: (VmWindowMode, Bool) -> Void
  private let onPinChanged: (Bool) -> Void
  private let onHumanControlChanged: (Bool) -> Void
  private let onMiniLoupeChanged: (Bool) -> Void
  private let onHudAction: (VmHudAction) -> Void

  private static let fullHudHeight: CGFloat = 36
  private static let miniHudHeight: CGFloat = 28
  private static let miniWidth: CGFloat = 380
  private static let miniHeight: CGFloat = 240
  private static let miniLoupeHeight: CGFloat = 156
  private static let miniMargin: CGFloat = 18
  private static let hoverExitDebounceSeconds: TimeInterval = 0.50
  private static let loupePanDuration: TimeInterval = 0.18

  static let minDockWidth: Double = 160
  static let minDockHeight: Double = 120
  static let maxDockDimension: Double = 16_384
  static let maxCoordMagnitude: Double = 65_536

  /// Pure coordinate transform: Electron DIP (primary display top-left origin, +Y downward)
  /// -> AppKit `NSRect` (primary display bottom-left origin, +Y upward).
  static func electronDipToCocoaRect(
    _ dip: ElectronDipRect,
    primaryScreenHeight: CGFloat
  ) -> NSRect? {
    guard dip.x.isFinite, dip.y.isFinite, dip.width.isFinite, dip.height.isFinite else {
      return nil
    }
    guard primaryScreenHeight.isFinite, primaryScreenHeight > 0 else {
      return nil
    }
    guard abs(dip.x) <= maxCoordMagnitude, abs(dip.y) <= maxCoordMagnitude else {
      return nil
    }
    guard dip.width >= minDockWidth, dip.width <= maxDockDimension,
          dip.height >= minDockHeight, dip.height <= maxDockDimension
    else {
      return nil
    }
    let cocoaY = Double(primaryScreenHeight) - (dip.y + dip.height)
    return NSRect(
      x: round(dip.x),
      y: round(cocoaY),
      width: round(dip.width),
      height: round(dip.height)
    )
  }

  /// Level 4 (`floating + 1`) sits strictly above Electron Glass Window (`floating = 3`)
  /// and strictly below VM Studio (`modal-panel = 8`).
  private static var dockedPinnedWindowLevel: NSWindow.Level {
    NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue + 1)
  }

  private static func primaryDisplayHeight() -> CGFloat {
    return NSScreen.screens.first?.frame.height ?? NSScreen.main?.frame.height ?? 900
  }

  init(
    title: String,
    initialMode: VmWindowMode,
    initialFolderCount: Int = 0,
    onWindowModeChanged: @escaping (VmWindowMode, Bool) -> Void,
    onPinChanged: @escaping (Bool) -> Void,
    onHumanControlChanged: @escaping (Bool) -> Void,
    onMiniLoupeChanged: @escaping (Bool) -> Void = { _ in },
    onHudAction: @escaping (VmHudAction) -> Void
  ) {
    self.windowTitle = title
    self.mode = initialMode
    self.activeFolderCount = max(0, initialFolderCount)
    self.onWindowModeChanged = onWindowModeChanged
    self.onPinChanged = onPinChanged
    self.onHumanControlChanged = onHumanControlChanged
    self.onMiniLoupeChanged = onMiniLoupeChanged
    self.onHudAction = onHudAction

    let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 80, y: 80, width: 1440, height: 900)
    let defaultW: CGFloat = min(1200, max(900, visible.width * 0.72))
    let defaultH: CGFloat = min(780, max(600, visible.height * 0.78))
    let startX = round(visible.maxX - defaultW - 24)
    let startY = round(visible.midY - defaultH / 2)
    let initialFrame = NSRect(x: startX, y: startY, width: defaultW, height: defaultH)
    self.savedFullFrame = initialFrame

    self.panel = NonActivatingVmPanel(
      contentRect: initialFrame,
      styleMask: [.nonactivatingPanel, .titled, .closable, .resizable, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    self.vmView = VZVirtualMachineView(frame: NSRect(origin: .zero, size: initialFrame.size))

    super.init()

    panel.title = title
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.appearance = NSAppearance(named: .darkAqua)
    panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
    panel.standardWindowButton(.zoomButton)?.isHidden = true
    panel.isMovableByWindowBackground = false
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.becomesKeyOnlyIfNeeded = true
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.minSize = NSSize(width: 160, height: 120)
    panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
    panel.delegate = self
    panel.onDirectMouseInput = { [weak self] event in
      self?.handleDirectMouseInput(event)
    }

    vmView.translatesAutoresizingMaskIntoConstraints = true
    vmView.capturesSystemKeys = false
    if #available(macOS 14.0, *) {
      vmView.automaticallyReconfiguresDisplay = true
    }

    overlayView.translatesAutoresizingMaskIntoConstraints = true
    overlayView.onInactivityFade = { [weak self] in
      self?.viewportHudOverlay.fadeOutActivityIfNotHeld()
    }

    vmViewportContainer.onMouseEntered = { [weak self] in
      self?.handleViewportMouseEntered()
    }
    vmViewportContainer.onMouseExited = { [weak self] in
      self?.handleViewportMouseExited()
    }
    vmViewportContainer.onLayoutChanged = { [weak self] in
      self?.layoutViewportContent(animated: false)
    }

    setupHudBar()

    if let contentView = panel.contentView {
      hudBar.translatesAutoresizingMaskIntoConstraints = false
      vmViewportContainer.translatesAutoresizingMaskIntoConstraints = false
      viewportHudOverlay.translatesAutoresizingMaskIntoConstraints = false

      contentView.addSubview(hudBar)
      contentView.addSubview(vmViewportContainer)

      vmViewportContainer.addSubview(vmView)
      vmViewportContainer.addSubview(overlayView)
      vmViewportContainer.addSubview(viewportHudOverlay)

      let hudHeight = hudBar.heightAnchor.constraint(equalToConstant: Self.fullHudHeight)
      self.hudHeightConstraint = hudHeight

      NSLayoutConstraint.activate([
        hudBar.topAnchor.constraint(equalTo: contentView.topAnchor),
        hudBar.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
        hudBar.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        hudHeight,

        vmViewportContainer.topAnchor.constraint(equalTo: hudBar.bottomAnchor),
        vmViewportContainer.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
        vmViewportContainer.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        vmViewportContainer.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

        viewportHudOverlay.topAnchor.constraint(equalTo: vmViewportContainer.topAnchor),
        viewportHudOverlay.leadingAnchor.constraint(equalTo: vmViewportContainer.leadingAnchor),
        viewportHudOverlay.trailingAnchor.constraint(equalTo: vmViewportContainer.trailingAnchor),
        viewportHudOverlay.bottomAnchor.constraint(equalTo: vmViewportContainer.bottomAnchor),
      ])
    }

    refreshHudControls()
    applyMode(initialMode, notify: false)
  }

  private func setupHudBar() {
    statusDot.translatesAutoresizingMaskIntoConstraints = false
    statusDot.wantsLayer = true
    statusDot.layer?.cornerRadius = 3.5

    statusLabel.translatesAutoresizingMaskIntoConstraints = false
    statusLabel.isEditable = false
    statusLabel.isSelectable = false
    statusLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
    statusLabel.textColor = NSColor(calibratedRed: 0.90, green: 0.94, blue: 0.99, alpha: 0.95)
    statusLabel.setContentCompressionResistancePriority(.required, for: .horizontal)

    let statusStack = NSStackView(views: [statusDot, statusLabel])
    statusStack.orientation = .horizontal
    statusStack.alignment = .centerY
    statusStack.spacing = 6
    statusStack.translatesAutoresizingMaskIntoConstraints = false

    folderButton.target = self
    folderButton.action = #selector(handleFolderClick)
    folderButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let leftStack = NSStackView(views: [statusStack, folderButton])
    leftStack.orientation = .horizontal
    leftStack.alignment = .centerY
    leftStack.spacing = 8
    leftStack.translatesAutoresizingMaskIntoConstraints = false

    pauseButton.target = self
    pauseButton.action = #selector(handlePauseToggleClick)
    pinButton.target = self
    pinButton.action = #selector(handlePinToggleClick)
    redockButton.target = self
    redockButton.action = #selector(handleRedockClick)
    loupeButton.target = self
    loupeButton.action = #selector(handleLoupeToggleClick)
    modeButton.target = self
    modeButton.action = #selector(handleModeToggleClick)
    suspendButton.target = self
    suspendButton.action = #selector(handleSuspendClick)

    for btn in [pauseButton, pinButton, redockButton, loupeButton, modeButton, suspendButton] {
      btn.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    let rightStack = NSStackView(views: [pauseButton, pinButton, redockButton, loupeButton, modeButton, suspendButton])
    rightStack.orientation = .horizontal
    rightStack.alignment = .centerY
    rightStack.spacing = 6
    rightStack.translatesAutoresizingMaskIntoConstraints = false

    hudBar.addSubview(leftStack)
    hudBar.addSubview(rightStack)

    NSLayoutConstraint.activate([
      statusDot.widthAnchor.constraint(equalToConstant: 7),
      statusDot.heightAnchor.constraint(equalToConstant: 7),

      // Leave 34pt on the leading edge for macOS's red close dot so traffic lights never overlap HUD
      leftStack.leadingAnchor.constraint(equalTo: hudBar.leadingAnchor, constant: 34),
      leftStack.centerYAnchor.constraint(equalTo: hudBar.centerYAnchor),
      leftStack.trailingAnchor.constraint(lessThanOrEqualTo: rightStack.leadingAnchor, constant: -8),

      rightStack.trailingAnchor.constraint(equalTo: hudBar.trailingAnchor, constant: -10),
      rightStack.centerYAnchor.constraint(equalTo: hudBar.centerYAnchor),
    ])
  }

  func attachVirtualMachine(_ vm: VZVirtualMachine) {
    DispatchQueue.main.async {
      self.vmView.virtualMachine = vm
    }
  }

  func setWindowMode(_ next: VmWindowMode) -> DockFrameState {
    var result = DockFrameState(docked: false, visible: false, windowMode: next, pinned: true, miniLoupe: false)
    runOnMainSync {
      self.applyMode(next, notify: true)
      result = DockFrameState(
        docked: self.isDocked,
        visible: self.isDocked ? self.isDockVisible : (self.mode != .hidden),
        windowMode: self.mode,
        pinned: self.isPinned,
        miniLoupe: self.isMiniLoupe
      )
    }
    return result
  }

  func reveal() -> DockFrameState {
    var result = DockFrameState(docked: false, visible: true, windowMode: .full, pinned: true, miniLoupe: false)
    runOnMainSync {
      if self.isDocked {
        self.applyDockedVisibility(visible: true, cocoaRect: self.lastDockedCocoaRect)
        self.onWindowModeChanged(.full, true)
      } else {
        self.applyMode(.full, notify: true)
      }
      result = DockFrameState(
        docked: self.isDocked,
        visible: self.isDocked ? self.isDockVisible : (self.mode != .hidden),
        windowMode: self.mode,
        pinned: self.isPinned,
        miniLoupe: self.isMiniLoupe
      )
    }
    return result
  }

  func setPinned(_ pinned: Bool, notify: Bool) {
    runOnMainSync {
      self.applyPinned(pinned, notify: notify)
    }
  }

  /// Toggles 1:1 Dynamic Focus Loupe strip (`380×156`) vs Overview (`380×240`) in `mini` mode.
  func setMiniLoupe(_ enabled: Bool, notify: Bool) -> DockFrameState {
    var result = DockFrameState(docked: false, visible: false, windowMode: .full, pinned: true, miniLoupe: enabled)
    runOnMainSync {
      self.applyMiniLoupeOnMain(enabled, notify: notify)
      result = DockFrameState(
        docked: self.isDocked,
        visible: self.isDocked ? self.isDockVisible : (self.mode != .hidden),
        windowMode: self.mode,
        pinned: self.isPinned,
        miniLoupe: self.isMiniLoupe
      )
    }
    return result
  }

  func updateGuestDisplaySize(_ size: CGSize) {
    guard size.width >= 320, size.height >= 240, size.width.isFinite, size.height.isFinite else {
      return
    }
    DispatchQueue.main.async {
      self.guestLogicalSize = size
      if self.mode == .mini && self.isMiniLoupe {
        self.layoutViewportContent(animated: false)
      }
    }
  }

  /// Toggles explicit Human Takeover (`active == true`) vs Agent Handback (`active == false`).
  /// Never calls `orderOut` or hides the panel on handback — zero visual flicker.
  @discardableResult
  func setHumanControl(_ active: Bool, notify: Bool) -> Bool {
    var effective = false
    runOnMainSync {
      self.humanControlManaged = true
      effective = self.applyHumanControlOnMain(active, notify: notify)
    }
    return effective
  }

  /// Async reset safe to call from `vmQueue` without ever nesting `vmQueue -> main.sync`.
  func resetHumanControlAsync() {
    DispatchQueue.main.async {
      _ = self.applyHumanControlOnMain(false, notify: false)
    }
  }

  /// Renders or clears the host-side Agent cursor/activity/spotlight visualization overlay.
  /// Always enforces privacy: refuses/clears overlay whenever human control is active,
  /// the VM is not running, or the panel is hidden.
  func applyAgentOverlay(_ update: AgentOverlayUpdate) -> Bool {
    var displayed = false
    runOnMainSync {
      let currentlyVisible = self.isDocked ? self.isDockVisible : (self.mode != .hidden)
      if update.clear || !update.visible {
        self.isSpotlightHold = false
        self.overlayView.clearImmediate()
        self.viewportHudOverlay.clearActivityImmediate()
        if update.hoverBrake == false {
          self.clearHoverBrakeOnMain(emitIfChanged: false)
        }
        displayed = false
        return
      }
      if self.isHumanControl || !currentlyVisible || self.vmState != "running" {
        self.isSpotlightHold = false
        self.clearHoverBrakeOnMain(emitIfChanged: false)
        self.overlayView.clearImmediate()
        self.viewportHudOverlay.clearAllImmediate()
        displayed = false
        return
      }

      self.isSpotlightHold = update.spotlight
      if self.isSpotlightHold {
        self.clearHoverBrakeOnMain(emitIfChanged: true)
      } else if let explicitBrake = update.hoverBrake {
        if explicitBrake && self.mode != .mini {
          self.viewportHudOverlay.setHoverBrake(true)
        } else {
          self.clearHoverBrakeOnMain(emitIfChanged: false)
        }
      }

      if let incomingActivity = update.activity {
        self.viewportHudOverlay.setCompactMini(self.mode == .mini)
        self.viewportHudOverlay.updateActivity(incomingActivity)
      }

      self.overlayView.setCompactMini(self.mode == .mini)
      if let focus = update.focusNormPoint {
        self.loupeFocusNorm = focus
        if self.mode == .mini && self.isMiniLoupe {
          self.layoutViewportContent(animated: true)
        }
      }
      self.overlayView.apply(update)
      displayed = true
    }
    return displayed
  }

  /// Async overlay clear safe to call from `vmQueue` without ever nesting `vmQueue -> main.sync`.
  func clearAgentOverlayAsync() {
    DispatchQueue.main.async {
      self.isSpotlightHold = false
      self.clearHoverBrakeOnMain(emitIfChanged: true)
      self.overlayView.clearImmediate()
      self.viewportHudOverlay.clearAllImmediate()
    }
  }

  // MARK: - Hover-Brake Safety Rail (Zero Focus Steal)

  private func handleViewportMouseEntered() {
    hoverExitDebounceWork?.cancel()
    hoverExitDebounceWork = nil

    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    guard currentlyVisible,
          mode != .mini,
          vmState == "running",
          !isHumanControl,
          !isSpotlightHold,
          panel.alphaValue > 0.01,
          !panel.ignoresMouseEvents
    else {
      return
    }

    if !isHoverBrakeActive {
      isHoverBrakeActive = true
      viewportHudOverlay.setHoverBrake(true)
      onHudAction(.hoverBrake(true))
    }
  }

  private func handleViewportMouseExited() {
    guard isHoverBrakeActive else { return }
    hoverExitDebounceWork?.cancel()

    let work = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      self.hoverExitDebounceWork = nil
      guard self.isHoverBrakeActive else { return }
      self.isHoverBrakeActive = false
      self.viewportHudOverlay.setHoverBrake(false)
      self.onHudAction(.hoverBrake(false))
    }
    hoverExitDebounceWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.hoverExitDebounceSeconds, execute: work)
  }

  private func clearHoverBrakeOnMain(emitIfChanged: Bool) {
    hoverExitDebounceWork?.cancel()
    hoverExitDebounceWork = nil
    let wasActive = isHoverBrakeActive
    isHoverBrakeActive = false
    viewportHudOverlay.setHoverBrake(false)
    if emitIfChanged && wasActive {
      onHudAction(.hoverBrake(false))
    }
  }

  // MARK: - 1:1 Dynamic Focus Loupe Layout (Direction 4)

  private func applyMiniLoupeOnMain(_ enabled: Bool, notify: Bool) {
    let changed = (isMiniLoupe != enabled)
    isMiniLoupe = enabled

    if mode == .mini {
      let targetH: CGFloat = isMiniLoupe ? Self.miniLoupeHeight : Self.miniHeight
      let screenFrame = (panel.screen ?? NSScreen.main)?.visibleFrame
        ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
      let cur = panel.frame
      let newX = round(max(screenFrame.minX, min(screenFrame.maxX - Self.miniWidth, cur.origin.x)))
      let anchoredY = cur.maxY - targetH
      let newY = round(max(screenFrame.minY, min(screenFrame.maxY - targetH, anchoredY)))
      let nextRect = NSRect(x: newX, y: newY, width: Self.miniWidth, height: targetH)
      panel.setFrame(nextRect, display: true, animate: false)
      layoutViewportContent(animated: false)
    }

    refreshHudControls()
    if notify && changed {
      onMiniLoupeChanged(isMiniLoupe)
    }
  }

  private func layoutViewportContent(animated: Bool) {
    let clip = vmViewportContainer.bounds
    guard clip.width >= 10, clip.height >= 10 else { return }

    if mode == .mini && isMiniLoupe {
      let fullW = max(clip.width, min(3840.0, max(960.0, guestLogicalSize.width)))
      let fullH = max(clip.height, min(2400.0, max(600.0, guestLogicalSize.height)))

      // Convert top-left normalized (nx, ny) -> AppKit bottom-left container origin
      let targetX = min(1.0, max(0.0, loupeFocusNorm.x)) * fullW
      let targetFromBottom = (1.0 - min(1.0, max(0.0, loupeFocusNorm.y))) * fullH

      let rawOriginX = (clip.width * 0.5) - targetX
      let rawOriginY = (clip.height * 0.5) - targetFromBottom
      let originX = round(max(clip.width - fullW, min(0.0, rawOriginX)))
      let originY = round(max(clip.height - fullH, min(0.0, rawOriginY)))

      let targetFrame = NSRect(x: originX, y: originY, width: round(fullW), height: round(fullH))
      let visX = -originX
      let visY = (fullH - clip.height) + originY
      overlayView.visibleViewportRect = NSRect(x: visX, y: visY, width: clip.width, height: clip.height)

      if animated && vmView.frame.size == targetFrame.size {
        NSAnimationContext.runAnimationGroup { ctx in
          ctx.duration = Self.loupePanDuration
          ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
          vmView.animator().frame = targetFrame
          overlayView.animator().frame = targetFrame
        }
      } else {
        vmView.frame = targetFrame
        overlayView.frame = targetFrame
      }
    } else {
      overlayView.visibleViewportRect = nil
      if vmView.frame != clip {
        vmView.frame = clip
      }
      if overlayView.frame != clip {
        overlayView.frame = clip
      }
    }
  }

  /// Synchronous click-through-the-glass takeover invoked from `NonActivatingVmPanel.sendEvent(_:)`
  /// BEFORE `super.sendEvent(event)` so the very first click/scroll lands inside the guest macOS
  /// with zero dropped input while immediately revoking Agent visibility and notifying Electron.
  private func handleDirectMouseInput(_ event: NSEvent) {
    // Ignore residual macOS trackpad inertial momentum after human fingers lifted
    if event.type == .scrollWheel && !event.momentumPhase.isEmpty {
      return
    }
    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    guard currentlyVisible,
          mode != .mini,
          vmState == "running",
          !isHumanControl,
          panel.alphaValue > 0.01,
          !panel.ignoresMouseEvents
    else {
      return
    }

    // Never intercept clicks/scrolls targeting the native HUD topbar buttons or drag chrome
    if !hudBar.isHidden {
      let hudPt = hudBar.convert(event.locationInWindow, from: nil)
      if hudBar.bounds.contains(hudPt) {
        return
      }
    }

    // Trigger ONLY when the pointer lands strictly inside the visible VM framebuffer viewport
    let viewportPt = vmViewportContainer.convert(event.locationInWindow, from: nil)
    guard vmViewportContainer.bounds.contains(viewportPt) else {
      return
    }
    let vmPt = vmView.convert(event.locationInWindow, from: nil)
    guard vmView.bounds.contains(vmPt) else {
      return
    }

    let trigger = (event.type == .scrollWheel) ? "wheel" : "pointer"
    humanControlManaged = true
    isHumanControl = true
    isSpotlightHold = false
    clearHoverBrakeOnMain(emitIfChanged: true)
    overlayView.clearImmediate()
    viewportHudOverlay.clearAllImmediate()
    panel.allowKey = true
    vmView.capturesSystemKeys = true
    panel.orderFrontRegardless()
    panel.makeKey()
    panel.makeFirstResponder(vmView)
    refreshHudControls()
    onHumanControlChanged(true)
    onHudAction(.humanTakeoverInput(trigger))
  }

  private func applyHumanControlOnMain(_ active: Bool, notify: Bool) -> Bool {
    let currentlyVisible = self.isDocked ? self.isDockVisible : (self.mode != .hidden)
    let nextActive = active && currentlyVisible && self.mode != .mini
    let changed = (self.isHumanControl != nextActive)
    self.isHumanControl = nextActive

    if nextActive {
      self.isSpotlightHold = false
      self.clearHoverBrakeOnMain(emitIfChanged: true)
      self.overlayView.clearImmediate()
      self.viewportHudOverlay.clearAllImmediate()
      self.panel.allowKey = true
      self.vmView.capturesSystemKeys = true
      self.panel.orderFrontRegardless()
      self.panel.makeKey()
      self.panel.makeFirstResponder(self.vmView)
    } else {
      self.vmView.capturesSystemKeys = false
      self.panel.allowKey = false
      self.panel.resignKey()
    }

    self.refreshHudControls()
    if notify && changed {
      self.onHumanControlChanged(nextActive)
    }
    return nextActive
  }

  func applyDockFrame(
    docked: Bool,
    visible: Bool,
    dipRect: ElectronDipRect?,
    pinnedOnTop: Bool?
  ) -> DockFrameState {
    var result = DockFrameState(docked: false, visible: false, windowMode: .full, pinned: true, miniLoupe: false)
    runOnMainSync {
      if let pinned = pinnedOnTop {
        self.isPinned = pinned
      }

      if docked {
        let cocoaRect: NSRect?
        if let dip = dipRect {
          cocoaRect = Self.electronDipToCocoaRect(dip, primaryScreenHeight: Self.primaryDisplayHeight())
        } else {
          cocoaRect = self.lastDockedCocoaRect
        }
        if let validRect = cocoaRect {
          self.lastDockedCocoaRect = validRect
        }
        if !self.isDocked && self.mode == .full && !self.isBorderlessChrome && self.panel.frame.width >= 600 {
          self.savedFullFrame = self.panel.frame
        }

        self.isDocked = true
        self.wasDockedBeforeMini = true
        self.applyDockedVisibility(visible: visible, cocoaRect: cocoaRect)
        result = DockFrameState(
          docked: true,
          visible: self.isDockVisible,
          windowMode: self.mode,
          pinned: self.isPinned,
          miniLoupe: self.isMiniLoupe
        )
      } else {
        // Undock back to standalone floating panel with native HUD topbar & shadow
        self.isDocked = false
        self.isDockVisible = false
        self.wasDockedBeforeMini = false

        if let dip = dipRect,
           let baseCocoa = Self.electronDipToCocoaRect(dip, primaryScreenHeight: Self.primaryDisplayHeight())
        {
          // Expand slightly vertically by 36pt HUD height so VM content stays aligned when popping out
          self.savedFullFrame = NSRect(
            x: baseCocoa.origin.x,
            y: baseCocoa.origin.y,
            width: max(640, baseCocoa.width),
            height: max(420, baseCocoa.height + Self.fullHudHeight)
          )
        }

        let targetMode: VmWindowMode = visible ? .full : .hidden
        self.applyMode(targetMode, notify: false)
        result = DockFrameState(
          docked: false,
          visible: targetMode != .hidden,
          windowMode: self.mode,
          pinned: self.isPinned,
          miniLoupe: self.isMiniLoupe
        )
      }
    }
    return result
  }

  func updateState(_ nextState: String) {
    DispatchQueue.main.async {
      self.vmState = nextState
      if nextState != "running" {
        self.isSpotlightHold = false
        self.clearHoverBrakeOnMain(emitIfChanged: true)
        self.overlayView.clearImmediate()
        self.viewportHudOverlay.clearAllImmediate()
      }
      self.refreshHudControls()
    }
  }

  func updateHud(activeFolderCount: Int, pendingChangeCount: Int) {
    DispatchQueue.main.async {
      self.activeFolderCount = max(0, activeFolderCount)
      self.pendingChangeCount = max(0, pendingChangeCount)
      self.refreshHudControls()
    }
  }

  func closePanel() {
    runOnMainSync {
      self.isSpotlightHold = false
      self.clearHoverBrakeOnMain(emitIfChanged: false)
      self.overlayView.clearImmediate()
      self.viewportHudOverlay.clearAllImmediate()
      self.panel.orderOut(nil)
      self.panel.close()
    }
  }

  private func runOnMainSync(_ work: () -> Void) {
    if Thread.isMainThread {
      work()
    } else {
      DispatchQueue.main.sync(execute: work)
    }
  }

  private func setBorderlessChrome(_ borderless: Bool, resizable: Bool) {
    if borderless {
      if !isBorderlessChrome {
        panel.styleMask = [.nonactivatingPanel, .borderless]
        panel.minSize = NSSize(width: 160, height: 120)
        panel.hasShadow = false
        hudBar.isHidden = true
        hudHeightConstraint?.constant = 0
        isBorderlessChrome = true
      }
    } else {
      let desiredMask: NSWindow.StyleMask = resizable
        ? [.nonactivatingPanel, .titled, .closable, .resizable, .fullSizeContentView]
        : [.nonactivatingPanel, .titled, .closable, .fullSizeContentView]
      let desiredMinSize = resizable
        ? NSSize(width: 360, height: 220)
        : NSSize(width: 360, height: 140)
      if isBorderlessChrome || panel.styleMask != desiredMask {
        panel.styleMask = desiredMask
        panel.minSize = desiredMinSize
        panel.title = windowTitle
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.standardWindowButton(.closeButton)?.isHidden = false
        panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
        panel.standardWindowButton(.zoomButton)?.isHidden = true
        panel.hasShadow = true
        isBorderlessChrome = false
      } else {
        panel.minSize = desiredMinSize
      }
      hudBar.isHidden = false
      hudHeightConstraint?.constant = (mode == .mini) ? Self.miniHudHeight : Self.fullHudHeight
    }
  }

  private func applyDockedVisibility(visible: Bool, cocoaRect: NSRect?) {
    setBorderlessChrome(true, resizable: false)

    if visible {
      isDockVisible = true
      mode = .full
      overlayView.setCompactMini(false)
      viewportHudOverlay.setCompactMini(false)
      if let rect = cocoaRect, panel.frame != rect {
        panel.setFrame(rect, display: true, animate: false)
      }
      layoutViewportContent(animated: false)
      if #available(macOS 14.0, *) {
        vmView.automaticallyReconfiguresDisplay = true
      }
      panel.allowKey = isHumanControl
      vmView.capturesSystemKeys = isHumanControl
      panel.ignoresMouseEvents = false
      panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
      let desiredLevel = isPinned ? Self.dockedPinnedWindowLevel : .normal
      if panel.level != desiredLevel {
        panel.level = desiredLevel
      }
      if panel.alphaValue != 1.0 {
        panel.alphaValue = 1.0
      }
      panel.orderFrontRegardless()
    } else {
      // Invisible background parking while docked (e.g. Web tab active or main window hidden):
      // keeps macOS guest rendering & executing with zero freeze and zero click/focus interference.
      isDockVisible = false
      mode = .hidden
      isSpotlightHold = false
      clearHoverBrakeOnMain(emitIfChanged: true)
      overlayView.clearImmediate()
      viewportHudOverlay.clearAllImmediate()
      if let rect = cocoaRect, panel.frame != rect {
        panel.setFrame(rect, display: false, animate: false)
      }
      _ = applyHumanControlOnMain(false, notify: true)
      panel.ignoresMouseEvents = true
      panel.level = .normal
      panel.alphaValue = 0.0
      panel.orderFrontRegardless()
    }
  }

  private func applyPinned(_ pinned: Bool, notify: Bool) {
    isPinned = pinned
    if isDocked {
      panel.level = isDockVisible ? (isPinned ? Self.dockedPinnedWindowLevel : .normal) : .normal
      if isDockVisible {
        panel.orderFrontRegardless()
      }
    } else if mode != .hidden {
      panel.level = isPinned ? .floating : .normal
    } else {
      panel.level = .normal
    }
    refreshHudControls()
    if notify {
      onPinChanged(pinned)
    }
  }

  private func applyMode(_ next: VmWindowMode, notify: Bool) {
    if !isDocked && mode == .full && next != .full && panel.frame.width >= 600 {
      savedFullFrame = panel.frame
    }

    switch next {
    case .full:
      if isDocked {
        applyDockedVisibility(visible: true, cocoaRect: lastDockedCocoaRect)
      } else {
        mode = .full
        setBorderlessChrome(false, resizable: true)
        overlayView.setCompactMini(false)
        viewportHudOverlay.setCompactMini(false)
        panel.allowKey = humanControlManaged ? isHumanControl : true
        vmView.capturesSystemKeys = isHumanControl
        panel.ignoresMouseEvents = false
        panel.level = isPinned ? .floating : .normal
        panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
        panel.setFrame(savedFullFrame, display: true, animate: false)
        layoutViewportContent(animated: false)
        if #available(macOS 14.0, *) {
          vmView.automaticallyReconfiguresDisplay = true
        }
        panel.alphaValue = 1.0
        panel.orderFrontRegardless()
      }

    case .mini:
      if isDocked {
        wasDockedBeforeMini = true
        isDocked = false
        isDockVisible = false
      }
      // Disable guest display auto-reconfiguration BEFORE shrinking to mini so guest resolution never thrashes
      if #available(macOS 14.0, *) {
        vmView.automaticallyReconfiguresDisplay = false
      }
      mode = .mini
      clearHoverBrakeOnMain(emitIfChanged: true)
      setBorderlessChrome(false, resizable: false)
      overlayView.setCompactMini(true)
      viewportHudOverlay.setCompactMini(true)
      let screenFrame = (panel.screen ?? NSScreen.main)?.visibleFrame
        ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
      let targetMiniH: CGFloat = isMiniLoupe ? Self.miniLoupeHeight : Self.miniHeight
      let x = round(max(screenFrame.minX, screenFrame.maxX - Self.miniWidth - Self.miniMargin))
      let y = round(max(screenFrame.minY, screenFrame.maxY - targetMiniH - Self.miniMargin))
      let miniRect = NSRect(x: x, y: y, width: Self.miniWidth, height: targetMiniH)
      _ = applyHumanControlOnMain(false, notify: true)
      panel.ignoresMouseEvents = false
      panel.level = isPinned ? .floating : .normal
      panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
      panel.setFrame(miniRect, display: true, animate: false)
      layoutViewportContent(animated: false)
      panel.alphaValue = 1.0
      panel.orderFrontRegardless()

    case .hidden:
      if isDocked {
        applyDockedVisibility(visible: false, cocoaRect: lastDockedCocoaRect)
      } else {
        // Invisible background parking: keeps VM display active & unthrottled without stealing clicks or focus
        mode = .hidden
        isSpotlightHold = false
        clearHoverBrakeOnMain(emitIfChanged: true)
        overlayView.clearImmediate()
        viewportHudOverlay.clearAllImmediate()
        _ = applyHumanControlOnMain(false, notify: true)
        panel.ignoresMouseEvents = true
        panel.level = .normal
        panel.alphaValue = 0.0
        panel.orderFrontRegardless()
      }
    }

    if !isBorderlessChrome {
      panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
      panel.standardWindowButton(.zoomButton)?.isHidden = true
    }
    refreshHudControls()
    if notify {
      onWindowModeChanged(mode, isDocked)
    }
  }

  private func refreshHudControls() {
    let isMini = (mode == .mini)
    statusLabel.font = NSFont.systemFont(ofSize: isMini ? 10.5 : 11.5, weight: .semibold)

    // 1. Status dot + label (cyan ● 运行中 vs amber ○ 人类接管)
    switch vmState {
    case "running":
      if isHumanControl {
        statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.75, blue: 0.14, alpha: 1.0).cgColor
        statusLabel.stringValue = isMini ? "接管" : "○ 人类接管"
      } else {
        statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0).cgColor
        statusLabel.stringValue = isMini ? "运行" : "● 运行中"
      }
    case "paused":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.75, blue: 0.14, alpha: 1.0).cgColor
      if isHumanControl {
        statusLabel.stringValue = isMini ? "接管" : "○ 人类接管"
      } else {
        statusLabel.stringValue = isMini ? "冻结" : "⏸ 已冻结"
      }
    case "suspending":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.65, green: 0.55, blue: 0.98, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "挂起" : "💤 挂起中"
    case "starting":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "启动" : "启动中"
    case "suspended":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 1.0).cgColor
      statusLabel.stringValue = "已挂起"
    case "error":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.44, blue: 0.52, alpha: 1.0).cgColor
      statusLabel.stringValue = "异常"
    default:
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 1.0).cgColor
      statusLabel.stringValue = "已停止"
    }

    // 2. Folder button (+ amber pending change badge)
    let hasChanges = pendingChangeCount > 0
    let folderTitle: String
    if isMini {
      folderTitle = hasChanges ? "📁 \(activeFolderCount) · \(pendingChangeCount)⚡" : "📁 \(activeFolderCount)"
    } else {
      folderTitle = hasChanges
        ? "📁 文件夹 (\(activeFolderCount)) · \(pendingChangeCount) 处改动"
        : "📁 文件夹 (\(activeFolderCount))"
    }
    folderButton.configure(
      title: folderTitle,
      style: hasChanges ? .accentAmber : .neutral,
      compact: isMini,
      enabled: true,
      tooltip: hasChanges
        ? "打开隔离 macOS 控制台查看 \(pendingChangeCount) 处共享文件夹改动"
        : "打开隔离 macOS 控制台管理共享文件夹"
    )

    // 3. Pause / Resume button
    let canTogglePause = (vmState == "running" || vmState == "paused")
    if vmState == "paused" {
      pauseButton.configure(
        title: isMini ? "▶" : "▶ 恢复",
        style: .accentEmerald,
        compact: isMini,
        enabled: canTogglePause,
        tooltip: "恢复隔离 macOS 运行"
      )
    } else {
      pauseButton.configure(
        title: isMini ? "⏸" : "⏸ 冻结",
        style: .neutral,
        compact: isMini,
        enabled: canTogglePause,
        tooltip: "冻结虚拟机 CPU（随时一键恢复）"
      )
    }

    // 4. Pin toggle button
    pinButton.configure(
      title: "📌",
      style: isPinned ? .accentBlue : .muted,
      compact: isMini,
      enabled: true,
      tooltip: isPinned ? "已置顶（点击取消置顶）" : "未置顶（点击恢复置顶）"
    )

    // 5. Redock button (shown ONLY in standalone full window when undocked)
    let showRedock = (!isDocked && mode == .full)
    redockButton.isHidden = !showRedock
    if showRedock {
      redockButton.configure(
        title: "↙ 贴回主窗",
        style: .accentBlue,
        compact: false,
        enabled: true,
        tooltip: "将虚拟 macOS 重新贴合回 BatonPass 主玻璃窗的 🖥 macOS 标签页"
      )
    }

    // 5b. 1:1 Dynamic Focus Loupe toggle button (shown ONLY in mini mode 28px HUD topbar)
    loupeButton.isHidden = !isMini
    if isMini {
      if isMiniLoupe {
        loupeButton.configure(
          title: "🖥 全览",
          style: .accentBlue,
          compact: true,
          enabled: true,
          tooltip: "切换回 380×240 迷你全览缩略窗"
        )
      } else {
        loupeButton.configure(
          title: "🔍 1:1 焦点",
          style: .neutral,
          compact: true,
          enabled: true,
          tooltip: "切换为 380×156 1:1 Retina 动态焦点放大条（零编码自动跟随 Agent 操作区域）"
        )
      }
    }

    // 6. Mini / Expand mode toggle button
    if isMini {
      modeButton.configure(
        title: "↗ 展开",
        style: .accentBlue,
        compact: true,
        enabled: true,
        tooltip: "展开隔离 macOS 窗口（贴回主玻璃窗或恢复完整窗口）"
      )
    } else {
      modeButton.configure(
        title: "⊟",
        style: .neutral,
        compact: false,
        enabled: true,
        tooltip: "收缩为迷你悬浮窗（380×240）"
      )
    }

    // 7. Suspend button
    let canSuspend = (vmState == "running" || vmState == "paused")
    suspendButton.configure(
      title: isMini ? "💤" : "💤 挂起",
      style: .neutral,
      compact: isMini,
      enabled: canSuspend,
      tooltip: "保存内存状态到 state.vzsave 并释放全部内存"
    )
  }

  // MARK: - HUD Actions

  @objc private func handleFolderClick() {
    onHudAction(.openStudio)
  }

  @objc private func handleRedockClick() {
    onHudAction(.redock)
  }

  @objc private func handlePauseToggleClick() {
    onHudAction(.togglePause)
  }

  @objc private func handlePinToggleClick() {
    applyPinned(!isPinned, notify: true)
  }

  @objc private func handleLoupeToggleClick() {
    applyMiniLoupeOnMain(!isMiniLoupe, notify: true)
  }

  @objc private func handleModeToggleClick() {
    if mode == .mini {
      onHudAction(.expandFromMini)
      if !wasDockedBeforeMini {
        applyMode(.full, notify: true)
      } else {
        // Fallback if host shell does not respond with vm.set_dock_frame within 250ms
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
          guard let self = self else { return }
          if self.mode == .mini && !self.isDocked {
            self.applyMode(.full, notify: true)
          }
        }
      }
    } else {
      applyMode(.mini, notify: true)
    }
  }

  @objc private func handleSuspendClick() {
    onHudAction(.suspend)
  }

  // Clicking the close button hides the panel to background instead of killing the running macOS VM
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    applyMode(.hidden, notify: true)
    return false
  }
}
