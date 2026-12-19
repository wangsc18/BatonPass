import AppKit
import Darwin
import Foundation
import Virtualization

#if arch(arm64)

final class VmRunner: NSObject, VZVirtualMachineDelegate {
  private let vmDir: String
  private let controlSockPath: String
  private let authToken: String
  private let bundleConfig: VmBundleConfig
  private let vmQueue = DispatchQueue(label: "dev.batonpass.vmhost.vm")

  private var vm: VZVirtualMachine?
  private var panel: GlassPanelController?
  private var controlServer: ControlServer?
  private var currentState: String = "starting"
  private var currentWindowMode: VmWindowMode
  private var activeFolders: [ValidatedFolderShare]
  private var sigintSource: DispatchSourceSignal?
  private var sigtermSource: DispatchSourceSignal?
  private var shuttingDown = false

  init(
    vmDir rawVmDir: String,
    controlSockPath: String,
    authToken: String,
    initialWindowMode: VmWindowMode,
    initialFolders: [ValidatedFolderShare]
  ) throws {
    guard VZVirtualMachine.isSupported else {
      throw VmHostError.unsupportedHost("Apple Virtualization.framework is not supported on this Mac")
    }
    self.vmDir = try ensurePrivateDirectory(rawVmDir)
    self.controlSockPath = controlSockPath
    self.authToken = authToken
    self.bundleConfig = try readVmBundleConfig(vmDir: self.vmDir)
    self.currentWindowMode = initialWindowMode
    self.activeFolders = initialFolders
    super.init()
  }

  static func buildMacVmConfiguration(
    hardwareModel: VZMacHardwareModel,
    machineIdentifier: VZMacMachineIdentifier,
    auxiliaryStorage: VZMacAuxiliaryStorage,
    diskURL: URL,
    cpuCount: Int,
    memoryBytes: UInt64,
    initialFolders: [ValidatedFolderShare]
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

    // Live hot-swappable shared folders via macOS guest automount tag (/Volumes/My Shared Files)
    let fsConfig = VZVirtioFileSystemDeviceConfiguration(
      tag: VZVirtioFileSystemDeviceConfiguration.macOSGuestAutomountTag
    )
    fsConfig.share = buildDirectoryShare(from: initialFolders)
    config.directorySharingDevices = [fsConfig]

    try config.validate()
    return config
  }

  static func buildDirectoryShare(from folders: [ValidatedFolderShare]) -> VZMultipleDirectoryShare {
    var map: [String: VZSharedDirectory] = [:]
    for f in folders {
      map[f.mountName] = VZSharedDirectory(
        url: URL(fileURLWithPath: f.hostPath),
        readOnly: f.readOnly
      )
    }
    return VZMultipleDirectoryShare(directories: map)
  }

