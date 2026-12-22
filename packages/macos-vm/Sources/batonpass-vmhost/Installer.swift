import Darwin
import Foundation
import Virtualization

#if arch(arm64)

private final class ResumableIpswDownloader: NSObject, URLSessionDataDelegate {
  private let remoteURL: URL
  private let partPath: String
  private let finalPath: String
  private let sem = DispatchSemaphore(value: 0)
  private let stateQueue = DispatchQueue(label: "dev.batonpass.vmhost.download")

  private var session: URLSession?
  private var fileHandle: FileHandle?
  private var existingOffset: Int64 = 0
  private var bytesDone: Int64 = 0
  private var bytesTotal: Int64 = 0
  private var startOffset: Int64 = 0
  private var startTime: Date = Date()
  private var lastEmitTime: Date = .distantPast
  private var finishedError: Error?
  private var alreadyComplete = false
  private var needsFullRestart = false

  init(remoteURL: URL, partPath: String, finalPath: String) {
    self.remoteURL = remoteURL
    self.partPath = partPath
    self.finalPath = finalPath
    super.init()
  }

  func download() throws -> URL {
    // Allow at most 1 automatic restart from byte 0 if server returned 416 for mismatched range
    for attempt in 0..<2 {
      alreadyComplete = false
      needsFullRestart = false
      finishedError = nil
      bytesDone = 0
      bytesTotal = 0

      var st = stat()
      if attempt == 0 && lstat(partPath, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG && st.st_size > 0 {
        existingOffset = Int64(st.st_size)
      } else {
        existingOffset = 0
      }
      startOffset = existingOffset
      bytesDone = existingOffset
      startTime = Date()
      lastEmitTime = .distantPast

      // URLSessionConfiguration.default automatically honors macOS System Proxy / Clash proxy
      let cfg = URLSessionConfiguration.default
      cfg.timeoutIntervalForRequest = 60
      cfg.timeoutIntervalForResource = 60 * 60 * 6 // up to 6 hours for slow links
      cfg.waitsForConnectivity = true
      let delegateQueue = OperationQueue()
      delegateQueue.maxConcurrentOperationCount = 1
      let sess = URLSession(configuration: cfg, delegate: self, delegateQueue: delegateQueue)
      self.session = sess

      var req = URLRequest(url: remoteURL)
      req.httpMethod = "GET"
      if existingOffset > 0 {
        req.setValue("bytes=\(existingOffset)-", forHTTPHeaderField: "Range")
      }

      emitProgress(force: true, note: existingOffset > 0 ? "正在断点续传 macOS 官方镜像…" : "正在连接 Apple 服务器下载 macOS 官方镜像…")

      let task = sess.dataTask(with: req)
      task.resume()
      sem.wait()

      sess.finishTasksAndInvalidate()
      self.session = nil
      closeHandle()

      if needsFullRestart {
        unlink(partPath)
        continue
      }
      if let err = finishedError {
        throw err
      }
      if alreadyComplete || FileManager.default.fileExists(atPath: partPath) {
        emitProgress(force: true, note: "macOS 官方镜像下载完成")
        var finalSt = stat()
        if lstat(finalPath, &finalSt) == 0 {
          if (finalSt.st_mode & S_IFMT) == S_IFLNK {
            throw VmHostError.securityViolation("Refusing to overwrite symlink IPSW path: \(finalPath)")
          }
          if (finalSt.st_mode & S_IFMT) != S_IFREG {
            throw VmHostError.securityViolation("Refusing non-regular file at IPSW path: \(finalPath)")
          }
          unlink(finalPath)
        }
        if rename(partPath, finalPath) != 0 {
          let err = errno
          throw VmHostError.ioError("Failed moving completed IPSW into place: \(String(cString: strerror(err)))")
        }
        return URL(fileURLWithPath: finalPath)
      }
    }
    throw VmHostError.ioError("IPSW download did not complete")
  }

  private func closeHandle() {
    if let fh = fileHandle {
      try? fh.synchronize()
      try? fh.close()
      fileHandle = nil
    }
  }

  private func openFileForWriting(truncate: Bool) throws {
    closeHandle()
    var existing = stat()
    if lstat(partPath, &existing) == 0 && (existing.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink download part file: \(partPath)")
    }
    let flags: Int32 = truncate
      ? (O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW)
      : (O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW)
    let fd = open(partPath, flags, 0o600)
    guard fd >= 0 else {
      let err = errno
      throw VmHostError.ioError("Cannot open download file \(partPath): \(String(cString: strerror(err)))")
    }
    _ = fchmod(fd, 0o600)
    self.fileHandle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
  }

  private func parseTotalFromContentRange(_ header: String?) -> Int64? {
    guard let header = header, let slash = header.lastIndex(of: "/") else { return nil }
    let suffix = header[header.index(after: slash)...].trimmingCharacters(in: .whitespaces)
    return Int64(suffix)
  }

  private func emitProgress(force: Bool, note: String? = nil) {
    let now = Date()
    if !force && now.timeIntervalSince(lastEmitTime) < 0.5 {
      return
    }
    lastEmitTime = now

    let fraction: Double
    if bytesTotal > 0 {
      fraction = min(1.0, max(0.0, Double(bytesDone) / Double(bytesTotal)))
    } else {
      fraction = 0.0
    }

    let elapsed = max(0.1, now.timeIntervalSince(startTime))
    let deltaBytes = max(0, bytesDone - startOffset)
    let mbPerSec = Double(deltaBytes) / (1024.0 * 1024.0) / elapsed
    let doneGb = Double(bytesDone) / (1024.0 * 1024.0 * 1024.0)
    let totalGb = Double(bytesTotal) / (1024.0 * 1024.0 * 1024.0)

    let message: String
    if let note = note {
      message = note
    } else if bytesTotal > 0 {
      message = String(format: "正在下载 macOS 镜像 %.2f / %.2f GB (%.1f MB/s)", doneGb, totalGb, mbPerSec)
    } else {
      message = String(format: "正在下载 macOS 镜像 %.2f GB (%.1f MB/s)", doneGb, mbPerSec)
    }

    var ev: [String: Any] = [
      "event": "progress",
      "phase": "downloading",
      "fraction": fraction,
      "bytesDone": bytesDone,
      "message": message,
    ]
    if bytesTotal > 0 {
      ev["bytesTotal"] = bytesTotal
    }
    JsonEmitter.shared.emit(ev)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let http = response as? HTTPURLResponse else {
      finishedError = VmHostError.ioError("Unexpected non-HTTP response during IPSW download")
      completionHandler(.cancel)
      return
    }

    let status = http.statusCode
    if status == 206 {
      // Partial content: append to existing .part
      if let total = parseTotalFromContentRange(http.value(forHTTPHeaderField: "Content-Range")) {
        bytesTotal = total
      } else if http.expectedContentLength > 0 {
        bytesTotal = existingOffset + http.expectedContentLength
      }
      do {
        try openFileForWriting(truncate: false)
        completionHandler(.allow)
      } catch {
        finishedError = error
        completionHandler(.cancel)
      }
    } else if status == 200 {
      // Server ignored Range or fresh download: truncate and start from 0
      existingOffset = 0
      startOffset = 0
      bytesDone = 0
      bytesTotal = max(0, http.expectedContentLength)
      do {
        try openFileForWriting(truncate: true)
        completionHandler(.allow)
      } catch {
        finishedError = error
        completionHandler(.cancel)
      }
    } else if status == 416 {
      if let total = parseTotalFromContentRange(http.value(forHTTPHeaderField: "Content-Range")),
         total > 0, existingOffset == total
      {
        bytesTotal = total
        bytesDone = total
        alreadyComplete = true
      } else {
        needsFullRestart = true
      }
      completionHandler(.cancel)
    } else {
      finishedError = VmHostError.ioError("Apple IPSW download failed with HTTP \(status)")
      completionHandler(.cancel)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let fh = fileHandle else { return }
    do {
      try fh.write(contentsOf: data)
      bytesDone += Int64(data.count)
      emitProgress(force: false)
    } catch {
      finishedError = VmHostError.ioError("Disk write failed while downloading IPSW: \(error.localizedDescription)")
      dataTask.cancel()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if !alreadyComplete && !needsFullRestart && finishedError == nil, let err = error {
      finishedError = VmHostError.ioError("IPSW download interrupted (resume preserved): \(err.localizedDescription)")
    }
    sem.signal()
  }
}

enum VmInstaller {
  static func createSparseRawDisk(at diskPath: String, sizeBytes: UInt64) throws -> UInt64 {
    // Align to 512-byte block boundary as required by VZDiskImageStorageDeviceAttachment
    let alignedSize = ((sizeBytes + 511) / 512) * 512
    var existing = stat()
    if lstat(diskPath, &existing) == 0 && (existing.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink disk image path: \(diskPath)")
    }
    let fd = open(diskPath, O_RDWR | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else {
      let err = errno
      throw VmHostError.ioError("Failed to create disk image \(diskPath): \(String(cString: strerror(err)))")
    }
    defer { close(fd) }
    _ = fchmod(fd, 0o600)
    guard ftruncate(fd, off_t(alignedSize)) == 0 else {
      let err = errno
      unlink(diskPath)
      throw VmHostError.ioError("Failed to ftruncate sparse disk (\(alignedSize) bytes): \(String(cString: strerror(err)))")
    }
    return alignedSize
  }

  static func run(
    vmDir rawVmDir: String,
    vmId: String,
    name: String,
    cpuCount requestedCpu: Int,
    memoryBytes requestedMemory: UInt64,
    diskSizeBytes requestedDisk: UInt64,
    localIpswPath: String?
  ) throws {
    guard VZVirtualMachine.isSupported else {
      throw VmHostError.unsupportedHost("Apple Virtualization.framework is not supported on this Mac")
    }

    let vmDir = try ensurePrivateDirectory(rawVmDir)
    let vmDirURL = URL(fileURLWithPath: vmDir)
    let downloadDir = vmDirURL.appendingPathComponent(".download").path
    var downloadedByInstaller = false
    let ipswURL: URL

    if let provided = localIpswPath, !provided.isEmpty {
      let trimmedIpsw = provided.trimmingCharacters(in: .whitespacesAndNewlines)
      let expandedIpsw = (trimmedIpsw as NSString).expandingTildeInPath
      var noTrailingIpsw = expandedIpsw
      while noTrailingIpsw.count > 1 && noTrailingIpsw.hasSuffix("/") {
        noTrailingIpsw.removeLast()
      }
      var ipswSt = stat()
      guard lstat(noTrailingIpsw, &ipswSt) == 0 else {
        let err = errno
        throw VmHostError.ioError("Cannot stat local IPSW \(trimmedIpsw): \(String(cString: strerror(err)))")
      }
      if (ipswSt.st_mode & S_IFMT) == S_IFLNK {
        throw VmHostError.securityViolation("Refusing symlink local IPSW path: \(trimmedIpsw)")
      }
      if (ipswSt.st_mode & S_IFMT) != S_IFREG {
        throw VmHostError.invalidArguments("Local IPSW path must be a regular file: \(trimmedIpsw)")
      }
      let canonicalIpsw = try resolveCanonicalRealpath(noTrailingIpsw)
      guard canonicalIpsw.lowercased().hasSuffix(".ipsw") else {
        throw VmHostError.invalidArguments("Local IPSW file must have a .ipsw extension: \(canonicalIpsw)")
      }
      ipswURL = URL(fileURLWithPath: canonicalIpsw)
    } else {
      _ = try ensurePrivateDirectory(downloadDir)
      JsonEmitter.shared.emit([
        "event": "progress",
        "phase": "downloading",
        "fraction": 0.0,
        "message": "正在向 Apple 查询本机最匹配的官方 macOS 恢复镜像…",
      ])
      let info = try Preflight.fetchLatestRestoreImageInfo(timeoutSec: 30)
      guard let urlStr = info["url"] as? String,
            let remoteURL = URL(string: urlStr),
            remoteURL.scheme?.lowercased() == "https"
      else {
        throw VmHostError.securityViolation("Apple restore image metadata missing valid HTTPS download URL")
      }
      let partPath = URL(fileURLWithPath: downloadDir).appendingPathComponent("Restore.ipsw.part").path
      let finalPath = URL(fileURLWithPath: downloadDir).appendingPathComponent("Restore.ipsw").path
      let downloader = ResumableIpswDownloader(remoteURL: remoteURL, partPath: partPath, finalPath: finalPath)
      ipswURL = try downloader.download()
      downloadedByInstaller = true
    }

    JsonEmitter.shared.emit([
      "event": "progress",
      "phase": "installing",
      "fraction": 0.0,
      "message": "正在校验 macOS 恢复镜像并准备虚拟硬件配置…",
    ])

    let loadSem = DispatchSemaphore(value: 0)
    var loadedImage: VZMacOSRestoreImage?
    var loadErr: Error?
    VZMacOSRestoreImage.load(from: ipswURL) { result in
      switch result {
      case .success(let img): loadedImage = img
      case .failure(let err): loadErr = err
      }
      loadSem.signal()
    }
    loadSem.wait()

    if let err = loadErr {
      throw VmHostError.vmError("Failed to load local IPSW image: \(err.localizedDescription)")
    }
    guard let restoreImage = loadedImage,
          let req = restoreImage.mostFeaturefulSupportedConfiguration
    else {
      throw VmHostError.unsupportedHost("The macOS restore image has no supported configuration for this Mac")
    }
    guard req.hardwareModel.isSupported else {
      throw VmHostError.unsupportedHost("Virtual hardware model is not supported on this Mac")
    }

    let cpuCount = max(requestedCpu, req.minimumSupportedCPUCount)
    let memoryBytes = max(requestedMemory, req.minimumSupportedMemorySize)

    // Persist hardware model, machine identifier, auxiliary storage, and sparse raw disk
    let hwURL = vmDirURL.appendingPathComponent("HardwareModel.data")
    let idURL = vmDirURL.appendingPathComponent("MachineIdentifier.data")
    let auxURL = vmDirURL.appendingPathComponent("AuxiliaryStorage.img")
    let diskURL = vmDirURL.appendingPathComponent("disk.img")

    try writePrivateFileAtomically(req.hardwareModel.dataRepresentation, to: hwURL.path)
    let machineId = VZMacMachineIdentifier()
    try writePrivateFileAtomically(machineId.dataRepresentation, to: idURL.path)

    var existingAux = stat()
    if lstat(auxURL.path, &existingAux) == 0 && (existingAux.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink auxiliary storage path: \(auxURL.path)")
    }
    let auxStorage = try VZMacAuxiliaryStorage(
      creatingStorageAt: auxURL,
      hardwareModel: req.hardwareModel,
      options: [.allowOverwrite]
    )
    _ = chmod(auxURL.path, 0o600)

    let provisionedDiskBytes = try createSparseRawDisk(at: diskURL.path, sizeBytes: requestedDisk)

    let vmConfig = try VmRunner.buildMacVmConfiguration(
      hardwareModel: req.hardwareModel,
      machineIdentifier: machineId,
      auxiliaryStorage: auxStorage,
      diskURL: diskURL,
      cpuCount: cpuCount,
      memoryBytes: memoryBytes,
      initialFolders: [],
      audioOutputEnabled: false,
      microphoneEnabled: false
    )

    let vmQueue = DispatchQueue(label: "dev.batonpass.vmhost.installer")
    let installSem = DispatchSemaphore(value: 0)
    var installError: Error?

    let progressTimer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    var installerRef: VZMacOSInstaller?

    vmQueue.async {
      let vm = VZVirtualMachine(configuration: vmConfig, queue: vmQueue)
      let installer = VZMacOSInstaller(virtualMachine: vm, restoringFromImageAt: ipswURL)
      installerRef = installer

      progressTimer.schedule(deadline: .now() + 0.5, repeating: 0.5)
      progressTimer.setEventHandler {
        guard let inst = installerRef else { return }
        let frac = min(1.0, max(0.0, inst.progress.fractionCompleted))
        let pct = Int((frac * 100.0).rounded())
        JsonEmitter.shared.emit([
          "event": "progress",
          "phase": "installing",
          "fraction": frac,
          "message": "正在写入隔离 macOS 系统到稀疏磁盘（\(pct)%）…",
        ])
      }
      progressTimer.resume()

      installer.install { result in
        progressTimer.cancel()
        if case .failure(let err) = result {
          installError = err
        }
        installSem.signal()
      }
    }

    installSem.wait()

    if let err = installError {
      throw VmHostError.vmError("macOS VM installation failed: \(err.localizedDescription)")
    }

    let ov = restoreImage.operatingSystemVersion
    let versionStr = "\(ov.majorVersion).\(ov.minorVersion).\(ov.patchVersion)"
    let bundleCfg = VmBundleConfig(
      vmId: vmId,
      name: name,
      cpuCount: cpuCount,
      memoryBytes: memoryBytes,
      diskSizeBytes: provisionedDiskBytes,
      macosVersion: versionStr,
      buildVersion: restoreImage.buildVersion,
      installedAt: Int64(Date().timeIntervalSince1970 * 1000)
    )
    let cfgData = try JSONEncoder().encode(bundleCfg)
    try writePrivateFileAtomically(cfgData, to: vmDirURL.appendingPathComponent("vm-config.json").path)

    // Immediately clean up temporary downloaded IPSW to reclaim ~15 GB disk space!
    if downloadedByInstaller {
      var dlSt = stat()
      if lstat(downloadDir, &dlSt) == 0,
         (dlSt.st_mode & S_IFMT) == S_IFDIR,
         dlSt.st_uid == getuid()
      {
        try? FileManager.default.removeItem(atPath: downloadDir)
      }
    }

    let usage = diskUsageStats(diskPath: diskURL.path)
    JsonEmitter.shared.emit([
      "event": "installed",
      "vmDir": vmDir,
      "macosVersion": versionStr,
      "buildVersion": restoreImage.buildVersion,
      "diskProvisionedBytes": usage.provisionedBytes,
      "diskUsedBytes": usage.usedBytes,
    ])
  }
}

#else

enum VmInstaller {
  static func run(
    vmDir: String,
    vmId: String,
    name: String,
    cpuCount: Int,
    memoryBytes: UInt64,
    diskSizeBytes: UInt64,
    localIpswPath: String?
  ) throws {
    throw VmHostError.unsupportedHost("macOS Virtualization.framework installer requires Apple Silicon (arm64)")
  }
}

#endif
