import AVFoundation
import AppKit
import Darwin
import Foundation
import Virtualization

#if arch(arm64)

final class VmRunner: NSObject, VZVirtualMachineDelegate {
  private let vmDir: String
  private let controlSockPath: String
  private let authToken: String
  private let toolsDir: String?
  private let bundleConfig: VmBundleConfig
  private let audioOutputEnabled: Bool
  private let requestedMicrophoneEnabled: Bool
  private var effectiveMicrophoneEnabled: Bool = false
  private var micPermissionStatus: String = "not_determined"
  private let vmQueue = DispatchQueue(label: "dev.batonpass.vmhost.vm")
  private let vsockBridge = VsockBridge(port: VsockBridge.defaultPort)

  private var vm: VZVirtualMachine?
  private var panel: GlassPanelController?
  private var controlServer: ControlServer?
  private var currentState: String = "starting"
  private var currentWindowMode: VmWindowMode
  private var isPinned: Bool = true
  private var isDocked: Bool = false
  private var isDockVisible: Bool = false
  private var isHumanControl: Bool = false
  private var activeFolders: [ValidatedFolderShare]
  private var activeFolderCount: Int = 0
  private var pendingChangeCount: Int = 0
  private var pauseToggleInFlight = false
  private var suspendInFlight = false
  private var sigintSource: DispatchSourceSignal?
  private var sigtermSource: DispatchSourceSignal?
  private var shuttingDown = false

  init(
    vmDir rawVmDir: String,
    controlSockPath: String,
    authToken: String,
    initialWindowMode: VmWindowMode,
    initialFolders: [ValidatedFolderShare],
    toolsDir: String? = nil,
    audioOutputOverride: Bool? = nil,
    microphoneOverride: Bool? = nil
  ) throws {
    guard VZVirtualMachine.isSupported else {
      throw VmHostError.unsupportedHost("Apple Virtualization.framework is not supported on this Mac")
    }
    self.vmDir = try ensurePrivateDirectory(rawVmDir)
    self.controlSockPath = controlSockPath
    self.authToken = authToken
    self.toolsDir = toolsDir
    self.bundleConfig = try readVmBundleConfig(vmDir: self.vmDir)
    self.audioOutputEnabled = audioOutputOverride ?? self.bundleConfig.effectiveAudioOutputEnabled
    self.requestedMicrophoneEnabled = microphoneOverride ?? self.bundleConfig.effectiveMicrophoneEnabled
    self.micPermissionStatus = Self.queryMicPermissionStatus(requestIfNotDetermined: false)
    self.currentWindowMode = initialWindowMode
    self.activeFolders = initialFolders
    self.activeFolderCount = initialFolders.count
    super.init()
  }

