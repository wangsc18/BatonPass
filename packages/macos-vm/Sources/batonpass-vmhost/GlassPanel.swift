import AppKit
import CoreGraphics
import Darwin
import Foundation
import UniformTypeIdentifiers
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
  case exitProcessTree
  case togglePause
  case suspend
  case humanTakeoverInput(String)
  case hoverBrake(Bool)
  case spatialDirective(NormalizedOverlayRect, String)
  case spatialFenceAdd(SpatialFenceKind, NormalizedOverlayRect)
  case spatialClearSpatial
  case spatialToolChanged(SpatialToolMode)
  case membraneFileDrop([String])
  case membraneFileDragOut([String])
}

struct DockFrameState {
  let docked: Bool
  let visible: Bool
  let windowMode: VmWindowMode
  let pinned: Bool
  let compactCard: Bool
}

struct ElectronDipRect {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

enum DockFrameParseResult {
  case valid(DockFrameRequest)
  case invalid(String)
}

struct DockFrameRequest {
  let docked: Bool
  let visible: Bool
  let pinnedOnTop: Bool?
  let compactCard: Bool
  let dipRect: ElectronDipRect?

  static func parse(from params: [String: Any]) -> DockFrameParseResult {
    guard let docked = ControlServer.parseJsonBool(params["docked"]) else {
      return .invalid("vm.set_dock_frame requires boolean params.docked")
    }
    var visible = true
    if let rawVis = params["visible"], !(rawVis is NSNull) {
      guard let parsedVis = ControlServer.parseJsonBool(rawVis) else {
        return .invalid("vm.set_dock_frame params.visible must be boolean")
      }
      visible = parsedVis
    }
    var pinnedOnTop: Bool?
    if let rawPin = params["pinnedOnTop"], !(rawPin is NSNull) {
      guard let parsedPin = ControlServer.parseJsonBool(rawPin) else {
        return .invalid("vm.set_dock_frame params.pinnedOnTop must be boolean")
      }
      pinnedOnTop = parsedPin
    }
    var compactCard = false
    if let rawCompact = params["compactCard"], !(rawCompact is NSNull) {
      guard let parsedCompact = ControlServer.parseJsonBool(rawCompact) else {
        return .invalid("vm.set_dock_frame params.compactCard must be boolean")
      }
      compactCard = parsedCompact
    }

    let hasAnyCoord =
      (params["x"] != nil && !(params["x"] is NSNull)) ||
      (params["y"] != nil && !(params["y"] is NSNull)) ||
      (params["width"] != nil && !(params["width"] is NSNull)) ||
      (params["height"] != nil && !(params["height"] is NSNull))

    var dipRect: ElectronDipRect?
    if (docked && visible) || hasAnyCoord {
      guard let x = ControlServer.parseJsonFiniteDouble(params["x"]),
            let y = ControlServer.parseJsonFiniteDouble(params["y"]),
            let width = ControlServer.parseJsonFiniteDouble(params["width"]),
            let height = ControlServer.parseJsonFiniteDouble(params["height"])
      else {
        return .invalid("vm.set_dock_frame requires finite numeric x, y, width, height")
      }
      guard abs(x) <= GlassPanelController.maxCoordMagnitude,
            abs(y) <= GlassPanelController.maxCoordMagnitude,
            width >= GlassPanelController.minDockWidth,
            width <= GlassPanelController.maxDockDimension,
            height >= GlassPanelController.minDockHeight,
            height <= GlassPanelController.maxDockDimension
      else {
        return .invalid("vm.set_dock_frame bounds out of range (require width >= 160, height >= 120)")
      }
      dipRect = ElectronDipRect(x: x, y: y, width: width, height: height)
    }

    return .valid(DockFrameRequest(
      docked: docked,
      visible: visible,
      pinnedOnTop: pinnedOnTop,
      compactCard: compactCard,
      dipRect: dipRect
    ))
  }
}

/// Non-activating NSPanel that never steals host focus on programmatic show/update,
/// while permitting human keyboard interaction inside `VZVirtualMachineView` when explicitly clicked
/// in `full` (standalone or docked visible) mode.
final class NonActivatingVmPanel: NSPanel {
  var allowKey: Bool = true
  var onInterceptCompactCardEvent: ((NSEvent) -> Bool)?
  var onDirectMouseInput: ((NSEvent) -> Void)?
  var onInterceptSpatialEvent: ((NSEvent) -> Bool)?
  var onInterceptDragOutEvent: ((NSEvent) -> Bool)?
  override var canBecomeKey: Bool { allowKey }
  override var canBecomeMain: Bool { false }

  override func sendEvent(_ event: NSEvent) {
    if let interceptCompact = onInterceptCompactCardEvent, interceptCompact(event) {
      return
    }
    if let intercept = onInterceptSpatialEvent, intercept(event) {
      return
    }
    switch event.type {
    case .leftMouseDown, .rightMouseDown, .scrollWheel:
      onDirectMouseInput?(event)
    default:
      break
    }
    if let interceptDragOut = onInterceptDragOutEvent, interceptDragOut(event) {
      return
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
  var onDragEntered: ((NSDraggingInfo) -> NSDragOperation)?
  var onDragUpdated: ((NSDraggingInfo) -> NSDragOperation)?
  var onDragExited: (() -> Void)?
  var onDragEnded: (() -> Void)?
  var onPerformDrop: ((NSDraggingInfo) -> Bool)?
  private var trackingRef: NSTrackingArea?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.masksToBounds = true
    registerForDraggedTypes([.fileURL])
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

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    return onDragEntered?(sender) ?? []
  }

  override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
    return onDragUpdated?(sender) ?? []
  }

  override func draggingExited(_ sender: NSDraggingInfo?) {
    onDragExited?()
  }

  override func draggingEnded(_ sender: NSDraggingInfo) {
    onDragEnded?()
  }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    return onPerformDrop?(sender) ?? false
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

final class GlassPanelController: NSObject, NSWindowDelegate, NSTextFieldDelegate, NSDraggingSource, NSFilePromiseProviderDelegate {
  struct GuestExportableFile {
    let guestPath: String
    let safeFileName: String
    let sizeBytes: Int64
    let uti: String
  }

  private struct SpatialDragState {
    let tool: SpatialToolMode
    let startPt: CGPoint
    var currentPt: CGPoint
    let triggeredByOption: Bool
  }

  private struct DragOutCandidate {
    let startWindowPoint: NSPoint
    var queried: Bool
  }

  private struct DragOutPromiseContext {
    let sessionId: UInt64
    let file: GuestExportableFile
  }

  private final class DragOutSessionTracker {
    let sessionId: UInt64
    let expectedCount: Int
    var inFlightWrites: Int = 0
    var completedFileNames: [String] = []
    var failedCount: Int = 0
    var emitted: Bool = false
    var quietFlushWork: DispatchWorkItem?

    init(sessionId: UInt64, expectedCount: Int) {
      self.sessionId = sessionId
      self.expectedCount = expectedCount
    }
  }

  private let panel: NonActivatingVmPanel
  private let vmViewportContainer = ViewportTrackingContainerView()
  private let vmView: VZVirtualMachineView
  private let spatialOverlayView = SpatialOverlayView()
  private let overlayView = AgentOverlayView()
  private let viewportHudOverlay = ViewportHudOverlayView()
  private let hudBar = DraggableHudBarView()
  private var hudHeightConstraint: NSLayoutConstraint?

  private let steerComposerContainer = NSView()
  private let steerComposerHeader = NSTextField(labelWithString: "🎯 人类空间指引（Enter 发送 · Esc 取消）")
  private let steerTextField = NSTextField()
  private let steerSendButton = HudPillButton()
  private let steerCancelButton = HudPillButton()

  private let statusDot = NSView()
  private let statusLabel = NSTextField(labelWithString: "启动中")
  private let folderButton = HudPillButton()
  private let steerToolButton = HudPillButton()
  private let allowFenceButton = HudPillButton()
  private let denyFenceButton = HudPillButton()
  private let clearSpatialButton = HudPillButton()
  private let pauseButton = HudPillButton()
  private let pinButton = HudPillButton()
  private let redockButton = HudPillButton()
  private let modeButton = HudPillButton()
  private let suspendButton = HudPillButton()

  private let windowTitle: String
  private(set) var mode: VmWindowMode
  private(set) var isPinned: Bool = true
  private(set) var isDocked: Bool = false
  private(set) var isDockVisible: Bool = false
  private(set) var isCompactCard: Bool = false
  private(set) var isHumanControl: Bool = false
  private(set) var activeSpatialTool: SpatialToolMode = .none
  private var spatialFenceCount: Int = 0
  private var spatialDirectiveCount: Int = 0
  private var spatialDragState: SpatialDragState?
  private var pendingSteerNormRect: NormalizedOverlayRect?
  private var isSteerComposerOpen: Bool { !steerComposerContainer.isHidden }
  private var humanControlManaged: Bool = false
  private var isHoverBrakeActive: Bool = false
  private var isSpotlightHold: Bool = false
  private var hoverExitDebounceWork: DispatchWorkItem?
  private var cursorRestoreFollowupWork: DispatchWorkItem?
  private var cursorRestoreTimer: Timer?
  private var wasDockedBeforeMini: Bool = false
  private var isBorderlessChrome: Bool = false
  private var lastDockedCocoaRect: NSRect?
  private var vmState: String = "starting"
  private var activeFolderCount: Int = 0
  private var pendingChangeCount: Int = 0
  private var savedFullFrame: NSRect

  // Wave 3.5: Drag-out-through-glass (`NSFilePromiseProvider` + background `OperationQueue`)
  var onQuerySelectedFiles: ((_ timeoutMs: Int) -> RpcResponse)?
  var onReadFileChunk: ((_ path: String, _ offset: Int64, _ length: Int, _ timeoutMs: Int) -> RpcResponse)?
  private var dragOutCandidate: DragOutCandidate?
  private var isDragOutSessionActive: Bool = false
  private var nextDragOutSessionId: UInt64 = 1
  private var activeDragOutSessionId: UInt64?
  private let dragOutTrackerLock = NSLock()
  private var dragOutSessionTrackers: [UInt64: DragOutSessionTracker] = [:]
  private let dragOutExportQueue: OperationQueue = {
    let q = OperationQueue()
    q.name = "dev.batonpass.vmhost.dragout-export"
    q.maxConcurrentOperationCount = 2
    q.qualityOfService = .userInitiated
    return q
  }()