  func startMainLoop() {
    let app = NSApplication.shared
    // Accessory policy: ZERO Dock icon, pure non-activating floating panel
    app.setActivationPolicy(.accessory)

    installSignalHandlers()

    let panelCtrl = GlassPanelController(
      title: "⬡ \(bundleConfig.name) · macOS \(bundleConfig.macosVersion)",
      initialMode: currentWindowMode,
      onWindowModeChanged: { [weak self] nextMode in
        guard let self = self else { return }
        self.vmQueue.async {
          self.currentWindowMode = nextMode
          self.emitStateEvent(message: "window_mode:\(nextMode.rawValue)")
        }
      }
    )
    self.panel = panelCtrl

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

        let vmConfig = try Self.buildMacVmConfiguration(
          hardwareModel: hwModel,
          machineIdentifier: machineId,
          auxiliaryStorage: auxStorage,
          diskURL: diskURL,
          cpuCount: self.bundleConfig.cpuCount,
          memoryBytes: self.bundleConfig.memoryBytes,
          initialFolders: self.activeFolders
        )

        let vm = VZVirtualMachine(configuration: vmConfig, queue: self.vmQueue)
        vm.delegate = self
        self.vm = vm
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
                self.currentState = "running"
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
        self.currentState = "error"
        JsonEmitter.shared.emit([
          "event": "error",
          "message": "Failed to initialize VM: \(error.localizedDescription)",
        ])
        self.finishAndExit(code: 1)
      }
    }
  }

  private func coldStart(vm: VZVirtualMachine) {
    vm.start { [weak self] result in
      guard let self = self else { return }
      switch result {
      case .success:
        self.currentState = "running"
        self.emitReady(restoredFromSavedState: false)
      case .failure(let err):
        self.currentState = "error"
        JsonEmitter.shared.emit([
          "event": "error",
          "message": "VM failed to start: \(err.localizedDescription)",
        ])
        self.finishAndExit(code: 1)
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
    ])
  }

  private func emitStateEvent(message: String? = nil) {
    var ev: [String: Any] = [
      "event": "state",
      "state": currentState,
      "windowMode": currentWindowMode.rawValue,
    ]
    if let msg = message {
      ev["message"] = msg
    }
    JsonEmitter.shared.emit(ev)
  }

  // MARK: - VZVirtualMachineDelegate

  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    currentState = "stopped"
    emitStateEvent(message: "guest_stopped")
    finishAndExit(code: 0)
  }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
    currentState = "error"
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
        fsDev.share = Self.buildDirectoryShare(from: validated)
        self.activeFolders = validated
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
        if vm.state == .paused {
          self.currentState = "paused"
          done(.success(["ok": true, "state": "paused"]))
          return
        }
        guard vm.canPause else {
          done(.failure(code: -32003, message: "VM cannot pause in current state (\(self.currentState))"))
          return
        }
        vm.pause { result in
          switch result {
          case .success:
            self.currentState = "paused"
            self.emitStateEvent(message: "paused")
            done(.success(["ok": true, "state": "paused"]))
          case .failure(let err):
            done(.failure(code: -32003, message: "Pause failed: \(err.localizedDescription)"))
          }
        }
      }

    case "vm.resume":
      return performAsyncVmOp { vm, done in
        if vm.state == .running {
          self.currentState = "running"
          done(.success(["ok": true, "state": "running"]))
          return
        }
        guard vm.canResume else {
          done(.failure(code: -32003, message: "VM cannot resume in current state (\(self.currentState))"))
          return
        }
        vm.resume { result in
          switch result {
          case .success:
            self.currentState = "running"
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
      let force = (params["force"] as? Bool) ?? false
      return performStop(force: force)

    case "vm.window_mode":
      guard let modeStr = params["mode"] as? String,
            let nextMode = VmWindowMode(rawValue: modeStr)
      else {
        return .failure(code: -32602, message: "vm.window_mode requires params.mode in 'full' | 'mini' | 'hidden'")
      }
      panel?.setWindowMode(nextMode)
      vmQueue.sync { self.currentWindowMode = nextMode }
      return .success(["ok": true, "windowMode": nextMode.rawValue])

    case "vm.reveal":
      panel?.reveal()
      vmQueue.sync { self.currentWindowMode = .full }
      return .success(["ok": true, "windowMode": "full"])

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
    return .success([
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
      "folders": activeFolders.map {
        ["mountName": $0.mountName, "hostPath": $0.hostPath, "readOnly": $0.readOnly]
      },
    ])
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

    vmQueue.async { [weak self] in
      guard let self = self, let vm = self.vm else {
        resp = .failure(code: -32001, message: "VM not initialized")
        sem.signal()
        return
      }
      self.currentState = "suspending"
      self.emitStateEvent(message: "saving_state")

      let saveBlock = {
        let dirURL = URL(fileURLWithPath: self.vmDir)
        let finalSaveURL = dirURL.appendingPathComponent("state.vzsave")
        let tmpSaveURL = dirURL.appendingPathComponent(".state.\(getpid()).\(UUID().uuidString).vzsave.tmp")
        unlink(tmpSaveURL.path)

        vm.saveMachineStateTo(url: tmpSaveURL) { saveErr in
          if let saveErr = saveErr {
            unlink(tmpSaveURL.path)
            self.currentState = vm.state == .paused ? "paused" : "running"
            self.emitStateEvent(message: "suspend_failed")
            resp = .failure(code: -32004, message: "saveMachineStateTo failed: \(saveErr.localizedDescription)")
            sem.signal()
            return
          }
          _ = chmod(tmpSaveURL.path, 0o600)
          var existingSave = stat()
          if lstat(finalSaveURL.path, &existingSave) == 0 && (existingSave.st_mode & S_IFMT) == S_IFLNK {
            unlink(tmpSaveURL.path)
            self.currentState = vm.state == .paused ? "paused" : "running"
            self.emitStateEvent(message: "suspend_failed")
            resp = .failure(code: -32010, message: "Refusing to replace symlink state.vzsave")
            sem.signal()
            return
          }
          if rename(tmpSaveURL.path, finalSaveURL.path) != 0 {
            let err = errno
            unlink(tmpSaveURL.path)
            resp = .failure(code: -32004, message: "Failed finalizing state.vzsave: \(String(cString: strerror(err)))")
            sem.signal()
            return
          }
          self.currentState = "suspended"
          self.emitStateEvent(message: "suspended")
          resp = .success(["ok": true, "state": "suspended", "hasSavedState": true])
          sem.signal()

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
            self.currentState = "running"
            resp = .failure(code: -32004, message: "Pause before suspend failed: \(err.localizedDescription)")
            sem.signal()
          }
        }
      } else {
        resp = .failure(code: -32004, message: "VM cannot suspend from state \(self.currentState)")
        sem.signal()
      }
    }

    _ = sem.wait(timeout: .now() + 120)
    return resp
  }

  private func performStop(force: Bool) -> RpcResponse {
    return performAsyncVmOp { vm, done in
      if force {
        guard vm.canStop else {
          self.currentState = "stopped"
          done(.success(["ok": true, "state": "stopped", "forced": true]))
          self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
          return
        }
        vm.stop { err in
          if let err = err {
            done(.failure(code: -32005, message: "Force stop failed: \(err.localizedDescription)"))
            return
          }
          self.currentState = "stopped"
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
            self.currentState = "stopped"
            self.emitStateEvent(message: "stopped")
            done(.success(["ok": true, "state": "stopped", "forced": true]))
            self.vmQueue.asyncAfter(deadline: .now() + 0.1) { self.finishAndExit(code: 0) }
          }
        } else {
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
    initialFolders: [ValidatedFolderShare]
  ) throws {
    throw VmHostError.unsupportedHost("macOS Virtualization.framework runner requires Apple Silicon (arm64)")
  }

  func startMainLoop() {}
}

#endif
