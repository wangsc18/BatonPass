import Darwin
import Foundation
import Virtualization

enum Preflight {
  static func run(fetchRestoreInfo: Bool) -> [String: Any] {
    let profile = collectHostProfile()
    var result: [String: Any] = [
      "ok": true,
      "profile": profile,
    ]

    if fetchRestoreInfo {
      #if arch(arm64)
      guard VZVirtualMachine.isSupported else {
        result["ok"] = false
        result["error"] = "Apple Virtualization.framework is not supported on this host"
        return result
      }
      do {
        let restoreInfo = try fetchLatestRestoreImageInfo(timeoutSec: 20)
        result["restoreImage"] = restoreInfo
      } catch {
        result["ok"] = false
        result["error"] = error.localizedDescription
      }
      #else
      result["ok"] = false
      result["error"] = "macOS Virtualization.framework guests require Apple Silicon (arm64)"
      #endif
    }

    return result
  }

  static func collectHostProfile() -> [String: Any] {
    #if arch(arm64)
    let arch = "arm64"
    #elseif arch(x86_64)
    let arch = "x86_64"
    #else
    let arch = "unknown"
    #endif

    let osVer = ProcessInfo.processInfo.operatingSystemVersion
    let osVersion = "\(osVer.majorVersion).\(osVer.minorVersion).\(osVer.patchVersion)"
    let cpuCores = ProcessInfo.processInfo.processorCount
    let memoryBytes = ProcessInfo.processInfo.physicalMemory
    let freeDiskBytes = availableCapacityBytes(forPath: "/")
    let virtSupported = VZVirtualMachine.isSupported
    let swiftAvailable = checkSwiftAvailable()
    let volumes = enumerateWritableVolumes()

    return [
      "arch": arch,
      "osVersion": osVersion,
      "cpuCores": cpuCores,
      "memoryBytes": memoryBytes,
      "freeDiskBytes": freeDiskBytes,
      "virtualizationSupported": virtSupported,
      "swiftAvailable": swiftAvailable,
      "volumes": volumes,
    ]
  }

  private static func availableCapacityBytes(forPath path: String) -> UInt64 {
    let url = URL(fileURLWithPath: path)
    if let vals = try? url.resourceValues(forKeys: [
      .volumeAvailableCapacityForImportantUsageKey,
      .volumeAvailableCapacityKey,
    ]) {
      if let important = vals.volumeAvailableCapacityForImportantUsage, important > 0 {
        return UInt64(important)
      }
      if let avail = vals.volumeAvailableCapacity, avail > 0 {
        return UInt64(avail)
      }
    }
    var sfs = statfs()
    if statfs(path, &sfs) == 0 {
      return UInt64(sfs.f_bavail) * UInt64(sfs.f_bsize)
    }
    return 0
  }

  private static func isApfsVolume(path: String) -> Bool {
    var sfs = statfs()
    guard statfs(path, &sfs) == 0 else { return false }
    let fsType = withUnsafePointer(to: &sfs.f_fstypename) { ptr -> String in
      ptr.withMemoryRebound(to: CChar.self, capacity: Int(MFSTYPENAMELEN)) { cstr in
        String(cString: cstr)
      }
    }
    return fsType.lowercased() == "apfs"
  }

  private static func enumerateWritableVolumes() -> [[String: Any]] {
    let keys: [URLResourceKey] = [
      .volumeNameKey,
      .volumeAvailableCapacityForImportantUsageKey,
      .volumeAvailableCapacityKey,
      .volumeIsInternalKey,
      .volumeIsRemovableKey,
      .volumeIsReadOnlyKey,
      .volumeIsLocalKey,
    ]
    let urls = FileManager.default.mountedVolumeURLs(
      includingResourceValuesForKeys: keys,
      options: [.skipHiddenVolumes]
    ) ?? []

    var out: [[String: Any]] = []
    var seenPaths = Set<String>()

    for url in urls {
      let volPath = url.path
      guard !seenPaths.contains(volPath) else { continue }
      guard let vals = try? url.resourceValues(forKeys: Set(keys)) else { continue }
      if vals.volumeIsReadOnly == true { continue }
      if vals.volumeIsLocal == false { continue }

      let isInternal = vals.volumeIsInternal ?? (volPath == "/")
      let isRemovable = vals.volumeIsRemovable ?? false
      let isExternal = (volPath != "/") && (!isInternal || isRemovable || volPath.hasPrefix("/Volumes/"))
      let name = vals.volumeName ?? url.lastPathComponent
      let freeBytes = availableCapacityBytes(forPath: volPath)
      let isApfs = isApfsVolume(path: volPath)

      seenPaths.insert(volPath)
      out.append([
        "name": name,
        "path": volPath,
        "freeBytes": freeBytes,
        "isExternal": isExternal,
        "isApfs": isApfs,
      ])
    }

    // Ensure root volume is always present even if filtered by sandbox volume enumeration
    if !seenPaths.contains("/") {
      out.insert([
        "name": "Macintosh HD",
        "path": "/",
        "freeBytes": availableCapacityBytes(forPath: "/"),
        "isExternal": false,
        "isApfs": isApfsVolume(path: "/"),
      ], at: 0)
    }
    return out
  }

  private static func checkSwiftAvailable() -> Bool {
    let fm = FileManager.default
    let candidates = [
      "/Library/Developer/CommandLineTools/usr/bin/swiftc",
      "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc",
      "/usr/bin/swiftc",
    ]
    return candidates.contains { fm.isExecutableFile(atPath: $0) }
  }

  #if arch(arm64)
  static func fetchLatestRestoreImageInfo(timeoutSec: Double) throws -> [String: Any] {
    let sem = DispatchSemaphore(value: 0)
    var fetchedImage: VZMacOSRestoreImage?
    var fetchErr: Error?

    VZMacOSRestoreImage.fetchLatestSupported { result in
      switch result {
      case .success(let image):
        fetchedImage = image
      case .failure(let err):
        fetchErr = err
      }
      sem.signal()
    }

    if sem.wait(timeout: .now() + timeoutSec) == .timedOut {
      throw VmHostError.vmError("Timed out after \(Int(timeoutSec))s fetching latest Apple macOS restore image")
    }
    if let err = fetchErr {
      throw VmHostError.vmError("Failed to fetch latest macOS restore image: \(err.localizedDescription)")
    }
    guard let image = fetchedImage else {
      throw VmHostError.vmError("Apple restore image query returned no image")
    }
    guard let req = image.mostFeaturefulSupportedConfiguration else {
      throw VmHostError.unsupportedHost("No supported macOS VM configuration found for this Mac")
    }

    let ov = image.operatingSystemVersion
    let versionStr = "\(ov.majorVersion).\(ov.minorVersion).\(ov.patchVersion)"
    return [
      "url": image.url.absoluteString,
      "buildVersion": image.buildVersion,
      "operatingSystemVersion": versionStr,
      "minimumSupportedCPUCount": req.minimumSupportedCPUCount,
      "minimumSupportedMemorySize": req.minimumSupportedMemorySize,
    ]
  }
  #endif
}