  private let onWindowModeChanged: (VmWindowMode, Bool) -> Void
  private let onPinChanged: (Bool) -> Void
  private let onHumanControlChanged: (Bool) -> Void
  private let onHudAction: (VmHudAction) -> Void

  private static let fullHudHeight: CGFloat = 36
  private static let miniHudHeight: CGFloat = 28
  private static let miniWidth: CGFloat = 380
  private static let miniHeight: CGFloat = 240
  private static let miniMargin: CGFloat = 18
  private static let hoverExitDebounceSeconds: TimeInterval = 0.50
  private static let maxMembraneDropPaths = 12
  static let dragOutExitThresholdPt: CGFloat = 12.0
  static let dragOutQueryBudgetMs: Int = 180
  static let maxDragOutFiles: Int = 8
  static let maxDragOutFileBytes: Int64 = 128 * 1024 * 1024
  static let dragOutChunkBytes: Int = 2 * 1024 * 1024
  static let dragOutMaxChunkResponseBytes: Int = 4 * 1024 * 1024
  static let dragOutChunkTimeoutMs: Int = 15_000
  static let dragOutMaxIterations: Int = 256
  private static let dragOutForbiddenSystemRoots: [String] = [
    "/System", "/Library", "/private", "/usr", "/bin", "/sbin", "/dev", "/etc", "/var", "/cores",
  ]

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
    onHudAction: @escaping (VmHudAction) -> Void
  ) {
    self.windowTitle = title
    self.mode = initialMode
    self.activeFolderCount = max(0, initialFolderCount)
    self.onWindowModeChanged = onWindowModeChanged
    self.onPinChanged = onPinChanged
    self.onHumanControlChanged = onHumanControlChanged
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
    panel.onInterceptCompactCardEvent = { [weak self] event in
      self?.interceptCompactCardEvent(event) ?? false
    }
    panel.onInterceptSpatialEvent = { [weak self] event in
      self?.interceptSpatialEvent(event) ?? false
    }
    panel.onDirectMouseInput = { [weak self] event in
      self?.handleDirectMouseInput(event)
    }
    panel.onInterceptDragOutEvent = { [weak self] event in
      self?.interceptDragOutEvent(event) ?? false
    }

    vmView.translatesAutoresizingMaskIntoConstraints = true
    vmView.capturesSystemKeys = false
    vmView.unregisterDraggedTypes()
    if #available(macOS 14.0, *) {
      vmView.automaticallyReconfiguresDisplay = true
    }

    spatialOverlayView.translatesAutoresizingMaskIntoConstraints = true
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
    vmViewportContainer.onDragEntered = { [weak self] info in
      self?.handleMembraneDragEnteredOrUpdated(info) ?? []
    }
    vmViewportContainer.onDragUpdated = { [weak self] info in
      self?.handleMembraneDragEnteredOrUpdated(info) ?? []
    }
    vmViewportContainer.onDragExited = { [weak self] in
      self?.viewportHudOverlay.setDropZoneHighlight(active: false, itemCount: 0)
    }
    vmViewportContainer.onDragEnded = { [weak self] in
      self?.viewportHudOverlay.setDropZoneHighlight(active: false, itemCount: 0)
    }
    vmViewportContainer.onPerformDrop = { [weak self] info in
      self?.handleMembranePerformDrop(info) ?? false
    }

    setupHudBar()
    setupSteerComposer()

