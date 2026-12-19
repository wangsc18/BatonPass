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
  case togglePause
  case suspend
}

/// Non-activating NSPanel that never steals host focus on programmatic show/update,
/// while permitting human keyboard interaction inside `VZVirtualMachineView` when explicitly clicked in `full` mode.
final class NonActivatingVmPanel: NSPanel {
  var allowKey: Bool = true
  override var canBecomeKey: Bool { allowKey }
  override var canBecomeMain: Bool { false }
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
  private let vmView: VZVirtualMachineView
  private let hudBar = DraggableHudBarView()
  private var hudHeightConstraint: NSLayoutConstraint?

  private let statusDot = NSView()
  private let statusLabel = NSTextField(labelWithString: "启动中")
  private let folderButton = HudPillButton()
  private let pauseButton = HudPillButton()
  private let pinButton = HudPillButton()
  private let modeButton = HudPillButton()
  private let suspendButton = HudPillButton()

  private(set) var mode: VmWindowMode
  private(set) var isPinned: Bool = true
  private var vmState: String = "starting"
  private var activeFolderCount: Int = 0
  private var pendingChangeCount: Int = 0
  private var savedFullFrame: NSRect

  private let onWindowModeChanged: (VmWindowMode) -> Void
  private let onPinChanged: (Bool) -> Void
  private let onHudAction: (VmHudAction) -> Void

  private static let fullHudHeight: CGFloat = 36
  private static let miniHudHeight: CGFloat = 28
  private static let miniWidth: CGFloat = 380
  private static let miniHeight: CGFloat = 240
  private static let miniMargin: CGFloat = 18

  init(
    title: String,
    initialMode: VmWindowMode,
    initialFolderCount: Int = 0,
    onWindowModeChanged: @escaping (VmWindowMode) -> Void,
    onPinChanged: @escaping (Bool) -> Void,
    onHudAction: @escaping (VmHudAction) -> Void
  ) {
    self.mode = initialMode
    self.activeFolderCount = max(0, initialFolderCount)
    self.onWindowModeChanged = onWindowModeChanged
    self.onPinChanged = onPinChanged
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
    panel.minSize = NSSize(width: 360, height: 220)
    panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
    panel.delegate = self

    vmView.translatesAutoresizingMaskIntoConstraints = false
    vmView.capturesSystemKeys = false
    if #available(macOS 14.0, *) {
      vmView.automaticallyReconfiguresDisplay = true
    }

    setupHudBar()

    if let contentView = panel.contentView {
      hudBar.translatesAutoresizingMaskIntoConstraints = false
      contentView.addSubview(hudBar)
      contentView.addSubview(vmView)

      let hudHeight = hudBar.heightAnchor.constraint(equalToConstant: Self.fullHudHeight)
      self.hudHeightConstraint = hudHeight

      NSLayoutConstraint.activate([
        hudBar.topAnchor.constraint(equalTo: contentView.topAnchor),
        hudBar.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
        hudBar.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        hudHeight,

        vmView.topAnchor.constraint(equalTo: hudBar.bottomAnchor),
        vmView.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
        vmView.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        vmView.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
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
    modeButton.target = self
    modeButton.action = #selector(handleModeToggleClick)
    suspendButton.target = self
    suspendButton.action = #selector(handleSuspendClick)

    for btn in [pauseButton, pinButton, modeButton, suspendButton] {
      btn.setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    let rightStack = NSStackView(views: [pauseButton, pinButton, modeButton, suspendButton])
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

  func setWindowMode(_ next: VmWindowMode) {
    runOnMainSync {
      self.applyMode(next, notify: true)
    }
  }

  func reveal() {
    setWindowMode(.full)
  }

  func setPinned(_ pinned: Bool, notify: Bool) {
    runOnMainSync {
      self.applyPinned(pinned, notify: notify)
    }
  }

  func updateState(_ nextState: String) {
    DispatchQueue.main.async {
      self.vmState = nextState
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

  private func applyPinned(_ pinned: Bool, notify: Bool) {
    isPinned = pinned
    if mode != .hidden {
      panel.level = isPinned ? .floating : .normal
    }
    refreshHudControls()
    if notify {
      onPinChanged(pinned)
    }
  }

  private func applyMode(_ next: VmWindowMode, notify: Bool) {
    if mode == .full && next != .full && panel.frame.width >= 600 {
      savedFullFrame = panel.frame
    }

    mode = next
    hudHeightConstraint?.constant = (next == .mini) ? Self.miniHudHeight : Self.fullHudHeight

    switch next {
    case .full:
      panel.allowKey = true
      panel.ignoresMouseEvents = false
      panel.level = isPinned ? .floating : .normal
      panel.styleMask.insert(.resizable)
      panel.setFrame(savedFullFrame, display: true, animate: false)
      panel.alphaValue = 1.0
      panel.orderFrontRegardless()

    case .mini:
      let screenFrame = (panel.screen ?? NSScreen.main)?.visibleFrame
        ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
      let x = round(max(screenFrame.minX, screenFrame.maxX - Self.miniWidth - Self.miniMargin))
      let y = round(max(screenFrame.minY, screenFrame.maxY - Self.miniHeight - Self.miniMargin))
      let miniRect = NSRect(x: x, y: y, width: Self.miniWidth, height: Self.miniHeight)
      panel.allowKey = false
      panel.ignoresMouseEvents = false
      panel.level = isPinned ? .floating : .normal
      panel.styleMask.remove(.resizable)
      panel.setFrame(miniRect, display: true, animate: false)
      panel.alphaValue = 1.0
      panel.orderFrontRegardless()

    case .hidden:
      // Invisible background parking: keeps VM display active & unthrottled without stealing clicks or focus
      panel.allowKey = false
      panel.ignoresMouseEvents = true
      panel.level = .normal
      panel.alphaValue = 0.0
      panel.orderFrontRegardless()
    }

    panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
    panel.standardWindowButton(.zoomButton)?.isHidden = true
    refreshHudControls()
    if notify {
      onWindowModeChanged(next)
    }
  }

  private func refreshHudControls() {
    let isMini = (mode == .mini)
    statusLabel.font = NSFont.systemFont(ofSize: isMini ? 10.5 : 11.5, weight: .semibold)

    // 1. Status dot + label
    switch vmState {
    case "running":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.20, green: 0.83, blue: 0.60, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "运行" : "运行中"
    case "paused":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.75, blue: 0.14, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "冻结" : "⏸ 已冻结"
    case "suspending":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.65, green: 0.55, blue: 0.98, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "挂起" : "💤 挂起中"
    case "starting":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "启动" : "启动中"
    case "suspended":
      statusDot.layer?.backgroundColor = NSColor(calibratedRed: 0.58, green: 0.64, blue: 0.72, alpha: 1.0).cgColor
      statusLabel.stringValue = isMini ? "已挂起" : "已挂起"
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

    // 5. Mini / Expand mode toggle button
    if isMini {
      modeButton.configure(
        title: "↗ 展开",
        style: .accentBlue,
        compact: true,
        enabled: true,
        tooltip: "展开完整隔离 macOS 窗口"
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

    // 6. Suspend button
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

  @objc private func handlePauseToggleClick() {
    onHudAction(.togglePause)
  }

  @objc private func handlePinToggleClick() {
    applyPinned(!isPinned, notify: true)
  }

  @objc private func handleModeToggleClick() {
    applyMode(mode == .mini ? .full : .mini, notify: true)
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
