import AppKit
import Foundation
import Virtualization

enum VmWindowMode: String {
  case full
  case mini
  case hidden
}

/// Non-activating NSPanel that never steals host focus on programmatic show/update,
/// while permitting human keyboard interaction inside `VZVirtualMachineView` when explicitly clicked in `full` mode.
final class NonActivatingVmPanel: NSPanel {
  var allowKey: Bool = true
  override var canBecomeKey: Bool { allowKey }
  override var canBecomeMain: Bool { false }
}

final class GlassPanelController: NSObject, NSWindowDelegate {
  private let panel: NonActivatingVmPanel
  private let vmView: VZVirtualMachineView
  private(set) var mode: VmWindowMode
  private var savedFullFrame: NSRect
  private let onWindowModeChanged: (VmWindowMode) -> Void

  private static let miniWidth: CGFloat = 380
  private static let miniHeight: CGFloat = 240
  private static let miniMargin: CGFloat = 18

  init(
    title: String,
    initialMode: VmWindowMode,
    onWindowModeChanged: @escaping (VmWindowMode) -> Void
  ) {
    self.mode = initialMode
    self.onWindowModeChanged = onWindowModeChanged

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
    panel.titlebarAppearsTransparent = true
    panel.isMovableByWindowBackground = false
    panel.level = .floating
    panel.hidesOnDeactivate = false
    panel.becomesKeyOnlyIfNeeded = true
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.minSize = NSSize(width: 360, height: 220)
    panel.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 1.0)
    panel.delegate = self

    vmView.autoresizingMask = [.width, .height]
    vmView.capturesSystemKeys = false
    if #available(macOS 14.0, *) {
      vmView.automaticallyReconfiguresDisplay = true
    }

    if let contentView = panel.contentView {
      vmView.frame = contentView.bounds
      contentView.addSubview(vmView)
    }

    applyMode(initialMode, notify: false)
  }

  func attachVirtualMachine(_ vm: VZVirtualMachine) {
    DispatchQueue.main.async {
      self.vmView.virtualMachine = vm
    }
  }

  func setWindowMode(_ next: VmWindowMode) {
    if Thread.isMainThread {
      applyMode(next, notify: true)
    } else {
      DispatchQueue.main.sync {
        self.applyMode(next, notify: true)
      }
    }
  }

  func reveal() {
    setWindowMode(.full)
  }

  func closePanel() {
    if Thread.isMainThread {
      panel.orderOut(nil)
      panel.close()
    } else {
      DispatchQueue.main.sync {
        self.panel.orderOut(nil)
        self.panel.close()
      }
    }
  }

  private func applyMode(_ next: VmWindowMode, notify: Bool) {
    if mode == .full && next != .full && panel.frame.width >= 600 {
      savedFullFrame = panel.frame
    }

    mode = next
    switch next {
    case .full:
      panel.allowKey = true
      panel.ignoresMouseEvents = false
      panel.level = .floating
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
      panel.level = .floating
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

    if notify {
      onWindowModeChanged(next)
    }
  }

  // Clicking the close button hides the panel to background instead of killing the running macOS VM
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    applyMode(.hidden, notify: true)
    return false
  }
}