    if let contentView = panel.contentView {
      hudBar.translatesAutoresizingMaskIntoConstraints = false
      vmViewportContainer.translatesAutoresizingMaskIntoConstraints = false
      viewportHudOverlay.translatesAutoresizingMaskIntoConstraints = false

      contentView.addSubview(hudBar)
      contentView.addSubview(vmViewportContainer)

      vmViewportContainer.addSubview(vmView)
      vmViewportContainer.addSubview(spatialOverlayView)
      vmViewportContainer.addSubview(overlayView)
      vmViewportContainer.addSubview(viewportHudOverlay)
      vmViewportContainer.addSubview(steerComposerContainer)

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

    steerToolButton.target = self
    steerToolButton.action = #selector(handleSteerToolClick)
    allowFenceButton.target = self
    allowFenceButton.action = #selector(handleAllowFenceToolClick)
    denyFenceButton.target = self
    denyFenceButton.action = #selector(handleDenyFenceToolClick)
    clearSpatialButton.target = self
    clearSpatialButton.action = #selector(handleClearSpatialClick)
    pauseButton.target = self
    pauseButton.action = #selector(handlePauseToggleClick)
    pinButton.target = self
    pinButton.action = #selector(handlePinToggleClick)
    redockButton.target = self
    redockButton.action = #selector(handleRedockClick)
    modeButton.target = self
    modeButton.action = #selector(handleModeToggleClick)
    suspendButton.target = self
    suspendButton.action = #selector(handleSuspendClick)

    for btn in [
      steerToolButton, allowFenceButton, denyFenceButton, clearSpatialButton,
      pauseButton, pinButton, redockButton, modeButton, suspendButton,
    ] {
      btn.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    let rightStack = NSStackView(views: [
      steerToolButton, allowFenceButton, denyFenceButton, clearSpatialButton,
      pauseButton, pinButton, redockButton, modeButton, suspendButton,
    ])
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

  private func setupSteerComposer() {
    steerComposerContainer.wantsLayer = true
    steerComposerContainer.layer?.backgroundColor = NSColor(
      calibratedRed: 0.086,
      green: 0.051,
      blue: 0.165,
      alpha: 0.96
    ).cgColor
    steerComposerContainer.layer?.borderColor = NSColor(
      calibratedRed: 0.659,
      green: 0.333,
      blue: 0.969,
      alpha: 0.90
    ).cgColor
    steerComposerContainer.layer?.borderWidth = 1.2
    steerComposerContainer.layer?.cornerRadius = 10.0
    steerComposerContainer.layer?.shadowColor = NSColor.black.cgColor
    steerComposerContainer.layer?.shadowOpacity = 0.55
    steerComposerContainer.layer?.shadowRadius = 14.0
    steerComposerContainer.layer?.shadowOffset = .zero
    steerComposerContainer.isHidden = true

    steerComposerHeader.isEditable = false
    steerComposerHeader.isSelectable = false
    steerComposerHeader.isBezeled = false
    steerComposerHeader.drawsBackground = false
    steerComposerHeader.font = NSFont.systemFont(ofSize: 11.0, weight: .semibold)
    steerComposerHeader.textColor = NSColor(calibratedRed: 0.93, green: 0.87, blue: 1.0, alpha: 0.96)

    steerTextField.placeholderString = "输入要 Agent 在此区域执行的指引…"
    steerTextField.font = NSFont.systemFont(ofSize: 12.0, weight: .regular)
    steerTextField.textColor = NSColor.white
    steerTextField.backgroundColor = NSColor(calibratedRed: 0.05, green: 0.04, blue: 0.10, alpha: 0.95)
    steerTextField.drawsBackground = true
    steerTextField.isBordered = true
    steerTextField.isBezeled = true
    steerTextField.bezelStyle = .roundedBezel
    steerTextField.focusRingType = .none
    steerTextField.lineBreakMode = .byTruncatingTail
    steerTextField.usesSingleLineMode = true
    steerTextField.delegate = self

    steerSendButton.configure(title: "发送", style: .accentBlue, compact: false, enabled: true, tooltip: "发送空间指引给 Agent (Enter)")
    steerSendButton.target = self
    steerSendButton.action = #selector(handleSteerComposerSend)

    steerCancelButton.configure(title: "取消", style: .muted, compact: false, enabled: true, tooltip: "取消本次圈选 (Esc)")
    steerCancelButton.target = self
    steerCancelButton.action = #selector(handleSteerComposerCancel)

    steerComposerContainer.addSubview(steerComposerHeader)
    steerComposerContainer.addSubview(steerTextField)
    steerComposerContainer.addSubview(steerSendButton)
    steerComposerContainer.addSubview(steerCancelButton)
  }

  func attachVirtualMachine(_ vm: VZVirtualMachine) {
    DispatchQueue.main.async {
      self.vmView.virtualMachine = vm
    }
  }

  func setWindowMode(_ next: VmWindowMode) -> DockFrameState {
    var result = DockFrameState(docked: false, visible: false, windowMode: next, pinned: true, compactCard: false)
    runOnMainSync {
      self.applyMode(next, notify: true)
      result = DockFrameState(
        docked: self.isDocked,
        visible: self.isDocked ? self.isDockVisible : (self.mode != .hidden),
        windowMode: self.mode,
        pinned: self.isPinned,
        compactCard: self.isCompactCard
      )
    }
    return result
  }

  func reveal() -> DockFrameState {
    var result = DockFrameState(docked: false, visible: true, windowMode: .full, pinned: true, compactCard: false)
    runOnMainSync {
      if self.isDocked {
        self.applyDockedVisibility(visible: true, cocoaRect: self.lastDockedCocoaRect, compactCard: false)
        self.onWindowModeChanged(.full, true)
      } else {
        self.applyMode(.full, notify: true)
      }
      result = DockFrameState(
        docked: self.isDocked,
        visible: self.isDocked ? self.isDockVisible : (self.mode != .hidden),
        windowMode: self.mode,
        pinned: self.isPinned,
        compactCard: self.isCompactCard
      )
    }
    return result
  }

  func setPinned(_ pinned: Bool, notify: Bool) {
    runOnMainSync {
      self.applyPinned(pinned, notify: notify)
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
        self.viewportHudOverlay.clearDropSeamImmediate()
      } else if let explicitBrake = update.hoverBrake {
        if explicitBrake && self.mode != .mini && !self.isCompactCard {
          self.viewportHudOverlay.setHoverBrake(true)
        } else {
          self.clearHoverBrakeOnMain(emitIfChanged: false)
        }
      }

      let useCompactOverlays = (self.mode == .mini || self.isCompactCard)
      if let incomingActivity = update.activity {
        self.viewportHudOverlay.setCompactMini(useCompactOverlays)
        self.viewportHudOverlay.updateActivity(incomingActivity)
      }

      self.overlayView.setCompactMini(useCompactOverlays)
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

  /// Applies authoritative host spatial state (allow/deny Visual Geofences, Sketch-to-Steer directives,
  /// and optional blocked-attempt red shield flash).
  func applySpatialState(_ state: SpatialOverlayState) {
    runOnMainSync {
      self.spatialFenceCount = state.fences.count
      self.spatialDirectiveCount = state.directives.count
      self.spatialOverlayView.setCompactMini(self.mode == .mini)
      self.spatialOverlayView.applySpatialState(state)
      self.refreshHudControls()
    }
  }

  /// Sets the active spatial drawing tool (`none` | `steer` | `allowFence` | `denyFence`).
  func setSpatialTool(_ tool: SpatialToolMode, notify: Bool) {
    runOnMainSync {
      self.applySpatialToolOnMain(tool, notify: notify)
    }
  }

  /// Updates the Permeable File Membrane top-right HUD capsules (co-edit yield badge & drop flash toast).
  func applyMembraneHud(_ update: MembraneHudUpdate) {
    runOnMainSync {
      let currentlyVisible = self.isDocked ? self.isDockVisible : (self.mode != .hidden)
      if !currentlyVisible || self.vmState != "running" {
        if update.active == false {
          self.viewportHudOverlay.clearMembraneHudImmediate()
        }
        return
      }
      self.viewportHudOverlay.setCompactMini(self.mode == .mini)
      self.viewportHudOverlay.applyMembraneHud(update)
    }
  }

  // MARK: - Permeable File Membrane Drag-and-Drop (Zero Focus Steal, Zero Direct Guest Leak)

  private func canAcceptMembraneDrop() -> Bool {
    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    return currentlyVisible
      && mode != .mini
      && !isCompactCard
      && vmState == "running"
      && !isSpotlightHold
      && !isDragOutSessionActive
      && panel.alphaValue > 0.01
      && !panel.ignoresMouseEvents
  }

  private func extractValidLocalFilePaths(from draggingInfo: NSDraggingInfo) -> [String] {
    guard let urls = draggingInfo.draggingPasteboard.readObjects(
      forClasses: [NSURL.self],
      options: [.urlReadingFileURLsOnly: true]
    ) as? [URL] else {
      return []
    }
    var seen = Set<String>()
    var out: [String] = []
    out.reserveCapacity(min(Self.maxMembraneDropPaths, urls.count))
    for url in urls {
      guard url.isFileURL else { continue }
      let path = url.standardizedFileURL.path
      guard !path.isEmpty,
            path.hasPrefix("/"),
            !path.contains("\0"),
            path.utf8.count <= 4096,
            !seen.contains(path)
      else {
        continue
      }
      seen.insert(path)
      out.append(path)
      if out.count >= Self.maxMembraneDropPaths {
        break
      }
    }
    return out
  }

  private func handleMembraneDragEnteredOrUpdated(_ draggingInfo: NSDraggingInfo) -> NSDragOperation {
    // Reject self-drop when dragging files OUT of the VM via NSFilePromiseProvider
    guard draggingInfo.draggingSource == nil, canAcceptMembraneDrop() else {
      viewportHudOverlay.setDropZoneHighlight(active: false, itemCount: 0)
      return []
    }
    let paths = extractValidLocalFilePaths(from: draggingInfo)
    guard !paths.isEmpty else {
      viewportHudOverlay.setDropZoneHighlight(active: false, itemCount: 0)
      return []
    }
    clearHoverBrakeOnMain(emitIfChanged: true)
    viewportHudOverlay.setDropZoneHighlight(active: true, itemCount: paths.count)
    return .copy
  }

  private func handleMembranePerformDrop(_ draggingInfo: NSDraggingInfo) -> Bool {
    viewportHudOverlay.setDropZoneHighlight(active: false, itemCount: 0)
    guard draggingInfo.draggingSource == nil, canAcceptMembraneDrop() else {
      return false
    }
    let paths = extractValidLocalFilePaths(from: draggingInfo)
    guard !paths.isEmpty else {
      return false
    }
    viewportHudOverlay.triggerDropConfirmPulse()
    onHudAction(.membraneFileDrop(paths))
    return true
  }

  // MARK: - Wave 3.5: Drag-Out-Through-Glass (`NSFilePromiseProvider` + Background `OperationQueue`)

  /// Strict single-segment basename sanitizer (defeats `../`, `/`, `\`, `:`, NUL, BiDi overrides, dotfiles, >160B).
  static func sanitizeExportFileName(_ raw: String) -> String {
    var cleaned = ""
    cleaned.reserveCapacity(min(160, raw.count))
    for scalar in raw.unicodeScalars {
      let v = scalar.value
      if v == 0 || v < 0x20 || v == 0x7F
        || (v >= 0x202A && v <= 0x202E)
        || (v >= 0x2066 && v <= 0x2069)
        || v == 0x200E || v == 0x200F
      {
        continue
      }
      cleaned.unicodeScalars.append(scalar)
    }

    let segments = cleaned
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .map(String.init)
      .filter { !$0.isEmpty }
    var base = segments.last ?? ""
    base = base.replacingOccurrences(of: ":", with: "_")
    while true {
      let prev = base
      base = base.trimmingCharacters(in: .whitespacesAndNewlines)
      while base.hasPrefix(".") {
        base.removeFirst()
      }
      base = base.trimmingCharacters(in: .whitespacesAndNewlines)
      if base == prev { break }
    }

    if base.isEmpty || base == "." || base == ".." {
      return "exported-file"
    }

    if base.utf8.count > 160 {
      let ns = base as NSString
      let ext = ns.pathExtension
      if !ext.isEmpty && ext.utf8.count <= 16 {
        let suffix = "." + ext
        let stemBudget = max(16, 160 - suffix.utf8.count)
        let stem = truncateUtf8(ns.deletingPathExtension, maxBytes: stemBudget)
        base = (stem.isEmpty ? "file" : stem) + suffix
      } else {
        base = truncateUtf8(base, maxBytes: 160)
      }
    }

    return base.isEmpty ? "exported-file" : base
  }

  private static func truncateUtf8(_ s: String, maxBytes: Int) -> String {
    var out = ""
    var bytes = 0
    for scalar in s.unicodeScalars {
      let len = scalar.utf8.count
      if bytes + len > maxBytes { break }
      out.unicodeScalars.append(scalar)
      bytes += len
    }
    return out
  }

  private static func isForbiddenGuestExportPath(_ rawPath: String) -> Bool {
    guard !rawPath.isEmpty,
          rawPath.hasPrefix("/"),
          !rawPath.contains("\0"),
          rawPath.utf8.count <= 4096
    else {
      return true
    }
    let parts = rawPath.split(separator: "/")
    if parts.contains("..") {
      return true
    }
    let standardized = URL(fileURLWithPath: rawPath).standardizedFileURL.path.lowercased()
    if standardized == "/" {
      return true
    }
    for root in dragOutForbiddenSystemRoots {
      let r = root.lowercased()
      if standardized == r || standardized.hasPrefix(r + "/") {
        return true
      }
    }
    return false
  }

  private static func resolveSafeExportUti(hint: String?, fileName: String) -> String {
    if let rawHint = hint?.trimmingCharacters(in: .whitespacesAndNewlines),
       !rawHint.isEmpty,
       let ut = UTType(rawHint),
       ut.conforms(to: .data)
    {
      return ut.identifier
    }
    let ext = (fileName as NSString).pathExtension
    if !ext.isEmpty, let ut = UTType(filenameExtension: ext), ut.conforms(to: .data) {
      return ut.identifier
    }
    return UTType.data.identifier
  }

  private static func deduplicateFileName(_ baseName: String, usedLower: inout Set<String>) -> String {
    if !usedLower.contains(baseName.lowercased()) {
      usedLower.insert(baseName.lowercased())
      return baseName
    }
    let ns = baseName as NSString
    let ext = ns.pathExtension
    let stem = ext.isEmpty ? baseName : ns.deletingPathExtension
    for idx in 2...99 {
      let suffix = ext.isEmpty ? " (\(idx))" : " (\(idx)).\(ext)"
      let stemBudget = max(8, 160 - suffix.utf8.count)
      let candidate = sanitizeExportFileName(truncateUtf8(stem, maxBytes: stemBudget) + suffix)
      if !usedLower.contains(candidate.lowercased()) {
        usedLower.insert(candidate.lowercased())
        return candidate
      }
    }
    let fallback = sanitizeExportFileName("exported-\(UUID().uuidString.prefix(6))")
    usedLower.insert(fallback.lowercased())
    return fallback
  }

  private static func parseStrictJsonInt64(_ value: Any?, minValue: Int64, maxValue: Int64) -> Int64? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d), d >= Double(minValue), d <= Double(maxValue) else {
      return nil
    }
    return Int64(d)
  }

  static func parseGuestSelectedFiles(from resp: RpcResponse) -> [GuestExportableFile] {
    guard case .success(let payload) = resp,
          let rawList = payload["files"] as? [[String: Any]],
          !rawList.isEmpty
    else {
      return []
    }
    var out: [GuestExportableFile] = []
    var seenPaths = Set<String>()
    var usedNames = Set<String>()
    out.reserveCapacity(min(maxDragOutFiles, rawList.count))

    for item in rawList {
      if out.count >= maxDragOutFiles {
        break
      }
      guard let guestPath = item["guestPath"] as? String,
            !isForbiddenGuestExportPath(guestPath)
      else {
        continue
      }
      let pathKey = guestPath.lowercased()
      if seenPaths.contains(pathKey) {
        continue
      }
      guard let sizeBytes = parseStrictJsonInt64(item["sizeBytes"], minValue: 0, maxValue: maxDragOutFileBytes) else {
        continue
      }
      let rawName = (item["fileName"] as? String) ?? URL(fileURLWithPath: guestPath).lastPathComponent
      let cleanBase = sanitizeExportFileName(rawName)
      let uniqueName = deduplicateFileName(cleanBase, usedLower: &usedNames)
      let uti = resolveSafeExportUti(hint: item["utiHint"] as? String, fileName: uniqueName)

      seenPaths.insert(pathKey)
      out.append(GuestExportableFile(
        guestPath: guestPath,
        safeFileName: uniqueName,
        sizeBytes: sizeBytes,
        uti: uti
      ))
    }
    return out
  }

  private func canInitiateDragOut() -> Bool {
    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    return currentlyVisible
      && isHumanControl
      && vmState == "running"
      && mode != .mini
      && activeSpatialTool == .none
      && spatialDragState == nil
      && !isSteerComposerOpen
      && !isSpotlightHold
      && !isDragOutSessionActive
      && panel.alphaValue > 0.01
      && !panel.ignoresMouseEvents
  }

  private func interceptDragOutEvent(_ event: NSEvent) -> Bool {
    switch event.type {
    case .leftMouseUp, .rightMouseDown:
      dragOutCandidate = nil
      return false
    case .keyDown where event.keyCode == 53: // Escape
      dragOutCandidate = nil
      return false
    default:
      break
    }

    guard canInitiateDragOut() else {
      dragOutCandidate = nil
      return false
    }

    if event.type == .leftMouseDown {
      if !hudBar.isHidden {
        let hudPt = hudBar.convert(event.locationInWindow, from: nil)
        if hudBar.bounds.contains(hudPt) {
          dragOutCandidate = nil
          return false
        }
      }
      let viewportPt = vmViewportContainer.convert(event.locationInWindow, from: nil)
      let vmPt = vmView.convert(event.locationInWindow, from: nil)
      if vmViewportContainer.bounds.contains(viewportPt) && vmView.bounds.contains(vmPt) {
        dragOutCandidate = DragOutCandidate(startWindowPoint: event.locationInWindow, queried: false)
      } else {
        dragOutCandidate = nil
      }
      return false
    }

    guard event.type == .leftMouseDragged,
          var candidate = dragOutCandidate,
          !candidate.queried
    else {
      return false
    }

    let pt = vmViewportContainer.convert(event.locationInWindow, from: nil)
    let b = vmViewportContainer.bounds
    let dx: CGFloat = pt.x < b.minX ? (b.minX - pt.x) : (pt.x > b.maxX ? (pt.x - b.maxX) : 0)
    let dy: CGFloat = pt.y < b.minY ? (b.minY - pt.y) : (pt.y > b.maxY ? (pt.y - b.maxY) : 0)
    let outsideDist = hypot(dx, dy)
    guard outsideDist >= Self.dragOutExitThresholdPt else {
      return false
    }

    // Query Guest Finder selection ONCE per drag gesture within <= 180ms budget.
    candidate.queried = true
    dragOutCandidate = candidate

    guard let queryFn = onQuerySelectedFiles else {
      return false
    }
    let resp = queryFn(Self.dragOutQueryBudgetMs)
    let files = Self.parseGuestSelectedFiles(from: resp)
    guard !files.isEmpty else {
      // Plain window drag / text selection -> silent pass-through with zero visual distraction
      return false
    }

    dragOutCandidate = nil
    beginNativeDragOutSession(
      files: files,
      triggerEvent: event,
      originalDownPoint: candidate.startWindowPoint
    )
    return true
  }

  private func beginNativeDragOutSession(
    files: [GuestExportableFile],
    triggerEvent: NSEvent,
    originalDownPoint: NSPoint
  ) {
    // Release Guest Finder's internal left-button drag in-place so Guest icons never stick or shift
    if let syntheticUp = NSEvent.mouseEvent(
      with: .leftMouseUp,
      location: originalDownPoint,
      modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime,
      windowNumber: panel.windowNumber,
      context: nil,
      eventNumber: 0,
      clickCount: 1,
      pressure: 0.0
    ) {
      vmView.mouseUp(with: syntheticUp)
    }

    let sessionId = nextDragOutSessionId
    nextDragOutSessionId &+= 1
    let tracker = DragOutSessionTracker(sessionId: sessionId, expectedCount: files.count)
    dragOutTrackerLock.lock()
    dragOutSessionTrackers[sessionId] = tracker
    dragOutTrackerLock.unlock()

    isDragOutSessionActive = true
    activeDragOutSessionId = sessionId
    clearHoverBrakeOnMain(emitIfChanged: true)
    viewportHudOverlay.setDragOutHighlight(active: true, fileNames: files.map { $0.safeFileName })

    let anchor = vmViewportContainer.convert(triggerEvent.locationInWindow, from: nil)
    var draggingItems: [NSDraggingItem] = []
    draggingItems.reserveCapacity(files.count)

    for (idx, file) in files.enumerated() {
      let provider = NSFilePromiseProvider(fileType: file.uti, delegate: self)
      provider.userInfo = DragOutPromiseContext(sessionId: sessionId, file: file)
      let item = NSDraggingItem(pasteboardWriter: provider)

      let badgeCount: Int? = (idx == 0 && files.count > 1) ? files.count : nil
      let cardImage = Self.makeDragOutPreviewCard(
        fileName: file.safeFileName,
        sizeBytes: file.sizeBytes,
        uti: file.uti,
        multiCountBadge: badgeCount
      )
      let sz = cardImage.size
      let step = CGFloat(idx) * 5.0
      let frame = NSRect(
        x: round(anchor.x - sz.width * 0.5 + step),
        y: round(anchor.y - sz.height * 0.5 - step),
        width: sz.width,
        height: sz.height
      )
      item.setDraggingFrame(frame, contents: cardImage)
      draggingItems.append(item)
    }

    let session = vmViewportContainer.beginDraggingSession(
      with: draggingItems,
      event: triggerEvent,
      source: self
    )
    session.animatesToStartingPositionsOnCancelOrFail = false
    session.draggingFormation = .pile
  }

  private static func formatCompactBytes(_ bytes: Int64) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    let kb = Double(bytes) / 1024.0
    if kb < 1024.0 { return String(format: "%.1f KB", kb) }
    let mb = kb / 1024.0
    return String(format: "%.1f MB", mb)
  }