  static func mapMicAuthStatus(_ status: AVAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not_determined"
    @unknown default: return "unsupported"
    }
  }

  static func queryMicPermissionStatus(requestIfNotDetermined: Bool) -> String {
    let current = AVCaptureDevice.authorizationStatus(for: .audio)
    if current == .notDetermined && requestIfNotDetermined {
      let sem = DispatchSemaphore(value: 0)
      var granted = false
      AVCaptureDevice.requestAccess(for: .audio) { ok in
        granted = ok
        sem.signal()
      }
      let waitRes = sem.wait(timeout: .now() + 10.0)
      if waitRes == .timedOut {
        return mapMicAuthStatus(AVCaptureDevice.authorizationStatus(for: .audio))
      }
      return granted ? "authorized" : mapMicAuthStatus(AVCaptureDevice.authorizationStatus(for: .audio))
    }
    return mapMicAuthStatus(current)
  }

  static func buildAudioDevices(
    audioOutputEnabled: Bool,
    microphoneEnabled: Bool
  ) -> [VZAudioDeviceConfiguration] {
    guard audioOutputEnabled || microphoneEnabled else {
      return []
    }
    let soundDevice = VZVirtioSoundDeviceConfiguration()
    var streams: [VZVirtioSoundDeviceStreamConfiguration] = []
    if audioOutputEnabled {
      let outputStream = VZVirtioSoundDeviceOutputStreamConfiguration()
      outputStream.sink = VZHostAudioOutputStreamSink()
      streams.append(outputStream)
    }
    if microphoneEnabled {
      let inputStream = VZVirtioSoundDeviceInputStreamConfiguration()
      inputStream.source = VZHostAudioInputStreamSource()
      streams.append(inputStream)
    }
    soundDevice.streams = streams
    return [soundDevice]
  }

  static func buildMacVmConfiguration(
    hardwareModel: VZMacHardwareModel,
    machineIdentifier: VZMacMachineIdentifier,
    auxiliaryStorage: VZMacAuxiliaryStorage,
    diskURL: URL,
    cpuCount: Int,
    memoryBytes: UInt64,
    initialFolders: [ValidatedFolderShare],
    toolsDir: String? = nil,
    audioOutputEnabled: Bool = true,
    microphoneEnabled: Bool = false
  ) throws -> VZVirtualMachineConfiguration {
    let platform = VZMacPlatformConfiguration()
    platform.hardwareModel = hardwareModel
    platform.machineIdentifier = machineIdentifier
    platform.auxiliaryStorage = auxiliaryStorage

    let config = VZVirtualMachineConfiguration()
    config.platform = platform
    config.bootLoader = VZMacOSBootLoader()
    config.cpuCount = max(VZVirtualMachineConfiguration.minimumAllowedCPUCount,
                          min(cpuCount, VZVirtualMachineConfiguration.maximumAllowedCPUCount))
    config.memorySize = max(VZVirtualMachineConfiguration.minimumAllowedMemorySize,
                            min(memoryBytes, VZVirtualMachineConfiguration.maximumAllowedMemorySize))

    // Primary sparse disk attachment
    let diskAttachment = try VZDiskImageStorageDeviceAttachment(url: diskURL, readOnly: false)
    config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: diskAttachment)]

    // Graphics device (macOS Retina-ready; dynamically resizes with VZVirtualMachineView)
    let graphics = VZMacGraphicsDeviceConfiguration()
    let scale = Int(NSScreen.main?.backingScaleFactor ?? 2)
    let ppi = scale >= 2 ? 220 : 110
    graphics.displays = [
      VZMacGraphicsDisplayConfiguration(
        widthInPixels: 1440 * max(1, scale),
        heightInPixels: 900 * max(1, scale),
        pixelsPerInch: ppi
      ),
    ]
    config.graphicsDevices = [graphics]

    // Keyboard & Trackpad (native macOS guest input)
    config.keyboards = [VZMacKeyboardConfiguration()]
    config.pointingDevices = [VZMacTrackpadConfiguration()]

    // Entropy + dynamic memory ballooning
    config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    config.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]

    // Network: v0 NAT (Phase 4 hook: swap attachment to VZFileHandleNetworkDeviceAttachment for L4 proxy)
    let netDev = VZVirtioNetworkDeviceConfiguration()
    netDev.attachment = VZNATNetworkDeviceAttachment()
    config.networkDevices = [netDev]

    // Virtio VSOCK device for zero-TCP / zero-SSH authenticated Host <-> Guest Agent bridge (port 52910)
    config.socketDevices = [VZVirtioSocketDeviceConfiguration()]

    // Live hot-swappable shared folders via macOS guest automount tag (/Volumes/My Shared Files)
    let fsConfig = VZVirtioFileSystemDeviceConfiguration(
      tag: VZVirtioFileSystemDeviceConfiguration.macOSGuestAutomountTag
    )
    fsConfig.share = buildDirectoryShare(from: initialFolders, toolsDir: toolsDir)
    config.directorySharingDevices = [fsConfig]

    // Virtual full-duplex audio (Virtio sound: speaker output default ON, microphone input opt-in & TCC-gated)
    config.audioDevices = buildAudioDevices(
      audioOutputEnabled: audioOutputEnabled,
      microphoneEnabled: microphoneEnabled
    )

    try config.validate()
    return config
  }

  static func buildDirectoryMap(
    from folders: [ValidatedFolderShare],
    toolsDir: String? = nil
  ) -> [String: VZSharedDirectory] {
    var map: [String: VZSharedDirectory] = [:]
    for f in folders {
      if f.mountName.lowercased() == "batonpass tools" {
        continue
      }
      map[f.mountName] = VZSharedDirectory(
        url: URL(fileURLWithPath: f.hostPath),
        readOnly: f.readOnly
      )
    }
    if let tDir = toolsDir {
      // Read-only BatonPass Guest Tools share (persists across all live vm.set_folders hot-swaps)
      map["BatonPass Tools"] = VZSharedDirectory(
        url: URL(fileURLWithPath: tDir),
        readOnly: true
      )
    }
    return map
  }

  static func buildDirectoryShare(
    from folders: [ValidatedFolderShare],
    toolsDir: String? = nil
  ) -> VZMultipleDirectoryShare {
    return VZMultipleDirectoryShare(directories: buildDirectoryMap(from: folders, toolsDir: toolsDir))
  }

  func startMainLoop() {
    let app = NSApplication.shared
    // Accessory policy: ZERO Dock icon, pure non-activating floating panel
    app.setActivationPolicy(.accessory)

    installSignalHandlers()

    let panelCtrl = GlassPanelController(
      title: "⬡ \(bundleConfig.name) · macOS \(bundleConfig.macosVersion)",
      initialMode: currentWindowMode,
      initialFolderCount: activeFolderCount,
      onWindowModeChanged: { [weak self] nextMode, nextDocked in
        guard let self = self else { return }
        self.vmQueue.async {
          self.currentWindowMode = nextMode
          self.isDocked = nextDocked
          self.isDockVisible = nextDocked && (nextMode != .hidden)
          self.emitStateEvent(message: "window_mode:\(nextMode.rawValue)")
        }
      },
      onPinChanged: { [weak self] nextPinned in
        guard let self = self else { return }
        self.vmQueue.async {
          self.isPinned = nextPinned
        }
      },
      onHumanControlChanged: { [weak self] nextHumanControl in
        guard let self = self else { return }
        self.vmQueue.async {
          self.isHumanControl = nextHumanControl
        }
      },
      onHudAction: { [weak self] action in
        self?.handleHudAction(action)
      }
    )
    self.panel = panelCtrl
    panelCtrl.onQuerySelectedFiles = { [weak self] timeoutMs in
      guard let self = self else {
        return .failure(code: -32020, message: "VM host shutting down")
      }
      return self.vsockBridge.callGuestHostInternal(
        method: "guest.get_selected_files",
        params: [:],
        timeoutMs: timeoutMs
      )
    }
    panelCtrl.onReadFileChunk = { [weak self] path, offset, length, timeoutMs in
      guard let self = self else {
        return .failure(code: -32020, message: "VM host shutting down")
      }
      return self.vsockBridge.callGuestHostInternal(
        method: "guest.read_file_chunk",
        params: [
          "path": path,
          "offset": Int(offset),
          "length": length,
        ],
        timeoutMs: timeoutMs
      )
    }

    do {
      let srv = try ControlServer(socketPath: controlSockPath, authToken: authToken) { [weak self] method, params in
        guard let self = self else {
          return .failure(code: -32000, message: "VM host shutting down")
        }
        return self.handleRpc(method: method, params: params)
      }
      self.controlServer = srv
      try srv.start()
    } catch {
      JsonEmitter.shared.emit([
        "event": "error",
        "message": "Failed to start VM control UDS server: \(error.localizedDescription)",
      ])
      exit(1)
    }

    bootOrRestoreVm()
    app.run()
  }

  private func installSignalHandlers() {
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)

    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: vmQueue)
    intSrc.setEventHandler { [weak self] in self?.handleProcessSignal() }
    intSrc.resume()
    self.sigintSource = intSrc

    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: vmQueue)
    termSrc.setEventHandler { [weak self] in self?.handleProcessSignal() }
    termSrc.resume()
    self.sigtermSource = termSrc
  }

  private func handleProcessSignal() {
    if shuttingDown { return }
    shuttingDown = true
    controlServer?.stop()
    if let vm = vm, vm.state == .running || vm.state == .paused {
      if vm.canRequestStop {
        try? vm.requestStop()
      }
      vmQueue.asyncAfter(deadline: .now() + 2.0) { [weak self] in
        guard let self = self else { return }
        if let v = self.vm, v.canStop {
          v.stop { _ in self.finishAndExit(code: 0) }
        } else {
          self.finishAndExit(code: 0)
        }
      }
    } else {
      finishAndExit(code: 0)
    }
  }

  private func finishAndExit(code: Int32) {
    vsockBridge.stop()
    controlServer?.stop()
    panel?.closePanel()
    DispatchQueue.main.async {
      NSApplication.shared.terminate(nil)
      exit(code)
    }
  }

  private func bootOrRestoreVm() {
    vmQueue.async { [weak self] in
      guard let self = self else { return }
      do {
        let dirURL = URL(fileURLWithPath: self.vmDir)
        let hwURL = dirURL.appendingPathComponent("HardwareModel.data")
        let idURL = dirURL.appendingPathComponent("MachineIdentifier.data")
        let auxURL = dirURL.appendingPathComponent("AuxiliaryStorage.img")
        let diskURL = dirURL.appendingPathComponent("disk.img")

        let hwData = try readRegularOwnedFile(at: hwURL.path, maxBytes: 1024 * 1024, label: "HardwareModel.data")
        let idData = try readRegularOwnedFile(at: idURL.path, maxBytes: 1024 * 1024, label: "MachineIdentifier.data")
        try assertRegularOwnedFile(at: auxURL.path, label: "AuxiliaryStorage.img")
        try assertRegularOwnedFile(at: diskURL.path, label: "disk.img")

        guard let hwModel = VZMacHardwareModel(dataRepresentation: hwData) else {
          throw VmHostError.ioError("Invalid HardwareModel.data in \(self.vmDir)")
        }
        guard hwModel.isSupported else {
          throw VmHostError.unsupportedHost("Saved HardwareModel is not supported on this Mac")
        }
        guard let machineId = VZMacMachineIdentifier(dataRepresentation: idData) else {
          throw VmHostError.ioError("Invalid MachineIdentifier.data in \(self.vmDir)")
        }
        let auxStorage = VZMacAuxiliaryStorage(contentsOf: auxURL)

        let resolvedMicPerm = Self.queryMicPermissionStatus(
          requestIfNotDetermined: self.requestedMicrophoneEnabled
        )
        let micAttached = self.requestedMicrophoneEnabled && (resolvedMicPerm == "authorized")
        self.micPermissionStatus = resolvedMicPerm
        self.effectiveMicrophoneEnabled = micAttached
        if self.requestedMicrophoneEnabled && !micAttached {
          logStderr(
            "Virtual microphone requested but host micPermission=\(resolvedMicPerm); degrading gracefully without microphone input"
          )
        }

        let vmConfig = try Self.buildMacVmConfiguration(
          hardwareModel: hwModel,
          machineIdentifier: machineId,
          auxiliaryStorage: auxStorage,
          diskURL: diskURL,
          cpuCount: self.bundleConfig.cpuCount,
          memoryBytes: self.bundleConfig.memoryBytes,
          initialFolders: self.activeFolders,
          toolsDir: self.toolsDir,
          audioOutputEnabled: self.audioOutputEnabled,
          microphoneEnabled: micAttached
        )

        let vm = VZVirtualMachine(configuration: vmConfig, queue: self.vmQueue)
        vm.delegate = self
        self.vm = vm
        self.vsockBridge.attach(to: vm)
        self.panel?.attachVirtualMachine(vm)

        let saveURL = dirURL.appendingPathComponent("state.vzsave")
        var saveSt = stat()
        let hasValidSave = lstat(saveURL.path, &saveSt) == 0
          && (saveSt.st_mode & S_IFMT) == S_IFREG
          && saveSt.st_uid == getuid()

        if hasValidSave {
          vm.restoreMachineStateFrom(url: saveURL) { [weak self] restoreErr in
            guard let self = self else { return }
            if let restoreErr = restoreErr {
              logStderr("restoreMachineStateFrom failed (\(restoreErr.localizedDescription)); removing stale save and cold booting")
              unlink(saveURL.path)
              self.coldStart(vm: vm)
              return
            }
            // Restore succeeded — resume VM and remove consumed save state file
            vm.resume { result in
              switch result {
              case .success:
                unlink(saveURL.path)
                self.setState("running")
                self.emitReady(restoredFromSavedState: true)
              case .failure(let err):
                logStderr("resume after restore failed (\(err.localizedDescription)); cold booting")
                unlink(saveURL.path)
                self.coldStart(vm: vm)
              }
            }
          }
        } else {
          self.coldStart(vm: vm)
        }
      } catch {
        self.setState("error")
        JsonEmitter.shared.emit([
          "event": "error",
          "message": "Failed to initialize VM: \(error.localizedDescription)",
        ])
        self.finishAndExit(code: 1)
      }
    }
  }

  private func setState(_ next: String) {
    currentState = next
    panel?.updateState(next)
  }

  private func coldStart(vm: VZVirtualMachine) {
    vm.start { [weak self] result in
      guard let self = self else { return }
      switch result {
      case .success:
        self.setState("running")
        self.emitReady(restoredFromSavedState: false)
      case .failure(let err):
        self.setState("error")
        JsonEmitter.shared.emit([
          "event": "error",
          "message": "VM failed to start: \(err.localizedDescription)",
        ])
        self.finishAndExit(code: 1)
      }
    }
  }

  private func handleHudAction(_ action: VmHudAction) {
    switch action {
    case .openStudio:
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "open_studio",
      ])

    case .redock:
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "redock",
      ])

    case .expandFromMini:
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "expand_from_mini",
      ])

    case .exitProcessTree:
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "exit_process_tree",
      ])

    case .humanTakeoverInput(let trigger):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "human_takeover_input",
        "trigger": trigger,
      ])

    case .hoverBrake(let active):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "hover_brake",
        "active": active,
      ])

    case .spatialDirective(let rect, let instruction):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "spatial_directive",
        "rect": rect.toDict(),
        "instruction": instruction,
      ])

    case .spatialFenceAdd(let kind, let rect):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "spatial_fence_add",
        "kind": kind.rawValue,
        "rect": rect.toDict(),
      ])

    case .spatialClearSpatial:
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "spatial_clear_spatial",
      ])

    case .spatialToolChanged(let tool):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "spatial_tool_changed",
        "tool": tool.rawValue,
      ])

    case .membraneFileDrop(let paths):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "membrane_file_drop",
        "paths": paths,
      ])

    case .membraneFileDragOut(let fileNames):
      JsonEmitter.shared.emit([
        "event": "ui_action",
        "action": "membrane_file_dragout",
        "fileNames": fileNames,
      ])

    case .togglePause:
      vmQueue.async { [weak self] in
        guard let self = self,
              let vm = self.vm,
              !self.shuttingDown,
              !self.suspendInFlight,
              !self.pauseToggleInFlight
        else {
          return
        }
        if vm.state == .running && vm.canPause {
          self.pauseToggleInFlight = true
          vm.pause { result in
            self.pauseToggleInFlight = false
            if case .success = result {
              self.panel?.clearAgentOverlayAsync()
              self.setState("paused")
              self.emitStateEvent(message: "paused")
            } else if case .failure(let err) = result {
              logStderr("HUD pause failed: \(err.localizedDescription)")
            }
          }
        } else if vm.state == .paused && vm.canResume {
          self.pauseToggleInFlight = true
          vm.resume { result in
            self.pauseToggleInFlight = false
            if case .success = result {
              self.setState("running")
              self.emitStateEvent(message: "running")
            } else if case .failure(let err) = result {
              logStderr("HUD resume failed: \(err.localizedDescription)")
            }
          }
        }
      }

    case .suspend:
      executeSuspend { resp in
        if case .failure(_, let msg) = resp {
          logStderr("HUD suspend failed: \(msg)")
        }
      }
    }
  }

  private func emitReady(restoredFromSavedState: Bool) {
    JsonEmitter.shared.emit([
      "event": "vm_ready",
      "pid": Int(getpid()),
      "state": currentState,
      "windowMode": currentWindowMode.rawValue,
      "socketPath": controlSockPath,
      "restoredFromSavedState": restoredFromSavedState,
      "audioOutputEnabled": audioOutputEnabled,
      "microphoneEnabled": effectiveMicrophoneEnabled,
      "micPermission": micPermissionStatus,
    ])
  }

  private func emitStateEvent(message: String? = nil) {
    var ev: [String: Any] = [
      "event": "state",
      "state": currentState,
      "windowMode": currentWindowMode.rawValue,
      "docked": isDocked,
    ]
    if let msg = message {
      ev["message"] = msg
    }
    JsonEmitter.shared.emit(ev)
  }

  // MARK: - VZVirtualMachineDelegate

  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    isHumanControl = false
    panel?.resetHumanControlAsync()
    panel?.clearAgentOverlayAsync()
    setState("stopped")
    emitStateEvent(message: "guest_stopped")
    finishAndExit(code: 0)
  }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
    isHumanControl = false
    panel?.resetHumanControlAsync()
    panel?.clearAgentOverlayAsync()
    setState("error")
    JsonEmitter.shared.emit([
      "event": "error",
      "message": "VM stopped with error: \(error.localizedDescription)",
    ])
    emitStateEvent(message: error.localizedDescription)
    finishAndExit(code: 1)
  }

  // MARK: - JSON-RPC Control Dispatch

  private func handleRpc(method: String, params: [String: Any]) -> RpcResponse {
    switch method {
    case "vm.status":
      return vmQueue.sync { buildStatusPayload() }

    case "vm.set_folders":
      guard let rawFolders = params["folders"] as? [[String: Any]] else {
        return .failure(code: -32602, message: "vm.set_folders requires params.folders array")
      }
      let validated: [ValidatedFolderShare]
      do {
        validated = try HostFolderPolicy.validateFolders(rawFolders)
      } catch {
        return .failure(code: -32010, message: error.localizedDescription)
      }
      return vmQueue.sync {
        guard let vm = self.vm else {
          return .failure(code: -32001, message: "VM not initialized")
        }
        let targetTag = VZVirtioFileSystemDeviceConfiguration.macOSGuestAutomountTag
        guard let fsDev = vm.directorySharingDevices
          .compactMap({ $0 as? VZVirtioFileSystemDevice })
          .first(where: { $0.tag == targetTag })
        else {
          return .failure(code: -32002, message: "VirtioFS automount device not attached")
        }
        // Live hot-swap directory share on running guest — ZERO reboot required!
        // `VZMultipleDirectoryShare.directories` is get-only in Virtualization.framework, so:
        // 1. Skip reassigning `fsDev.share` when the folder set is unchanged (unless `params.force == true`).
        // 2. When changed, reuse existing `VZSharedDirectory` instances for untouched mounts so
        //    sibling mounts (e.g. parallel exploration slots) keep stable host references.
        let forceReset = ControlServer.parseJsonBool(params["force"]) ?? false
        let sameAsActive =
          self.activeFolders.count == validated.count &&
          zip(self.activeFolders, validated).allSatisfy { lhs, rhs in
            lhs.mountName == rhs.mountName &&
              lhs.hostPath == rhs.hostPath &&
              lhs.readOnly == rhs.readOnly
          }
        if forceReset || !sameAsActive {
          let nextDirectories = Self.buildDirectoryMap(from: validated, toolsDir: self.toolsDir)
          if let existingShare = fsDev.share as? VZMultipleDirectoryShare {
            var merged: [String: VZSharedDirectory] = [:]
            let current = existingShare.directories
            for (name, nextDir) in nextDirectories {
              if let prev = current[name],
                 prev.url.standardizedFileURL == nextDir.url.standardizedFileURL,
                 prev.isReadOnly == nextDir.isReadOnly
              {
                merged[name] = prev
              } else {
                merged[name] = nextDir
              }
            }
            fsDev.share = VZMultipleDirectoryShare(directories: merged)
          } else {
            fsDev.share = VZMultipleDirectoryShare(directories: nextDirectories)
          }
        }
        self.activeFolders = validated
        self.activeFolderCount = validated.count
        self.panel?.updateHud(
          activeFolderCount: self.activeFolderCount,
          pendingChangeCount: self.pendingChangeCount
        )
        return .success([
          "ok": true,
          "count": validated.count,
          "folders": validated.map {
            ["mountName": $0.mountName, "hostPath": $0.hostPath, "readOnly": $0.readOnly]
          },
        ])
      }

    case "vm.pause":
      return performAsyncVmOp { vm, done in
        guard !self.shuttingDown && !self.suspendInFlight && !self.pauseToggleInFlight else {
          done(.failure(code: -32003, message: "VM state transition already in progress (\(self.currentState))"))
          return
        }
        if vm.state == .paused {
          self.setState("paused")
          done(.success(["ok": true, "state": "paused"]))
          return
        }
        guard vm.canPause else {
          done(.failure(code: -32003, message: "VM cannot pause in current state (\(self.currentState))"))
          return
        }
        self.pauseToggleInFlight = true
        vm.pause { result in
          self.pauseToggleInFlight = false
          switch result {
          case .success:
            self.panel?.clearAgentOverlayAsync()
            self.setState("paused")
            self.emitStateEvent(message: "paused")
            done(.success(["ok": true, "state": "paused"]))
          case .failure(let err):
            done(.failure(code: -32003, message: "Pause failed: \(err.localizedDescription)"))
          }
        }
      }

    case "vm.resume":
      return performAsyncVmOp { vm, done in
        guard !self.shuttingDown && !self.suspendInFlight && !self.pauseToggleInFlight else {
          done(.failure(code: -32003, message: "VM state transition already in progress (\(self.currentState))"))
          return
        }
        if vm.state == .running {
          self.setState("running")
          done(.success(["ok": true, "state": "running"]))
          return
        }
        guard vm.canResume else {
          done(.failure(code: -32003, message: "VM cannot resume in current state (\(self.currentState))"))
          return
        }
        self.pauseToggleInFlight = true
        vm.resume { result in
          self.pauseToggleInFlight = false
          switch result {
          case .success:
            self.setState("running")
            self.emitStateEvent(message: "running")
            done(.success(["ok": true, "state": "running"]))
          case .failure(let err):
            done(.failure(code: -32003, message: "Resume failed: \(err.localizedDescription)"))
          }
        }
      }

    case "vm.suspend":
      return performSuspend()

    case "vm.stop":
      let force = ControlServer.parseJsonBool(params["force"]) ?? false
      return performStop(force: force)

    case "vm.window_mode":
      guard let modeStr = params["mode"] as? String,
            let nextMode = VmWindowMode(rawValue: modeStr)
      else {
        return .failure(code: -32602, message: "vm.window_mode requires params.mode in 'full' | 'mini' | 'hidden'")
      }
      let nextState = panel?.setWindowMode(nextMode)
      vmQueue.sync {
        self.currentWindowMode = nextState?.windowMode ?? nextMode
        if let st = nextState {
          self.isDocked = st.docked
          self.isDockVisible = st.visible
        }
      }
      return .success([
        "ok": true,
        "windowMode": (nextState?.windowMode ?? nextMode).rawValue,
        "docked": nextState?.docked ?? false,
      ])

    case "vm.reveal":
      let nextState = panel?.reveal()
      vmQueue.sync {
        self.currentWindowMode = nextState?.windowMode ?? .full
        if let st = nextState {
          self.isDocked = st.docked
          self.isDockVisible = st.visible
        }
      }
      return .success([
        "ok": true,
        "windowMode": (nextState?.windowMode ?? .full).rawValue,
        "docked": nextState?.docked ?? false,
      ])

    case "vm.set_dock_frame":
      let dockReq: DockFrameRequest
      switch DockFrameRequest.parse(from: params) {
      case .valid(let parsed):
        dockReq = parsed
      case .invalid(let errMsg):
        return .failure(code: -32602, message: errMsg)
      }

      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      let nextState = panelCtrl.applyDockFrame(
        docked: dockReq.docked,
        visible: dockReq.visible,
        dipRect: dockReq.dipRect,
        pinnedOnTop: dockReq.pinnedOnTop,
        compactCard: dockReq.compactCard
      )
      vmQueue.sync {
        self.isDocked = nextState.docked
        self.isDockVisible = nextState.visible
        self.currentWindowMode = nextState.windowMode
        self.isPinned = nextState.pinned
      }
      return .success([
        "ok": true,
        "docked": nextState.docked,
        "visible": nextState.visible,
        "windowMode": nextState.windowMode.rawValue,
        "pinned": nextState.pinned,
        "compactCard": nextState.compactCard,
      ])

    case "vm.set_hud_info":
      var nextActive: Int?
      var nextPending: Int?
      if let rawActive = params["activeFolderCount"], !(rawActive is NSNull) {
        guard let parsed = ControlServer.parseJsonNonNegativeInt(rawActive) else {
          return .failure(code: -32602, message: "vm.set_hud_info activeFolderCount must be a non-negative integer")
        }
        nextActive = parsed
      }
      if let rawPending = params["pendingChangeCount"], !(rawPending is NSNull) {
        guard let parsed = ControlServer.parseJsonNonNegativeInt(rawPending) else {
          return .failure(code: -32602, message: "vm.set_hud_info pendingChangeCount must be a non-negative integer")
        }
        nextPending = parsed
      }
      return vmQueue.sync {
        if let a = nextActive { self.activeFolderCount = a }
        if let p = nextPending { self.pendingChangeCount = p }
        self.panel?.updateHud(
          activeFolderCount: self.activeFolderCount,
          pendingChangeCount: self.pendingChangeCount
        )
        return .success([
          "ok": true,
          "activeFolderCount": self.activeFolderCount,
          "pendingChangeCount": self.pendingChangeCount,
        ])
      }

    case "vm.set_pin":
      guard let pinned = ControlServer.parseJsonBool(params["pinned"]) else {
        return .failure(code: -32602, message: "vm.set_pin requires boolean params.pinned")
      }
      panel?.setPinned(pinned, notify: false)
      vmQueue.sync { self.isPinned = pinned }
      return .success(["ok": true, "pinned": pinned])

    case "vm.set_human_control":
      guard let active = ControlServer.parseJsonBool(params["active"]) else {
        return .failure(code: -32602, message: "vm.set_human_control requires boolean params.active")
      }
      if active {
        let gate: (allowed: Bool, state: String) = vmQueue.sync {
          let ok = !self.shuttingDown
            && !self.suspendInFlight
            && (self.currentState == "running" || self.currentState == "paused")
          return (ok, self.currentState)
        }
        guard gate.allowed else {
          return .failure(
            code: -32003,
            message: "VM cannot enable human control in current state (\(gate.state))"
          )
        }
      }
      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      let effective = panelCtrl.setHumanControl(active, notify: false)
      vmQueue.sync { self.isHumanControl = effective }
      return .success(["ok": true, "humanControl": effective])

    case "vm.agent_overlay":
      let update: AgentOverlayUpdate
      switch AgentOverlayUpdate.parse(from: params) {
      case .valid(let parsed):
        update = parsed
      case .invalid(let errMsg):
        return .failure(code: -32602, message: errMsg)
      }
      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      if update.clear || !update.visible {
        _ = panelCtrl.applyAgentOverlay(update)
        return .success(["ok": true, "displayed": false, "cleared": true])
      }
      let gate: (allowed: Bool, reason: String?) = vmQueue.sync {
        if self.shuttingDown || self.suspendInFlight {
          return (false, "vm_transitioning")
        }
        if self.currentState != "running" {
          return (false, "vm_not_running")
        }
        if self.isHumanControl {
          return (false, "human_control_active")
        }
        return (true, nil)
      }
      guard gate.allowed else {
        _ = panelCtrl.applyAgentOverlay(AgentOverlayUpdate.clearUpdate)
        return .success([
          "ok": true,
          "displayed": false,
          "suppressed": true,
          "reason": gate.reason ?? "suppressed",
        ])
      }
      let displayed = panelCtrl.applyAgentOverlay(update)
      return .success(["ok": true, "displayed": displayed])

    case "vm.set_spatial_state":
      let parsed: SpatialOverlayState
      switch SpatialOverlayState.parse(from: params) {
      case .valid(let state):
        parsed = state
      case .invalid(let errMsg):
        return .failure(code: -32602, message: errMsg)
      }
      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      panelCtrl.applySpatialState(parsed)
      return .success([
        "ok": true,
        "fenceCount": parsed.fences.count,
        "directiveCount": parsed.directives.count,
        "flashed": parsed.flashBlocked != nil,
      ])

    case "vm.set_spatial_tool":
      guard let rawTool = params["tool"] as? String,
            let tool = SpatialToolMode(rawValue: rawTool)
      else {
        return .failure(
          code: -32602,
          message: "vm.set_spatial_tool requires params.tool in 'none' | 'steer' | 'allowFence' | 'denyFence'"
        )
      }
      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      panelCtrl.setSpatialTool(tool, notify: false)
      return .success([
        "ok": true,
        "tool": tool.rawValue,
      ])

    case "vm.set_membrane_hud":
      let parsed: MembraneHudUpdate
      switch MembraneHudUpdate.parse(from: params) {
      case .valid(let update):
        parsed = update
      case .invalid(let errMsg):
        return .failure(code: -32602, message: errMsg)
      }
      guard let panelCtrl = panel else {
        return .failure(code: -32001, message: "VM panel not initialized")
      }
      panelCtrl.applyMembraneHud(parsed)
      return .success([
        "ok": true,
        "active": parsed.active ?? false,
        "hasBadge": parsed.badge != nil,
        "hasFlashDrop": parsed.flashDrop != nil,
      ])

    case "vm.guest_rpc":
      guard let guestMethod = params["method"] as? String, !guestMethod.isEmpty else {
        return .failure(code: -32602, message: "vm.guest_rpc requires string params.method")
      }
      if VsockBridge.hostInternalOnlyMethods.contains(guestMethod) {
        return .failure(code: -32601, message: "Guest method \(guestMethod) is restricted to host-internal human drag-out only")
      }
      let guestParams: [String: Any]
      if let rawP = params["params"], !(rawP is NSNull) {
        guard let dict = rawP as? [String: Any] else {
          return .failure(code: -32602, message: "vm.guest_rpc params.params must be an object")
        }
        guestParams = dict
      } else {
        guestParams = [:]
      }
      var timeoutMs = 15_000
      if let rawTimeout = params["timeoutMs"], !(rawTimeout is NSNull) {
        guard let parsed = ControlServer.parseJsonNonNegativeInt(rawTimeout, maxValue: 90_000), parsed >= 1_000 else {
          return .failure(code: -32602, message: "vm.guest_rpc timeoutMs must be integer in 1000..90000")
        }
        timeoutMs = parsed
      }
      return vsockBridge.callGuest(method: guestMethod, params: guestParams, timeoutMs: timeoutMs)

    case "vm.guest_call_reply":
      guard let guestReqId = params["guestReqId"] as? String,
            !guestReqId.isEmpty,
            guestReqId.count <= 128
      else {
        return .failure(code: -32602, message: "vm.guest_call_reply requires non-empty string params.guestReqId")
      }
      guard let ok = ControlServer.parseJsonBool(params["ok"]) else {
        return .failure(code: -32602, message: "vm.guest_call_reply requires boolean params.ok")
      }
      var connId: UInt64? = nil
      if let rawConnId = params["connId"], !(rawConnId is NSNull) {
        guard let parsedConnId = ControlServer.parseJsonNonNegativeInt(rawConnId, maxValue: 9_007_199_254_740_991) else {
          return .failure(code: -32602, message: "vm.guest_call_reply params.connId must be a non-negative integer")
        }
        connId = UInt64(parsedConnId)
      }
      let replyResult = params["result"]
      let replyCode = params["code"] as? String
      let replyError = params["error"] as? String
      return vsockBridge.sendGuestCallReply(
        connId: connId,
        guestReqId: guestReqId,
        ok: ok,
        result: replyResult,
        code: replyCode,
        error: replyError
      )

    default:
      return .failure(code: -32601, message: "Method not found: \(method)")
    }
  }

  private func buildStatusPayload() -> RpcResponse {
    let dirURL = URL(fileURLWithPath: vmDir)
    let usage = diskUsageStats(diskPath: dirURL.appendingPathComponent("disk.img").path)
    var saveSt = stat()
    let hasSavedState = lstat(dirURL.appendingPathComponent("state.vzsave").path, &saveSt) == 0
      && (saveSt.st_mode & S_IFMT) == S_IFREG
    let guestSnap = vsockBridge.currentSnapshot()
    let liveMicPerm = Self.queryMicPermissionStatus(requestIfNotDetermined: false)
    micPermissionStatus = liveMicPerm
    var payload: [String: Any] = [
      "state": currentState,
      "vmId": bundleConfig.vmId,
      "name": bundleConfig.name,
      "vmDir": vmDir,
      "diskUsedBytes": usage.usedBytes,
      "diskProvisionedBytes": usage.provisionedBytes,
      "hasSavedState": hasSavedState,
      "cpuCount": bundleConfig.cpuCount,
      "memoryBytes": bundleConfig.memoryBytes,
      "macosVersion": bundleConfig.macosVersion,
      "windowMode": currentWindowMode.rawValue,
      "docked": isDocked,
      "dockVisible": isDockVisible,
      "pinned": isPinned,
      "humanControl": isHumanControl,
      "audioOutputEnabled": audioOutputEnabled,
      "microphoneEnabled": effectiveMicrophoneEnabled,
      "micPermission": liveMicPerm,
      "guestConnected": guestSnap.connected,
      "guestPermissions": guestSnap.permissionsDict(),
      "toolsDirMounted": toolsDir != nil,
      "activeFolderCount": activeFolderCount,
      "pendingChangeCount": pendingChangeCount,
      "folders": activeFolders.map {
        ["mountName": $0.mountName, "hostPath": $0.hostPath, "readOnly": $0.readOnly]
      },
    ]
    if let disp = guestSnap.displaySize {
      payload["guestDisplaySize"] = disp
    }
    return .success(payload)
  }

  private func performAsyncVmOp(
    _ block: @escaping (VZVirtualMachine, @escaping (RpcResponse) -> Void) -> Void
  ) -> RpcResponse {
    let sem = DispatchSemaphore(value: 0)
    var resp: RpcResponse = .failure(code: -32000, message: "VM operation timed out")
    vmQueue.async { [weak self] in
      guard let self = self, let vm = self.vm else {
        resp = .failure(code: -32001, message: "VM not initialized")
        sem.signal()
        return
      }
      block(vm) { r in
        resp = r
        sem.signal()
      }
    }
    _ = sem.wait(timeout: .now() + 60)
    return resp
  }

  private func performSuspend() -> RpcResponse {
    let sem = DispatchSemaphore(value: 0)
    var resp: RpcResponse = .failure(code: -32000, message: "Suspend timed out")
    executeSuspend { result in
      resp = result
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 120)
    return resp
  }

  private func executeSuspend(completion: @escaping (RpcResponse) -> Void) {
    vmQueue.async { [weak self] in
      guard let self = self, let vm = self.vm else {
        completion(.failure(code: -32001, message: "VM not initialized"))
        return
      }
      guard !self.shuttingDown && !self.suspendInFlight && !self.pauseToggleInFlight else {
        completion(.failure(code: -32004, message: "VM state transition already in progress (\(self.currentState))"))
        return
      }
      self.suspendInFlight = true
      self.isHumanControl = false
      self.panel?.resetHumanControlAsync()
      self.panel?.clearAgentOverlayAsync()
      self.setState("suspending")
      self.emitStateEvent(message: "saving_state")

      let saveBlock = {
        let dirURL = URL(fileURLWithPath: self.vmDir)
        let finalSaveURL = dirURL.appendingPathComponent("state.vzsave")
        let tmpSaveURL = dirURL.appendingPathComponent(".state.\(getpid()).\(UUID().uuidString).vzsave.tmp")
        unlink(tmpSaveURL.path)

        vm.saveMachineStateTo(url: tmpSaveURL) { saveErr in
          if let saveErr = saveErr {
            unlink(tmpSaveURL.path)
            self.suspendInFlight = false
            self.setState(vm.state == .paused ? "paused" : "running")
            self.emitStateEvent(message: "suspend_failed")
            completion(.failure(code: -32004, message: "saveMachineStateTo failed: \(saveErr.localizedDescription)"))
            return
          }
          _ = chmod(tmpSaveURL.path, 0o600)
          var existingSave = stat()
          if lstat(finalSaveURL.path, &existingSave) == 0 && (existingSave.st_mode & S_IFMT) == S_IFLNK {
            unlink(tmpSaveURL.path)
            self.suspendInFlight = false
            self.setState(vm.state == .paused ? "paused" : "running")
            self.emitStateEvent(message: "suspend_failed")
            completion(.failure(code: -32010, message: "Refusing to replace symlink state.vzsave"))
            return
          }
          if rename(tmpSaveURL.path, finalSaveURL.path) != 0 {
            let err = errno
            unlink(tmpSaveURL.path)
            self.suspendInFlight = false
            self.setState(vm.state == .paused ? "paused" : "running")
            self.emitStateEvent(message: "suspend_failed")
            completion(.failure(code: -32004, message: "Failed finalizing state.vzsave: \(String(cString: strerror(err)))"))
            return
          }
          self.setState("suspended")
          self.emitStateEvent(message: "suspended")
          completion(.success(["ok": true, "state": "suspended", "hasSavedState": true]))

          // Stop VM and exit cleanly after RPC reply flushes
          self.vmQueue.asyncAfter(deadline: .now() + 0.15) {
            if vm.canStop {
              vm.stop { _ in self.finishAndExit(code: 0) }
            } else {
              self.finishAndExit(code: 0)
            }
          }
        }
      }

      if vm.state == .paused {
        saveBlock()
      } else if vm.canPause {
        vm.pause { result in
          switch result {
          case .success:
            saveBlock()
          case .failure(let err):
            self.suspendInFlight = false
            self.setState("running")
            completion(.failure(code: -32004, message: "Pause before suspend failed: \(err.localizedDescription)"))
          }
        }
      } else {
        self.suspendInFlight = false
        self.setState(vm.state == .paused ? "paused" : "running")
        completion(.failure(code: -32004, message: "VM cannot suspend from state \(self.currentState)"))
      }
    }
  }

  private func performStop(force: Bool) -> RpcResponse {
    return performAsyncVmOp { vm, done in
      self.isHumanControl = false
      self.panel?.resetHumanControlAsync()
      self.panel?.clearAgentOverlayAsync()
      if force {
        guard vm.canStop else {
          self.setState("stopped")
          done(.success(["ok": true, "state": "stopped", "forced": true]))
          self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
          return
        }
        vm.stop { err in
          if let err = err {
            done(.failure(code: -32005, message: "Force stop failed: \(err.localizedDescription)"))
            return
          }
          self.setState("stopped")
          self.emitStateEvent(message: "force_stopped")
          done(.success(["ok": true, "state": "stopped", "forced": true]))
          self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
        }
      } else {
        if vm.canRequestStop {
          do {
            try vm.requestStop()
            done(.success(["ok": true, "state": "stopping", "requested": true]))
            return
          } catch {
            done(.failure(code: -32005, message: "Graceful requestStop failed: \(error.localizedDescription)"))
            return
          }
        }
        // Fallback when paused or not supporting ACPI stop
        if vm.canStop {
          vm.stop { err in
            if let err = err {
              done(.failure(code: -32005, message: "Stop failed: \(err.localizedDescription)"))
              return
            }
            self.setState("stopped")
            self.emitStateEvent(message: "stopped")
            done(.success(["ok": true, "state": "stopped", "forced": true]))
            self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
          }
        } else {
          self.setState("stopped")
          done(.success(["ok": true, "state": "stopped"]))
          self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
        }
      }
    }
  }
}

#else

final class VmRunner {
  init(
    vmDir: String,
    controlSockPath: String,
    authToken: String,
    initialWindowMode: VmWindowMode,
    initialFolders: [ValidatedFolderShare],
    toolsDir: String? = nil,
    audioOutputOverride: Bool? = nil,
    microphoneOverride: Bool? = nil
  ) throws {
    throw VmHostError.unsupportedHost("macOS Virtualization.framework runner requires Apple Silicon (arm64)")
  }

  static func queryMicPermissionStatus(requestIfNotDetermined: Bool) -> String {
    return "unsupported"
  }

  func startMainLoop() {}
}

#endif