  private static func makeDragOutPreviewCard(
    fileName: String,
    sizeBytes: Int64,
    uti: String,
    multiCountBadge: Int?
  ) -> NSImage {
    let width: CGFloat = 228
    let height: CGFloat = 46
    let img = NSImage(size: NSSize(width: width, height: height))
    img.lockFocus()
    defer { img.unlockFocus() }

    let cardRect = NSRect(x: 2, y: 2, width: width - 4, height: height - 4)
    let bgPath = NSBezierPath(roundedRect: cardRect, xRadius: 10, yRadius: 10)
    NSColor(calibratedRed: 0.031, green: 0.145, blue: 0.106, alpha: 0.94).setFill()
    bgPath.fill()
    NSColor(calibratedRed: 0.204, green: 0.827, blue: 0.600, alpha: 0.92).setStroke()
    bgPath.lineWidth = 1.4
    bgPath.stroke()

    let ut = UTType(uti) ?? .data
    let icon = NSWorkspace.shared.icon(for: ut)
    icon.draw(in: NSRect(x: 10, y: 9, width: 28, height: 28))

    let namePara = NSMutableParagraphStyle()
    namePara.lineBreakMode = .byTruncatingMiddle
    let nameAttrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12.0, weight: .semibold),
      .foregroundColor: NSColor(calibratedRed: 0.90, green: 0.99, blue: 0.95, alpha: 0.99),
      .paragraphStyle: namePara,
    ]
    let subAttrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 10.0, weight: .medium),
      .foregroundColor: NSColor(calibratedRed: 0.65, green: 0.92, blue: 0.80, alpha: 0.90),
    ]

    let textRightPad: CGFloat = (multiCountBadge != nil) ? 34 : 10
    let textW = max(60, width - 44 - textRightPad)
    NSString(string: fileName).draw(
      in: NSRect(x: 44, y: 22, width: textW, height: 16),
      withAttributes: nameAttrs
    )
    let subText = "⬡ 穿玻璃提取 · \(formatCompactBytes(sizeBytes))"
    NSString(string: subText).draw(
      in: NSRect(x: 44, y: 7, width: textW, height: 14),
      withAttributes: subAttrs
    )

    if let count = multiCountBadge {
      let pillRect = NSRect(x: width - 30, y: 14, width: 22, height: 18)
      let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: 9, yRadius: 9)
      NSColor(calibratedRed: 0.063, green: 0.725, blue: 0.506, alpha: 0.95).setFill()
      pillPath.fill()
      let badgePara = NSMutableParagraphStyle()
      badgePara.alignment = .center
      let badgeAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 10.5, weight: .bold),
        .foregroundColor: NSColor.white,
        .paragraphStyle: badgePara,
      ]
      NSString(string: "\(count)").draw(
        in: NSRect(x: pillRect.minX, y: pillRect.minY + 2, width: pillRect.width, height: 14),
        withAttributes: badgeAttrs
      )
    }

    return img
  }

  // MARK: - NSDraggingSource

  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    return context == .outsideApplication ? .copy : []
  }

  func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
    isDragOutSessionActive = false
    viewportHudOverlay.setDragOutHighlight(active: false, fileNames: [])
    if let sid = activeDragOutSessionId {
      activeDragOutSessionId = nil
      if operation == [] {
        dragOutTrackerLock.lock()
        if let tracker = dragOutSessionTrackers.removeValue(forKey: sid) {
          tracker.quietFlushWork?.cancel()
          tracker.emitted = true
        }
        dragOutTrackerLock.unlock()
      } else {
        // Safety TTL cleanup in case a receiver accepts the drop but never invokes writePromiseTo;
        // never evicts an active tracker while any chunk stream is still in flight.
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 120.0) { [weak self] in
          guard let self = self else { return }
          var pendingToEmit: [String]?
          self.dragOutTrackerLock.lock()
          if let tracker = self.dragOutSessionTrackers[sid], tracker.inFlightWrites == 0 {
            self.dragOutSessionTrackers.removeValue(forKey: sid)
            tracker.quietFlushWork?.cancel()
            tracker.quietFlushWork = nil
            if !tracker.emitted {
              tracker.emitted = true
              if !tracker.completedFileNames.isEmpty {
                pendingToEmit = tracker.completedFileNames
              }
            }
          }
          self.dragOutTrackerLock.unlock()
          if let names = pendingToEmit, !names.isEmpty {
            DispatchQueue.main.async { [weak self] in
              self?.emitDragOutCompletedOnMain(names)
            }
          }
        }
      }
    }
  }

  // MARK: - NSFilePromiseProviderDelegate

  func operationQueue(for filePromiseProvider: NSFilePromiseProvider) -> OperationQueue {
    return dragOutExportQueue
  }

  func filePromiseProvider(_ filePromiseProvider: NSFilePromiseProvider, fileNameForType fileType: String) -> String {
    guard let ctx = filePromiseProvider.userInfo as? DragOutPromiseContext else {
      return "exported-file"
    }
    return Self.sanitizeExportFileName(ctx.file.safeFileName)
  }

  func filePromiseProvider(
    _ filePromiseProvider: NSFilePromiseProvider,
    writePromiseTo url: URL,
    completionHandler: @escaping (Error?) -> Void
  ) {
    guard let ctx = filePromiseProvider.userInfo as? DragOutPromiseContext else {
      completionHandler(VmHostError.invalidArguments("Missing drag-out file promise context"))
      return
    }
    markDragOutWriteStarted(sessionId: ctx.sessionId)
    guard url.isFileURL, !url.path.isEmpty, !url.path.contains("\0") else {
      recordDragOutFileResult(sessionId: ctx.sessionId, fileName: ctx.file.safeFileName, succeeded: false)
      completionHandler(VmHostError.securityViolation("Invalid destination URL for drag-out file promise"))
      return
    }
    guard let readChunkFn = onReadFileChunk else {
      recordDragOutFileResult(sessionId: ctx.sessionId, fileName: ctx.file.safeFileName, succeeded: false)
      completionHandler(VmHostError.vmError("VSOCK file reader is unavailable"))
      return
    }

    do {
      try streamGuestFileAtomically(file: ctx.file, to: url, readChunk: readChunkFn)
      recordDragOutFileResult(sessionId: ctx.sessionId, fileName: ctx.file.safeFileName, succeeded: true)
      completionHandler(nil)
    } catch {
      recordDragOutFileResult(sessionId: ctx.sessionId, fileName: ctx.file.safeFileName, succeeded: false)
      completionHandler(error)
    }
  }

  private func markDragOutWriteStarted(sessionId: UInt64) {
    dragOutTrackerLock.lock()
    if let tracker = dragOutSessionTrackers[sessionId], !tracker.emitted {
      tracker.inFlightWrites += 1
      tracker.quietFlushWork?.cancel()
      tracker.quietFlushWork = nil
    }
    dragOutTrackerLock.unlock()
  }

  private func streamGuestFileAtomically(
    file: GuestExportableFile,
    to destinationURL: URL,
    readChunk: (_ path: String, _ offset: Int64, _ length: Int, _ timeoutMs: Int) -> RpcResponse
  ) throws {
    let dstPath = destinationURL.path
    var existingDst = stat()
    if lstat(dstPath, &existingDst) == 0 {
      let existingType = existingDst.st_mode & S_IFMT
      if existingType != S_IFREG {
        throw VmHostError.securityViolation("Refusing to overwrite non-regular destination: \(dstPath)")
      }
    }

    let parentDir = destinationURL.deletingLastPathComponent().path
    let tmpName = ".batonpass-dragout.\(getpid()).\(UUID().uuidString.prefix(8)).tmp"
    let tmpPath = URL(fileURLWithPath: parentDir).appendingPathComponent(tmpName).path

    let fd = open(tmpPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else {
      let err = errno
      throw VmHostError.ioError("Failed to create temp file for drag-out: \(String(cString: strerror(err)))")
    }
    var closed = false
    var finalized = false
    defer {
      if !closed { close(fd) }
      if !finalized { unlink(tmpPath) }
    }

    var offset: Int64 = 0
    var totalWritten: Int64 = 0
    var iterations = 0
    var reachedEof = false

    while iterations < Self.dragOutMaxIterations {
      iterations += 1
      let resp = readChunk(file.guestPath, offset, Self.dragOutChunkBytes, Self.dragOutChunkTimeoutMs)
      guard case .success(let dict) = resp else {
        if case .failure(_, let msg) = resp {
          throw VmHostError.ioError("Guest file chunk read failed: \(msg)")
        }
        throw VmHostError.ioError("Guest file chunk read failed")
      }

      guard let b64 = dict["dataBase64"] as? String,
            let bytesRead64 = Self.parseStrictJsonInt64(dict["bytesRead"], minValue: 0, maxValue: Int64(Self.dragOutMaxChunkResponseBytes)),
            let totalSize = Self.parseStrictJsonInt64(dict["totalSize"], minValue: 0, maxValue: Self.maxDragOutFileBytes),
            let eof = ControlServer.parseJsonBool(dict["eof"])
      else {
        throw VmHostError.ioError("Malformed guest.read_file_chunk response")
      }

      guard totalSize <= Self.maxDragOutFileBytes else {
        throw VmHostError.securityViolation("Guest file exceeds 128 MiB drag-out limit")
      }
      guard let chunkData = Data(base64Encoded: b64), Int64(chunkData.count) == bytesRead64 else {
        throw VmHostError.ioError("Corrupted base64 payload in guest.read_file_chunk response")
      }
      guard totalWritten + Int64(chunkData.count) <= Self.maxDragOutFileBytes else {
        throw VmHostError.securityViolation("Cumulative drag-out payload exceeds 128 MiB limit")
      }

      if !chunkData.isEmpty {
        let writeErr: Int32? = chunkData.withUnsafeBytes { rawBuf in
          guard let base = rawBuf.baseAddress else { return nil }
          var written = 0
          while written < rawBuf.count {
            let n = write(fd, base.advanced(by: written), rawBuf.count - written)
            if n < 0 {
              if errno == EINTR { continue }
              return errno
            }
            if n == 0 { return EIO }
            written += n
          }
          return nil
        }
        if let err = writeErr {
          throw VmHostError.ioError("Failed writing drag-out chunk: \(String(cString: strerror(err)))")
        }
        offset += Int64(chunkData.count)
        totalWritten += Int64(chunkData.count)
      }

      if eof {
        reachedEof = true
        break
      }
      if chunkData.isEmpty {
        throw VmHostError.ioError("Stalled guest.read_file_chunk stream (0 bytes without eof)")
      }
    }

    guard reachedEof else {
      throw VmHostError.securityViolation("Drag-out exceeded maximum chunk iteration count")
    }

    _ = fchmod(fd, 0o600)
    _ = fsync(fd)
    close(fd)
    closed = true

    var preRename = stat()
    if lstat(dstPath, &preRename) == 0 {
      let t = preRename.st_mode & S_IFMT
      if t != S_IFREG {
        throw VmHostError.securityViolation("Refusing to replace non-regular destination: \(dstPath)")
      }
    }
    guard rename(tmpPath, dstPath) == 0 else {
      let err = errno
      throw VmHostError.ioError("Atomic rename failed for drag-out file: \(String(cString: strerror(err)))")
    }
    finalized = true
  }

  private func recordDragOutFileResult(sessionId: UInt64, fileName: String, succeeded: Bool) {
    let cleanName = Self.sanitizeExportFileName(fileName)
    var namesToEmitNow: [String]?

    dragOutTrackerLock.lock()
    if let tracker = dragOutSessionTrackers[sessionId], !tracker.emitted {
      tracker.inFlightWrites = max(0, tracker.inFlightWrites - 1)
      if succeeded {
        tracker.completedFileNames.append(cleanName)
      } else {
        tracker.failedCount += 1
      }
      tracker.quietFlushWork?.cancel()
      tracker.quietFlushWork = nil

      if tracker.completedFileNames.count + tracker.failedCount >= tracker.expectedCount
        && tracker.inFlightWrites == 0
      {
        tracker.emitted = true
        namesToEmitNow = tracker.completedFileNames
        dragOutSessionTrackers.removeValue(forKey: sessionId)
      } else if tracker.inFlightWrites == 0 && !tracker.completedFileNames.isEmpty {
        let flushWork = DispatchWorkItem { [weak self] in
          guard let self = self else { return }
          var pendingNames: [String]?
          self.dragOutTrackerLock.lock()
          if let t = self.dragOutSessionTrackers[sessionId], !t.emitted, t.inFlightWrites == 0 {
            t.emitted = true
            pendingNames = t.completedFileNames
            self.dragOutSessionTrackers.removeValue(forKey: sessionId)
          }
          self.dragOutTrackerLock.unlock()
          if let names = pendingNames, !names.isEmpty {
            self.emitDragOutCompletedOnMain(names)
          }
        }
        tracker.quietFlushWork = flushWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.80, execute: flushWork)
      }
    } else if succeeded {
      // Late-arriving promise write after an earlier quiet flush/TTL: still emit instead of silently dropping
      namesToEmitNow = [cleanName]
    }
    dragOutTrackerLock.unlock()

    if let names = namesToEmitNow, !names.isEmpty {
      DispatchQueue.main.async { [weak self] in
        self?.emitDragOutCompletedOnMain(names)
      }
    }
  }

  private func emitDragOutCompletedOnMain(_ fileNames: [String]) {
    let cleaned = Array(fileNames.prefix(Self.maxDragOutFiles)).map { Self.sanitizeExportFileName($0) }
    guard !cleaned.isEmpty else { return }
    viewportHudOverlay.showDragOutConfirm(fileNames: cleaned)
    onHudAction(.membraneFileDragOut(cleaned))
  }

  private func applySpatialToolOnMain(_ tool: SpatialToolMode, notify: Bool) {
    let changed = (activeSpatialTool != tool)
    activeSpatialTool = tool
    if tool == .none {
      spatialDragState = nil
      if !isSteerComposerOpen {
        spatialOverlayView.clearDraftImmediate()
      }
    } else {
      clearHoverBrakeOnMain(emitIfChanged: true)
      if tool != .steer && isSteerComposerOpen {
        closeSteerComposer(restoreFocus: true)
      }
    }
    refreshHudControls()
    if isDocked && isDockVisible {
      panel.orderFrontRegardless()
    }
    if notify && changed {
      onHudAction(.spatialToolChanged(tool))
    }
  }

  private func cancelSpatialInteractionOnMain(resetTool: Bool) {
    spatialDragState = nil
    if isSteerComposerOpen {
      closeSteerComposer(restoreFocus: false)
    } else {
      spatialOverlayView.clearDraftImmediate()
    }
    if resetTool && activeSpatialTool != .none {
      activeSpatialTool = .none
      onHudAction(.spatialToolChanged(.none))
    }
  }

  // MARK: - Sketch-to-Steer & Visual Geofence Event Interception (Zero Guest Leak)

  private func interceptSpatialEvent(_ event: NSEvent) -> Bool {
    // 1. Inline directive composer active: handle Esc cancel, allow typing inside NSTextField,
    //    and consume clicks outside the composer so dismissing never leaks a click into Guest macOS.
    if isSteerComposerOpen {
      if event.type == .keyDown {
        if event.keyCode == 53 { // Escape
          // Let NSTextField's field editor handle Escape first so CJK IME composition cancels cleanly
          if let editor = steerTextField.currentEditor(), panel.firstResponder === editor {
            return false
          }
          closeSteerComposer(restoreFocus: true)
          return true
        }
        return false
      }
      if event.type == .leftMouseDown || event.type == .rightMouseDown || event.type == .scrollWheel {
        let compPt = steerComposerContainer.convert(event.locationInWindow, from: nil)
        if steerComposerContainer.bounds.contains(compPt) {
          return false
        }
        if !hudBar.isHidden {
          let hudPt = hudBar.convert(event.locationInWindow, from: nil)
          if hudBar.bounds.contains(hudPt) {
            return false
          }
        }
        closeSteerComposer(restoreFocus: true)
        return true
      }
      return false
    }

    // 2. Active rubber-band drag in progress
    if var drag = spatialDragState {
      switch event.type {
      case .leftMouseDragged:
        let cur = clampedSpatialPoint(from: event.locationInWindow)
        drag.currentPt = cur
        spatialDragState = drag
        if let norm = normalizedRect(from: drag.startPt, to: cur, minPixels: 2.0) {
          spatialOverlayView.updateDraftRect(norm, tool: drag.tool)
        }
        return true

      case .leftMouseUp:
        let endPt = clampedSpatialPoint(from: event.locationInWindow)
        spatialDragState = nil
        finishSpatialDrag(tool: drag.tool, startPt: drag.startPt, endPt: endPt, triggeredByOption: drag.triggeredByOption)
        return true

      case .rightMouseDown:
        spatialDragState = nil
        spatialOverlayView.clearDraftImmediate()
        return true

      case .keyDown where event.keyCode == 53: // Escape
        cancelSpatialInteractionOnMain(resetTool: true)
        refreshHudControls()
        return true

      default:
        return false
      }
    }

    // 3. Idle armed tool: Esc disarms cleanly
    if activeSpatialTool != .none && event.type == .keyDown && event.keyCode == 53 {
      applySpatialToolOnMain(.none, notify: true)
      return true
    }

    // 4. Starting a new spatial rubber-band gesture on `.leftMouseDown`
    guard event.type == .leftMouseDown else {
      return false
    }
    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    guard currentlyVisible,
          mode != .mini,
          vmState == "running",
          panel.alphaValue > 0.01,
          !panel.ignoresMouseEvents
    else {
      return false
    }
    if !hudBar.isHidden {
      let hudPt = hudBar.convert(event.locationInWindow, from: nil)
      if hudBar.bounds.contains(hudPt) {
        return false
      }
    }
    let viewportPt = vmViewportContainer.convert(event.locationInWindow, from: nil)
    guard vmViewportContainer.bounds.contains(viewportPt) else {
      return false
    }

    let mods = event.modifierFlags.intersection([.option, .command, .control])
    let optionShortcut = (!isHumanControl && mods == .option)
    let effectiveTool: SpatialToolMode
    if activeSpatialTool != .none {
      effectiveTool = activeSpatialTool
    } else if optionShortcut {
      effectiveTool = .steer
    } else {
      return false
    }

    clearHoverBrakeOnMain(emitIfChanged: true)
    let startPt = clampedSpatialPoint(from: event.locationInWindow)
    spatialDragState = SpatialDragState(
      tool: effectiveTool,
      startPt: startPt,
      currentPt: startPt,
      triggeredByOption: optionShortcut && activeSpatialTool == .none
    )
    if let initialNorm = normalizedRect(from: startPt, to: startPt, minPixels: 4.0) {
      spatialOverlayView.updateDraftRect(initialNorm, tool: effectiveTool)
    }
    return true
  }

  private func clampedSpatialPoint(from windowPoint: NSPoint) -> CGPoint {
    let pt = spatialOverlayView.convert(windowPoint, from: nil)
    let w = max(1.0, spatialOverlayView.bounds.width)
    let h = max(1.0, spatialOverlayView.bounds.height)
    return CGPoint(
      x: min(w, max(0.0, pt.x)),
      y: min(h, max(0.0, pt.y))
    )
  }

  private func normalizedRect(from a: CGPoint, to b: CGPoint, minPixels: CGFloat) -> NormalizedOverlayRect? {
    let w = spatialOverlayView.bounds.width
    let h = spatialOverlayView.bounds.height
    guard w >= 16, h >= 16 else { return nil }
    var minX = min(a.x, b.x)
    var minY = min(a.y, b.y)
    var rw = abs(b.x - a.x)
    var rh = abs(b.y - a.y)
    if rw < minPixels {
      let cx = (a.x + b.x) * 0.5
      rw = min(w, minPixels)
      minX = max(0.0, min(w - rw, cx - rw * 0.5))
    }
    if rh < minPixels {
      let cy = (a.y + b.y) * 0.5
      rh = min(h, minPixels)
      minY = max(0.0, min(h - rh, cy - rh * 0.5))
    }
    let nw = max(0.001, min(1.0, Double(rw / w)))
    let nh = max(0.001, min(1.0, Double(rh / h)))
    let nx = max(0.0, min(1.0 - nw, Double(minX / w)))
    let ny = max(0.0, min(1.0 - nh, Double(minY / h)))
    return NormalizedOverlayRect(nx: nx, ny: ny, nw: nw, nh: nh)
  }

  private func finishSpatialDrag(
    tool: SpatialToolMode,
    startPt: CGPoint,
    endPt: CGPoint,
    triggeredByOption: Bool
  ) {
    let vw = spatialOverlayView.bounds.width
    let vh = spatialOverlayView.bounds.height
    guard vw >= 16, vh >= 16 else {
      spatialOverlayView.clearDraftImmediate()
      return
    }

    let rawW = abs(endPt.x - startPt.x)
    let rawH = abs(endPt.y - startPt.y)

    switch tool {
    case .steer:
      // Auto-expand click or tiny < 12×12pt drag into a crisp 48×48pt centered target box
      let targetRect: CGRect
      if rawW < 12.0 && rawH < 12.0 {
        let cx = endPt.x
        let cy = endPt.y
        let side: CGFloat = 48.0
        let x = max(0.0, min(vw - side, cx - side * 0.5))
        let y = max(0.0, min(vh - side, cy - side * 0.5))
        targetRect = CGRect(x: x, y: y, width: min(vw, side), height: min(vh, side))
      } else {
        let x = min(startPt.x, endPt.x)
        let y = min(startPt.y, endPt.y)
        let w = max(12.0, rawW)
        let h = max(12.0, rawH)
        let clampedX = max(0.0, min(vw - min(vw, w), x))
        let clampedY = max(0.0, min(vh - min(vh, h), y))
        targetRect = CGRect(x: clampedX, y: clampedY, width: min(vw, w), height: min(vh, h))
      }
      let nw = max(0.002, min(1.0, Double(targetRect.width / vw)))
      let nh = max(0.002, min(1.0, Double(targetRect.height / vh)))
      let nx = max(0.0, min(1.0 - nw, Double(targetRect.minX / vw)))
      let ny = max(0.0, min(1.0 - nh, Double(targetRect.minY / vh)))
      let norm = NormalizedOverlayRect(nx: nx, ny: ny, nw: nw, nh: nh)
      spatialOverlayView.updateDraftRect(norm, tool: .steer)
      openSteerComposer(for: norm, flippedRect: targetRect)

    case .allowFence, .denyFence:
      spatialOverlayView.clearDraftImmediate()
      guard rawW >= 16.0, rawH >= 16.0 else {
        return
      }
      guard let norm = normalizedRect(from: startPt, to: endPt, minPixels: 16.0) else {
        return
      }
      let kind: SpatialFenceKind = (tool == .allowFence) ? .allow : .deny
      onHudAction(.spatialFenceAdd(kind, norm))
      if !triggeredByOption && activeSpatialTool != .none {
        applySpatialToolOnMain(.none, notify: true)
      }

    case .none:
      spatialOverlayView.clearDraftImmediate()
    }
  }

  private func openSteerComposer(for normRect: NormalizedOverlayRect, flippedRect: CGRect) {
    pendingSteerNormRect = normRect
    let containerBounds = vmViewportContainer.bounds
    let composerW: CGFloat = min(316.0, max(220.0, containerBounds.width - 24.0))
    let composerH: CGFloat = 88.0
    let margin: CGFloat = 10.0

    // Convert flipped (top-left) anchor below/above target box -> AppKit bottom-left container frame
    var flippedTop = flippedRect.maxY + 8.0
    if flippedTop + composerH > containerBounds.height - margin {
      flippedTop = max(margin, flippedRect.minY - composerH - 8.0)
    }
    let x = max(margin, min(containerBounds.width - composerW - margin, flippedRect.minX))
    let cocoaY = max(margin, min(containerBounds.height - composerH - margin, containerBounds.height - (flippedTop + composerH)))

    steerComposerContainer.frame = NSRect(x: round(x), y: round(cocoaY), width: round(composerW), height: composerH)
    steerComposerHeader.frame = NSRect(x: 10, y: composerH - 22, width: composerW - 20, height: 15)
    steerTextField.frame = NSRect(x: 10, y: 38, width: composerW - 20, height: 24)
    steerCancelButton.frame = NSRect(x: composerW - 122, y: 8, width: 52, height: 24)
    steerSendButton.frame = NSRect(x: composerW - 64, y: 8, width: 54, height: 24)

    steerTextField.stringValue = ""
    steerComposerContainer.isHidden = false
    steerComposerContainer.alphaValue = 1.0

    // Focus ONLY the host NSTextField — NEVER enable vmView.capturesSystemKeys!
    vmView.capturesSystemKeys = false
    panel.allowKey = true
    panel.orderFrontRegardless()
    panel.makeKey()
    panel.makeFirstResponder(steerTextField)
  }

  private func submitSteerComposer() {
    guard let rect = pendingSteerNormRect else {
      closeSteerComposer(restoreFocus: true)
      return
    }
    let cleaned = SpatialOverlayState.sanitizeSingleLine(steerTextField.stringValue)
    guard !cleaned.isEmpty else {
      NSSound.beep()
      return
    }
    let bounded = cleaned.count <= SpatialOverlayState.maxInstructionChars
      ? cleaned
      : String(cleaned.prefix(SpatialOverlayState.maxInstructionChars))
    onHudAction(.spatialDirective(rect, bounded))
    closeSteerComposer(restoreFocus: true)
    if activeSpatialTool != .none {
      applySpatialToolOnMain(.none, notify: true)
    }
  }

  private func closeSteerComposer(restoreFocus: Bool) {
    pendingSteerNormRect = nil
    steerTextField.stringValue = ""
    steerComposerContainer.isHidden = true
    steerComposerContainer.alphaValue = 0.0
    spatialOverlayView.clearDraftImmediate()

    if restoreFocus {
      if isHumanControl {
        vmView.capturesSystemKeys = true
        panel.allowKey = true
        panel.makeKey()
        panel.makeFirstResponder(vmView)
      } else {
        vmView.capturesSystemKeys = false
        panel.allowKey = (!isDocked && !humanControlManaged) ? true : false
        panel.makeFirstResponder(nil)
        panel.resignKey()
      }
    }
  }

  func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
    if control === steerTextField {
      if commandSelector == #selector(NSResponder.insertNewline(_:)) {
        submitSteerComposer()
        return true
      }
      if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
        closeSteerComposer(restoreFocus: true)
        return true
      }
    }
    return false
  }

  @objc private func handleSteerComposerSend() {
    submitSteerComposer()
  }

  @objc private func handleSteerComposerCancel() {
    closeSteerComposer(restoreFocus: true)
  }

  // MARK: - Hover-Brake Safety Rail (Zero Focus Steal)

  private func isPointerInsideViewportOnMain() -> Bool {
    guard panel.isVisible,
          panel.alphaValue > 0.01,
          !panel.ignoresMouseEvents,
          mode != .hidden
    else {
      return false
    }
    let boundsInWindow = vmViewportContainer.convert(vmViewportContainer.bounds, to: nil)
    let screenRect = panel.convertToScreen(boundsInWindow)
    return screenRect.contains(NSEvent.mouseLocation)
  }

  /// Restores the host macOS cursor whenever the pointer exits `VZVirtualMachineView`
  /// or focus/control leaves the VM panel. Prevents `Virtualization.framework` from leaving
  /// the host cursor invisible or stuck on a transparent guest cursor when in-VM overlay apps
  /// (e.g. MiniSkydive HUD / synthetic CGEvent pointers) emit cursor updates near exit.
  private func restoreHostCursorOnMain(forceArrow: Bool = true) {
    NSCursor.setHiddenUntilMouseMoves(false)
    NSCursor.unhide()
    if forceArrow && NSCursor.current != NSCursor.arrow {
      NSCursor.arrow.set()
    }
    panel.invalidateCursorRects(for: vmView)
  }

  private func stopOutsideCursorWatchdogOnMain() {
    cursorRestoreFollowupWork?.cancel()
    cursorRestoreFollowupWork = nil
    cursorRestoreTimer?.invalidate()
    cursorRestoreTimer = nil
  }

  private func startOutsideCursorWatchdogOnMain() {
    stopOutsideCursorWatchdogOnMain()

    // Catch delayed Virtio-GPU / guest-overlay cursor packets arriving ~15-60ms after mouseExited
    let followup = DispatchWorkItem { [weak self] in
      guard let self = self else { return }
      self.cursorRestoreFollowupWork = nil
      if !self.isPointerInsideViewportOnMain() {
        self.restoreHostCursorOnMain(forceArrow: true)
      }
    }
    cursorRestoreFollowupWork = followup
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: followup)

    // Keep guarding ONLY while panel remains key and pointer sits outside the VM viewport
    guard panel.isKeyWindow || isHumanControl else { return }
    let timer = Timer(timeInterval: 0.20, repeats: true) { [weak self] t in
      guard let self = self else {
        t.invalidate()
        return
      }
      if self.isPointerInsideViewportOnMain()
        || (!self.panel.isKeyWindow && !self.isHumanControl)
        || !self.panel.isVisible
        || self.panel.alphaValue <= 0.01
      {
        self.stopOutsideCursorWatchdogOnMain()
        return
      }
      self.restoreHostCursorOnMain(forceArrow: true)
    }
    RunLoop.main.add(timer, forMode: .common)
    cursorRestoreTimer = timer
  }

  private func handleViewportMouseEntered() {
    stopOutsideCursorWatchdogOnMain()
    hoverExitDebounceWork?.cancel()
    hoverExitDebounceWork = nil

    let currentlyVisible = isDocked ? isDockVisible : (mode != .hidden)
    guard currentlyVisible,
          mode != .mini,
          !isCompactCard,
          vmState == "running",
          !isHumanControl,
          !isSpotlightHold,
          activeSpatialTool == .none,
          spatialDragState == nil,
          !isSteerComposerOpen,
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
    // Always restore host cursor on viewport exit — including during Human takeover when
    // Hover-Brake is inactive — so guest overlay apps cannot leave the host cursor hidden.
    restoreHostCursorOnMain(forceArrow: true)
    startOutsideCursorWatchdogOnMain()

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

  private func layoutViewportContent(animated _: Bool = false) {
    let clip = vmViewportContainer.bounds
    guard clip.width >= 10, clip.height >= 10 else { return }
    overlayView.visibleViewportRect = nil
    spatialOverlayView.visibleViewportRect = nil
    if vmView.frame != clip {
      vmView.frame = clip
    }
    if spatialOverlayView.frame != clip {
      spatialOverlayView.frame = clip
    }
    if overlayView.frame != clip {
      overlayView.frame = clip
    }
  }

  /// Intercepts ALL interactive pointer/scroll/keyboard events while docked in top-right live PiP
  /// `compactCard` mode so accidental clicks NEVER leak into Guest macOS; left-click directly
  /// emits `ui_action: "exit_process_tree"` to expand back to the full VM desktop.
  private func interceptCompactCardEvent(_ event: NSEvent) -> Bool {
    guard isCompactCard, isDocked, isDockVisible, panel.alphaValue > 0.01, !panel.ignoresMouseEvents else {
      return false
    }
    switch event.type {
    case .leftMouseDown:
      onHudAction(.exitProcessTree)
      return true
    case .leftMouseUp,
         .leftMouseDragged,
         .rightMouseDown,
         .rightMouseUp,
         .rightMouseDragged,
         .otherMouseDown,
         .otherMouseUp,
         .otherMouseDragged,
         .scrollWheel,
         .keyDown,
         .keyUp,
         .flagsChanged:
      return true
    default:
      return false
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
          !isCompactCard,
          vmState == "running",
          !isHumanControl,
          activeSpatialTool == .none,
          spatialDragState == nil,
          !isSteerComposerOpen,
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
    let nextActive = active && currentlyVisible && self.mode != .mini && !self.isCompactCard
    let changed = (self.isHumanControl != nextActive)
    self.isHumanControl = nextActive

    if nextActive {
      self.isSpotlightHold = false
      self.cancelSpatialInteractionOnMain(resetTool: true)
      self.clearHoverBrakeOnMain(emitIfChanged: true)
      self.overlayView.clearImmediate()
      self.viewportHudOverlay.clearAllImmediate()
      self.panel.allowKey = true
      self.vmView.capturesSystemKeys = true
      self.panel.orderFrontRegardless()
      self.panel.makeKey()
      self.panel.makeFirstResponder(self.vmView)
    } else {
      self.dragOutCandidate = nil
      self.vmView.capturesSystemKeys = false
      self.panel.allowKey = false
      self.panel.resignKey()
      self.stopOutsideCursorWatchdogOnMain()
      self.restoreHostCursorOnMain(forceArrow: true)
      if self.isDocked && self.isDockVisible {
        self.panel.orderFrontRegardless()
      }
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
    pinnedOnTop: Bool?,
    compactCard: Bool = false
  ) -> DockFrameState {
    var result = DockFrameState(docked: false, visible: false, windowMode: .full, pinned: true, compactCard: false)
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
        if let validRect = cocoaRect, !compactCard {
          self.lastDockedCocoaRect = validRect
        }
        if !self.isDocked && self.mode == .full && !self.isBorderlessChrome && self.panel.frame.width >= 600 {
          self.savedFullFrame = self.panel.frame
        }

        self.isDocked = true
        self.wasDockedBeforeMini = true
        self.applyDockedVisibility(visible: visible, cocoaRect: cocoaRect, compactCard: compactCard)
        result = DockFrameState(
          docked: true,
          visible: self.isDockVisible,
          windowMode: self.mode,
          pinned: self.isPinned,
          compactCard: self.isCompactCard
        )
      } else {
        // Undock back to standalone floating panel with native HUD topbar & shadow
        self.isDocked = false
        self.isDockVisible = false
        self.wasDockedBeforeMini = false
        self.resetCompactCardChromeOnMain()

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
          compactCard: false
        )
      }
    }
    return result
  }

  func updateState(_ nextState: String) {
    DispatchQueue.main.async {
      self.vmState = nextState
      if nextState != "running" {
        self.dragOutCandidate = nil
        self.isSpotlightHold = false
        self.cancelSpatialInteractionOnMain(resetTool: true)
        self.clearHoverBrakeOnMain(emitIfChanged: true)
        self.overlayView.clearImmediate()
        self.viewportHudOverlay.clearAllImmediate()
        self.viewportHudOverlay.clearMembraneHudImmediate()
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
    dragOutExportQueue.cancelAllOperations()
    dragOutTrackerLock.lock()
    for (_, tracker) in dragOutSessionTrackers {
      tracker.quietFlushWork?.cancel()
      tracker.emitted = true
    }
    dragOutSessionTrackers.removeAll()
    dragOutTrackerLock.unlock()

    runOnMainSync {
      self.dragOutCandidate = nil
      self.isDragOutSessionActive = false
      self.activeDragOutSessionId = nil
      self.isSpotlightHold = false
      self.cancelSpatialInteractionOnMain(resetTool: false)
      self.clearHoverBrakeOnMain(emitIfChanged: false)
      self.stopOutsideCursorWatchdogOnMain()
      self.restoreHostCursorOnMain(forceArrow: true)
      self.spatialOverlayView.clearAllImmediate()
      self.overlayView.clearImmediate()
      self.viewportHudOverlay.clearAllImmediate()
      self.viewportHudOverlay.clearMembraneHudImmediate()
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

  private func applyCompactCardChromeOnMain() {
    panel.isOpaque = false
    panel.backgroundColor = NSColor.clear
    panel.hasShadow = true
    if let contentView = panel.contentView {
      contentView.wantsLayer = true
      contentView.layer?.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0).cgColor
      contentView.layer?.cornerRadius = 12.0
      contentView.layer?.masksToBounds = true
      contentView.layer?.borderWidth = 1.5
      contentView.layer?.borderColor = NSColor(calibratedRed: 0.220, green: 0.741, blue: 0.973, alpha: 0.88).cgColor
    }
    panel.invalidateShadow()
  }

  private func resetCompactCardChromeOnMain() {
    isCompactCard = false
    panel.isOpaque = true
    panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
    panel.hasShadow = !isBorderlessChrome
    if let contentView = panel.contentView {
      contentView.layer?.cornerRadius = 0.0
      contentView.layer?.masksToBounds = false
      contentView.layer?.borderWidth = 0.0
      contentView.layer?.borderColor = nil
    }
  }

  private func applyDockedVisibility(visible: Bool, cocoaRect: NSRect?, compactCard: Bool = false) {
    setBorderlessChrome(true, resizable: false)

    if visible && compactCard {
      // CRITICAL: Disable guest display auto-reconfiguration BEFORE shrinking frame into top-right PiP card
      // so Guest macOS resolution never thrashes while Process Tree view is open!
      if #available(macOS 14.0, *) {
        vmView.automaticallyReconfiguresDisplay = false
      }
      isDockVisible = true
      isCompactCard = true
      mode = .full
      dragOutCandidate = nil
      cancelSpatialInteractionOnMain(resetTool: true)
      clearHoverBrakeOnMain(emitIfChanged: true)
      viewportHudOverlay.clearDropSeamImmediate()
      spatialOverlayView.setCompactMini(true)
      overlayView.setCompactMini(true)
      viewportHudOverlay.setCompactMini(true)
      _ = applyHumanControlOnMain(false, notify: true)
      panel.allowKey = false
      vmView.capturesSystemKeys = false
      panel.ignoresMouseEvents = false
      applyCompactCardChromeOnMain()
      if let rect = cocoaRect, panel.frame != rect {
        panel.setFrame(rect, display: true, animate: false)
      }
      layoutViewportContent(animated: false)
      panel.invalidateShadow()
      let desiredLevel = isPinned ? Self.dockedPinnedWindowLevel : .normal
      if panel.level != desiredLevel {
        panel.level = desiredLevel
      }
      if panel.alphaValue != 1.0 {
        panel.alphaValue = 1.0
      }
      panel.orderFrontRegardless()
    } else if visible {
      isDockVisible = true
      mode = .full
      resetCompactCardChromeOnMain()
      spatialOverlayView.setCompactMini(false)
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
      stopOutsideCursorWatchdogOnMain()
      restoreHostCursorOnMain(forceArrow: true)
      resetCompactCardChromeOnMain()
      mode = .hidden
      dragOutCandidate = nil
      isSpotlightHold = false
      cancelSpatialInteractionOnMain(resetTool: true)
      clearHoverBrakeOnMain(emitIfChanged: true)
      overlayView.clearImmediate()
      viewportHudOverlay.clearAllImmediate()
      viewportHudOverlay.clearMembraneHudImmediate()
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
        applyDockedVisibility(visible: true, cocoaRect: lastDockedCocoaRect, compactCard: false)
      } else {
        mode = .full
        setBorderlessChrome(false, resizable: true)
        resetCompactCardChromeOnMain()
        spatialOverlayView.setCompactMini(false)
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
      resetCompactCardChromeOnMain()
      dragOutCandidate = nil
      cancelSpatialInteractionOnMain(resetTool: true)
      clearHoverBrakeOnMain(emitIfChanged: true)
      viewportHudOverlay.clearDropSeamImmediate()
      setBorderlessChrome(false, resizable: false)
      spatialOverlayView.setCompactMini(true)
      overlayView.setCompactMini(true)
      viewportHudOverlay.setCompactMini(true)
      let screenFrame = (panel.screen ?? NSScreen.main)?.visibleFrame
        ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
      let x = round(max(screenFrame.minX, screenFrame.maxX - Self.miniWidth - Self.miniMargin))
      let y = round(max(screenFrame.minY, screenFrame.maxY - Self.miniHeight - Self.miniMargin))
      let miniRect = NSRect(x: x, y: y, width: Self.miniWidth, height: Self.miniHeight)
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
        applyDockedVisibility(visible: false, cocoaRect: lastDockedCocoaRect, compactCard: false)
      } else {
        // Invisible background parking: keeps VM display active & unthrottled without stealing clicks or focus
        mode = .hidden
        resetCompactCardChromeOnMain()
        dragOutCandidate = nil
        isSpotlightHold = false
        cancelSpatialInteractionOnMain(resetTool: true)
        clearHoverBrakeOnMain(emitIfChanged: true)
        overlayView.clearImmediate()
        viewportHudOverlay.clearAllImmediate()
        viewportHudOverlay.clearMembraneHudImmediate()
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

    // 2b. Standalone full-window compact Spatial Sketch-to-Steer & Visual Geofence buttons
    let showSpatialHud = (!isDocked && mode == .full && vmState == "running")
    steerToolButton.isHidden = !showSpatialHud
    allowFenceButton.isHidden = !showSpatialHud
    denyFenceButton.isHidden = !showSpatialHud
    clearSpatialButton.isHidden = !(showSpatialHud && (spatialFenceCount > 0 || spatialDirectiveCount > 0))
    if showSpatialHud {
      steerToolButton.configure(
        title: "🎯 指引",
        style: activeSpatialTool == .steer ? .accentBlue : .neutral,
        compact: false,
        enabled: true,
        tooltip: "框选目标区域并向 Agent 发送空间指引（或直接按住 ⌥ Option 拖拽）"
      )
      allowFenceButton.configure(
        title: "🚧 绿区",
        style: activeSpatialTool == .allowFence ? .accentEmerald : .neutral,
        compact: false,
        enabled: true,
        tooltip: "在画面上划定允许 Agent 操作的绿色工作围栏"
      )
      denyFenceButton.configure(
        title: "⛔ 红区",
        style: activeSpatialTool == .denyFence ? .accentAmber : .neutral,
        compact: false,
        enabled: true,
        tooltip: "在画面上划定 Agent 禁止触碰的红色禁触围栏"
      )
      if !clearSpatialButton.isHidden {
        let total = spatialFenceCount + spatialDirectiveCount
        clearSpatialButton.configure(
          title: "✕ 清围栏(\(total))",
          style: .muted,
          compact: false,
          enabled: true,
          tooltip: "清除全部电子围栏与空间指引"
        )
      }
    }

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

  @objc private func handleSteerToolClick() {
    let next: SpatialToolMode = (activeSpatialTool == .steer) ? .none : .steer
    applySpatialToolOnMain(next, notify: true)
  }

  @objc private func handleAllowFenceToolClick() {
    let next: SpatialToolMode = (activeSpatialTool == .allowFence) ? .none : .allowFence
    applySpatialToolOnMain(next, notify: true)
  }

  @objc private func handleDenyFenceToolClick() {
    let next: SpatialToolMode = (activeSpatialTool == .denyFence) ? .none : .denyFence
    applySpatialToolOnMain(next, notify: true)
  }

  @objc private func handleClearSpatialClick() {
    cancelSpatialInteractionOnMain(resetTool: true)
    onHudAction(.spatialClearSpatial)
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

  func windowDidBecomeKey(_ notification: Notification) {
    vmView.capturesSystemKeys = isHumanControl && !isSteerComposerOpen
  }

  func windowDidResignKey(_ notification: Notification) {
    vmView.capturesSystemKeys = false
    stopOutsideCursorWatchdogOnMain()
    restoreHostCursorOnMain(forceArrow: true)
  }

  // Clicking the close button hides the panel to background instead of killing the running macOS VM
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    stopOutsideCursorWatchdogOnMain()
    restoreHostCursorOnMain(forceArrow: true)
    applyMode(.hidden, notify: true)
    return false
  }
}
