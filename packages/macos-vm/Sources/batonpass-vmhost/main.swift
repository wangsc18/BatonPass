import AppKit
import Darwin
import Foundation
import Virtualization

// MARK: - Thread-safe NDJSON stdout emitter

final class JsonEmitter {
  static let shared = JsonEmitter()
  private let queue = DispatchQueue(label: "dev.batonpass.vmhost.stdout")

  private init() {
    setvbuf(stdout, nil, _IOLBF, 0)
  }

  func emit(_ object: [String: Any]) {
    queue.sync {
      guard JSONSerialization.isValidJSONObject(object),
            let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
            let line = String(data: data, encoding: .utf8)
      else {
        return
      }
      fputs(line + "\n", stdout)
      fflush(stdout)
    }
  }
}

func logStderr(_ message: String) {
  fputs("[batonpass-vmhost] \(message)\n", stderr)
  fflush(stderr)
}

// MARK: - Shared errors & filesystem helpers

enum VmHostError: LocalizedError {
  case invalidArguments(String)
  case unsupportedHost(String)
  case securityViolation(String)
  case ioError(String)
  case vmError(String)

  var errorDescription: String? {
    switch self {
    case .invalidArguments(let msg): return msg
    case .unsupportedHost(let msg): return msg
    case .securityViolation(let msg): return msg
    case .ioError(let msg): return msg
    case .vmError(let msg): return msg
    }
  }
}

func resolveCanonicalRealpath(_ rawPath: String) throws -> String {
  let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else {
    throw VmHostError.invalidArguments("Path must not be empty")
  }
  let expanded = (trimmed as NSString).expandingTildeInPath
  guard let resolvedPtr = realpath(expanded, nil) else {
    let err = errno
    throw VmHostError.ioError("Path does not exist or cannot be resolved: \(trimmed) (errno=\(err): \(String(cString: strerror(err))))")
  }
  defer { free(resolvedPtr) }
  return String(cString: resolvedPtr)
}

func ensurePrivateDirectory(_ dirPath: String) throws -> String {
  let expanded = (dirPath as NSString).expandingTildeInPath
  let normalized = URL(fileURLWithPath: expanded).standardizedFileURL.path
  var st = stat()
  if lstat(normalized, &st) == 0 {
    if (st.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink directory: \(normalized)")
    }
    if (st.st_mode & S_IFMT) != S_IFDIR {
      throw VmHostError.securityViolation("Expected directory at: \(normalized)")
    }
    if st.st_uid != getuid() {
      throw VmHostError.securityViolation("Directory not owned by current user: \(normalized)")
    }
    if (st.st_mode & 0o077) != 0 {
      throw VmHostError.securityViolation(
        String(format: "Directory has overly broad permissions (0%03o): %@", st.st_mode & 0o777, normalized)
      )
    }
    return normalized
  } else if errno != ENOENT {
    let err = errno
    throw VmHostError.ioError("Cannot stat directory \(normalized): \(String(cString: strerror(err)))")
  }

  try FileManager.default.createDirectory(
    atPath: normalized,
    withIntermediateDirectories: true,
    attributes: [.posixPermissions: 0o700]
  )
  var created = stat()
  guard lstat(normalized, &created) == 0 else {
    throw VmHostError.ioError("Failed to stat created directory: \(normalized)")
  }
  if (created.st_mode & S_IFMT) != S_IFDIR {
    throw VmHostError.securityViolation("Created path is not a directory: \(normalized)")
  }
  if (created.st_mode & 0o077) != 0 {
    if chmod(normalized, 0o700) != 0 {
      throw VmHostError.ioError("Failed to chmod 0700 on \(normalized)")
    }
  }
  return normalized
}

func writePrivateFileAtomically(_ data: Data, to filePath: String) throws {
  let targetURL = URL(fileURLWithPath: filePath).standardizedFileURL
  let targetPath = targetURL.path
  let parentPath = targetURL.deletingLastPathComponent().path
  _ = try ensurePrivateDirectory(parentPath)

  var existing = stat()
  if lstat(targetPath, &existing) == 0 {
    if (existing.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing to overwrite symlink: \(targetPath)")
    }
    if (existing.st_mode & S_IFMT) != S_IFREG {
      throw VmHostError.securityViolation("Refusing to overwrite non-regular file: \(targetPath)")
    }
    if existing.st_uid != getuid() {
      throw VmHostError.securityViolation("Refusing to overwrite foreign-owned file: \(targetPath)")
    }
  }

  let tmpName = ".\(targetURL.lastPathComponent).\(getpid()).\(UUID().uuidString.prefix(8)).tmp"
  let tmpPath = URL(fileURLWithPath: parentPath).appendingPathComponent(tmpName).path
  let fd = open(tmpPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  guard fd >= 0 else {
    let err = errno
    throw VmHostError.ioError("Failed to open temp file \(tmpPath): \(String(cString: strerror(err)))")
  }
  var closed = false
  defer {
    if !closed { close(fd) }
  }

  let writeOk = data.withUnsafeBytes { rawBuf -> Bool in
    guard let base = rawBuf.baseAddress else { return true }
    var written = 0
    while written < rawBuf.count {
      let n = write(fd, base.advanced(by: written), rawBuf.count - written)
      if n <= 0 { return false }
      written += n
    }
    return true
  }
  if !writeOk {
    close(fd)
    closed = true
    unlink(tmpPath)
    throw VmHostError.ioError("Failed writing temp file \(tmpPath)")
  }
  _ = fchmod(fd, 0o600)
  _ = fsync(fd)
  close(fd)
  closed = true

  var preRename = stat()
  if lstat(targetPath, &preRename) == 0 && (preRename.st_mode & S_IFMT) == S_IFLNK {
    unlink(tmpPath)
    throw VmHostError.securityViolation("Refusing to replace symlink: \(targetPath)")
  }
  if rename(tmpPath, targetPath) != 0 {
    let err = errno
    unlink(tmpPath)
    throw VmHostError.ioError("Atomic rename failed (\(targetPath)): \(String(cString: strerror(err)))")
  }
}

func readRegularOwnedFile(at filePath: String, maxBytes: UInt64, label: String) throws -> Data {
  let fd = open(filePath, O_RDONLY | O_NOFOLLOW)
  guard fd >= 0 else {
    let err = errno
    if err == ELOOP {
      throw VmHostError.securityViolation("Refusing symlink \(label): \(filePath)")
    }
    throw VmHostError.ioError("Cannot open \(label) at \(filePath): \(String(cString: strerror(err)))")
  }
  defer { close(fd) }

  var st = stat()
  guard fstat(fd, &st) == 0 else {
    let err = errno
    throw VmHostError.ioError("Cannot fstat \(label) at \(filePath): \(String(cString: strerror(err)))")
  }
  guard (st.st_mode & S_IFMT) == S_IFREG else {
    throw VmHostError.securityViolation("Expected regular file for \(label): \(filePath)")
  }
  guard st.st_uid == getuid() else {
    throw VmHostError.securityViolation("\(label) is not owned by current user: \(filePath)")
  }
  guard st.st_size >= 0 && UInt64(st.st_size) <= maxBytes else {
    throw VmHostError.securityViolation("\(label) exceeds size limit (\(maxBytes) bytes): \(filePath)")
  }

  var data = Data()
  data.reserveCapacity(Int(st.st_size))
  var buf = [UInt8](repeating: 0, count: 8192)
  while true {
    let n = read(fd, &buf, buf.count)
    if n < 0 {
      if errno == EINTR { continue }
      let err = errno
      throw VmHostError.ioError("Failed reading \(label) at \(filePath): \(String(cString: strerror(err)))")
    }
    if n == 0 { break }
    if UInt64(data.count + n) > maxBytes {
      throw VmHostError.securityViolation("\(label) grew past size limit (\(maxBytes) bytes): \(filePath)")
    }
    data.append(contentsOf: buf[0..<n])
  }
  return data
}

func assertRegularOwnedFile(at filePath: String, label: String) throws {
  var st = stat()
  guard lstat(filePath, &st) == 0 else {
    let err = errno
    throw VmHostError.ioError("Missing \(label) at \(filePath): \(String(cString: strerror(err)))")
  }
  if (st.st_mode & S_IFMT) == S_IFLNK {
    throw VmHostError.securityViolation("Refusing symlink \(label): \(filePath)")
  }
  guard (st.st_mode & S_IFMT) == S_IFREG else {
    throw VmHostError.securityViolation("Expected regular file for \(label): \(filePath)")
  }
  guard st.st_uid == getuid() else {
    throw VmHostError.securityViolation("\(label) is not owned by current user: \(filePath)")
  }
}

func diskUsageStats(diskPath: String) -> (usedBytes: UInt64, provisionedBytes: UInt64) {
  var st = stat()
  guard lstat(diskPath, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
    return (0, 0)
  }
  let used = UInt64(max(0, st.st_blocks)) * 512
  let provisioned = UInt64(max(0, st.st_size))
  return (used, provisioned)
}

// MARK: - Swift-side defense-in-depth Host Folder Sandbox Policy

struct ValidatedFolderShare {
  let mountName: String
  let hostPath: String
  let readOnly: Bool
}

enum HostFolderPolicy {
  private static func canonicalHome(override: String? = nil) -> String {
    let raw = override ?? NSHomeDirectory()
    if let resolved = try? resolveCanonicalRealpath(raw) {
      return resolved
    }
    return URL(fileURLWithPath: raw).standardizedFileURL.path
  }

  private static func isSameOrChild(_ candidate: String, of root: String) -> Bool {
    let c = candidate.lowercased()
    let r = root.lowercased()
    if c == r { return true }
    let prefix = r.hasSuffix("/") ? r : r + "/"
    return c.hasPrefix(prefix)
  }

  private static func isAncestor(_ candidate: String, of target: String) -> Bool {
    let c = candidate.lowercased()
    let t = target.lowercased()
    if c == t { return true }
    let prefix = c.hasSuffix("/") ? c : c + "/"
    return t.hasPrefix(prefix)
  }

  /// Defense-in-depth host folder validation in Swift (mirrors `@batonpass/core` folder-sandbox.ts):
  /// - Rejects symlink leaf folders via `lstat` BEFORE calling `realpath` (matches `FolderGrantStore.toActiveVmShares`).
  /// - Resolves canonical path via POSIX `realpath` so parent symlink escapes cannot bypass path checks.
  /// - Uses macOS case-insensitive comparison to block `/SYSTEM` / `~/library/keychains` bypasses.
  /// - Rejects system roots, `$HOME`, other users' `/Users/*`, `/Volumes` itself, and sensitive subtrees (both literal and realpath-resolved, plus any ancestor enclosing them).
  static func validateHostPath(_ rawPath: String, homeOverride: String? = nil) throws -> String {
    let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw VmHostError.invalidArguments("Path must not be empty")
    }
    let expanded = (trimmed as NSString).expandingTildeInPath
    var noTrailing = expanded
    while noTrailing.count > 1 && noTrailing.hasSuffix("/") {
      noTrailing.removeLast()
    }

    var rawSt = stat()
    guard lstat(noTrailing, &rawSt) == 0 else {
      let err = errno
      throw VmHostError.ioError("Cannot stat folder: \(trimmed) (errno=\(err): \(String(cString: strerror(err))))")
    }
    if (rawSt.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink folder: \(trimmed)")
    }
    if (rawSt.st_mode & S_IFMT) != S_IFDIR {
      throw VmHostError.invalidArguments("Shared path is not a directory: \(trimmed)")
    }

    let canonical = try resolveCanonicalRealpath(noTrailing)

    var st = stat()
    guard lstat(canonical, &st) == 0 else {
      throw VmHostError.ioError("Cannot stat folder: \(canonical)")
    }
    if (st.st_mode & S_IFMT) == S_IFLNK {
      throw VmHostError.securityViolation("Refusing symlink folder: \(canonical)")
    }
    if (st.st_mode & S_IFMT) != S_IFDIR {
      throw VmHostError.invalidArguments("Shared path is not a directory: \(canonical)")
    }

    let home = canonicalHome(override: homeOverride)
    let lowerCanonical = canonical.lowercased()

    // 1. Forbidden exact roots (case-insensitive for APFS)
    let forbiddenExact: Set<String> = [
      "/",
      "/users",
      "/volumes",
      home.lowercased(),
    ]
    if forbiddenExact.contains(lowerCanonical) {
      throw VmHostError.securityViolation("Refusing forbidden root folder: \(canonical)")
    }

    // 1b. Reject other users' home directories under /Users/*
    if lowerCanonical.hasPrefix("/users/") && !isSameOrChild(canonical, of: home) {
      throw VmHostError.securityViolation("Refusing another user's directory: \(canonical)")
    }

    // 2. Forbidden system subtrees (exact or any child)
    let forbiddenSystemSubtrees = [
      "/System",
      "/Library",
      "/Applications",
      "/private",
      "/etc",
      "/var",
      "/usr",
      "/bin",
      "/sbin",
      "/dev",
      "/cores",
      "/opt",
    ]
    for root in forbiddenSystemSubtrees {
      if isSameOrChild(canonical, of: root) {
        throw VmHostError.securityViolation("Refusing system directory: \(canonical)")
      }
    }

    // 3. Forbidden sensitive user subtrees (reject exact, any child inside them, OR any ancestor enclosing them)
    let sensitiveRelative = [
      ".ssh",
      ".gnupg",
      ".aws",
      ".kube",
      ".docker",
      ".config/gcloud",
      ".batonpass",
      "Library/Keychains",
      "Library/Safari",
      "Library/Messages",
      "Library/Mail",
      "Library/Cookies",
      "Library/Application Support/Google/Chrome",
      "Library/Application Support/Arc",
      "Library/Application Support/BatonPass",
    ]
    for rel in sensitiveRelative {
      let sensitiveFull = URL(fileURLWithPath: home).appendingPathComponent(rel).standardizedFileURL.path
      var targets = [sensitiveFull]
      if let resolvedTarget = try? resolveCanonicalRealpath(sensitiveFull),
         resolvedTarget.lowercased() != sensitiveFull.lowercased()
      {
        targets.append(resolvedTarget)
      }
      for target in targets {
        if isSameOrChild(canonical, of: target) {
          throw VmHostError.securityViolation("Refusing sensitive directory: \(canonical)")
        }
        if isAncestor(canonical, of: target) {
          throw VmHostError.securityViolation("Refusing ancestor of sensitive directory (\(rel)): \(canonical)")
        }
      }
    }

    return canonical
  }

  static func validateMountName(_ rawName: String) throws -> String {
    let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 120 else {
      throw VmHostError.invalidArguments("Invalid mountName length: \"\(rawName)\"")
    }
    guard trimmed != ".", trimmed != "..", !trimmed.contains("/"), !trimmed.contains("\0") else {
      throw VmHostError.securityViolation("Invalid mountName characters: \"\(rawName)\"")
    }
    if trimmed.lowercased() == "batonpass tools" {
      throw VmHostError.securityViolation("mountName \"BatonPass Tools\" is reserved for read-only BatonPass Guest Tools")
    }
    do {
      try VZMultipleDirectoryShare.validateName(trimmed)
    } catch {
      throw VmHostError.invalidArguments("VZMultipleDirectoryShare rejected mountName \"\(trimmed)\": \(error.localizedDescription)")
    }
    return trimmed
  }

  static func validateFolders(_ items: [[String: Any]]) throws -> [ValidatedFolderShare] {
    var out: [ValidatedFolderShare] = []
    var seenNames = Set<String>()
    for item in items {
      guard let rawMount = item["mountName"] as? String,
            let rawHost = item["hostPath"] as? String
      else {
        throw VmHostError.invalidArguments("Each folder entry requires string mountName and hostPath")
      }
      let readOnly = (item["readOnly"] as? Bool) ?? true
      let mountName = try validateMountName(rawMount)
      let lower = mountName.lowercased()
      guard !seenNames.contains(lower) else {
        throw VmHostError.invalidArguments("Duplicate mountName: \(mountName)")
      }
      seenNames.insert(lower)
      let canonicalPath = try validateHostPath(rawHost)
      out.append(ValidatedFolderShare(mountName: mountName, hostPath: canonicalPath, readOnly: readOnly))
    }
    return out
  }
}

// MARK: - Persisted VM Bundle Config

struct VmBundleConfig: Codable {
  let vmId: String
  let name: String
  let cpuCount: Int
  let memoryBytes: UInt64
  let diskSizeBytes: UInt64
  let macosVersion: String
  let buildVersion: String
  let installedAt: Int64
  let audioOutputEnabled: Bool?
  let microphoneEnabled: Bool?

  var effectiveAudioOutputEnabled: Bool { audioOutputEnabled ?? true }
  var effectiveMicrophoneEnabled: Bool { microphoneEnabled ?? false }

  init(
    vmId: String,
    name: String,
    cpuCount: Int,
    memoryBytes: UInt64,
    diskSizeBytes: UInt64,
    macosVersion: String,
    buildVersion: String,
    installedAt: Int64,
    audioOutputEnabled: Bool? = true,
    microphoneEnabled: Bool? = false
  ) {
    self.vmId = vmId
    self.name = name
    self.cpuCount = cpuCount
    self.memoryBytes = memoryBytes
    self.diskSizeBytes = diskSizeBytes
    self.macosVersion = macosVersion
    self.buildVersion = buildVersion
    self.installedAt = installedAt
    self.audioOutputEnabled = audioOutputEnabled
    self.microphoneEnabled = microphoneEnabled
  }
}

func readVmBundleConfig(vmDir: String) throws -> VmBundleConfig {
  let cfgPath = URL(fileURLWithPath: vmDir).appendingPathComponent("vm-config.json").path
  let data = try readRegularOwnedFile(at: cfgPath, maxBytes: 64 * 1024, label: "vm-config.json")
  return try JSONDecoder().decode(VmBundleConfig.self, from: data)
}

// MARK: - CLI Argument Parser & Entry Point

func parseCliFlags(_ args: [String]) throws -> (flags: Set<String>, options: [String: String], positional: [String]) {
  var flags = Set<String>()
  var options: [String: String] = [:]
  var positional: [String] = []
  var i = 0
  while i < args.count {
    let a = args[i]
    if a == "--token" || a.hasPrefix("--token=") {
      throw VmHostError.securityViolation("Refusing --token CLI flag; pass token strictly via BATONPASS_VM_TOKEN env var")
    }
    if a.hasPrefix("--") {
      if let eq = a.firstIndex(of: "=") {
        let key = String(a[..<eq])
        let val = String(a[a.index(after: eq)...])
        options[key] = val
      } else if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
        // Known value-taking options
        let valueOptions: Set<String> = [
          "--vm-dir", "--cpu", "--memory-mb", "--disk-gb", "--ipsw",
          "--control-sock", "--window-mode", "--folders-json", "--tools-dir", "--name", "--vm-id",
          "--payload-bytes", "--in-flight",
        ]
        if valueOptions.contains(a) {
          options[a] = args[i + 1]
          i += 1
        } else {
          flags.insert(a)
        }
      } else {
        flags.insert(a)
      }
    } else {
      positional.append(a)
    }
    i += 1
  }
  return (flags, options, positional)
}

func printUsage() {
  let text = """
  Usage:
    batonpass-vmhost preflight [--fetch-restore-info]
    batonpass-vmhost install --vm-dir <dir> --cpu <n> --memory-mb <mb> --disk-gb <gb> [--ipsw <localPath>]
    batonpass-vmhost run --vm-dir <dir> --control-sock <udsPath> [--window-mode full|mini|hidden] [--tools-dir <dir>] [--enable-audio|--disable-audio] [--enable-mic|--disable-mic]
    batonpass-vmhost check-folder <path>
    batonpass-vmhost check-overlay <json>
    batonpass-vmhost check-dock <json>
    batonpass-vmhost check-spatial <json>
    batonpass-vmhost check-membrane <json>
    batonpass-vmhost check-dragout-name <rawName>
    batonpass-vmhost check-guest-call <json|-> [--payload-bytes <n>] [--in-flight <n>]
    batonpass-vmhost check-audio [--enable-audio|--disable-audio] [--enable-mic|--disable-mic]
  """
  fputs(text + "\n", stderr)
}

let rawArgs = Array(CommandLine.arguments.dropFirst())
guard let subcommand = rawArgs.first else {
  printUsage()
  exit(2)
}

do {
  let parsed = try parseCliFlags(Array(rawArgs.dropFirst()))

  switch subcommand {
  case "preflight":
    let fetchRestore = parsed.flags.contains("--fetch-restore-info")
    let payload = Preflight.run(fetchRestoreInfo: fetchRestore)
    JsonEmitter.shared.emit(payload)
    exit(0)

  case "check-folder":
    guard let targetPath = parsed.positional.first else {
      throw VmHostError.invalidArguments("check-folder requires a <path> argument")
    }
    do {
      let canonical = try HostFolderPolicy.validateHostPath(targetPath)
      JsonEmitter.shared.emit(["ok": true, "canonicalPath": canonical])
      exit(0)
    } catch {
      JsonEmitter.shared.emit(["ok": false, "error": error.localizedDescription])
      exit(1)
    }

  case "check-overlay":
    guard let rawJson = parsed.positional.first, rawJson.utf8.count <= 65_536,
          let data = rawJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      JsonEmitter.shared.emit(["ok": false, "error": "check-overlay requires a valid JSON object argument (<= 64 KiB)"])
      exit(1)
    }
    switch AgentOverlayUpdate.parse(from: obj) {
    case .valid(let parsedUpdate):
      var resp: [String: Any] = [
        "ok": true,
        "visible": parsedUpdate.visible,
        "clear": parsedUpdate.clear,
        "pulse": parsedUpdate.pulse,
        "doublePulse": parsedUpdate.doublePulse,
        "preview": parsedUpdate.preview,
        "spotlight": parsedUpdate.spotlight,
        "activityCount": parsedUpdate.activity?.count ?? -1,
      ]
      if let hb = parsedUpdate.hoverBrake { resp["hoverBrake"] = hb }
      if let k = parsedUpdate.kind { resp["kind"] = k }
      if let ap = parsedUpdate.actionPhase { resp["actionPhase"] = ap }
      if let b = parsedUpdate.badge { resp["badge"] = b }
      if let nx = parsedUpdate.nx, let ny = parsedUpdate.ny {
        resp["nx"] = nx
        resp["ny"] = ny
      }
      if let fx = parsedUpdate.fromNx, let fy = parsedUpdate.fromNy {
        resp["fromNx"] = fx
        resp["fromNy"] = fy
      }
      if let tr = parsedUpdate.targetRect {
        resp["targetRect"] = ["nx": tr.nx, "ny": tr.ny, "nw": tr.nw, "nh": tr.nh]
      }
      JsonEmitter.shared.emit(resp)
      exit(0)
    case .invalid(let errMsg):
      JsonEmitter.shared.emit(["ok": false, "error": errMsg])
      exit(1)
    }

  case "check-dock":
    guard let rawJson = parsed.positional.first, rawJson.utf8.count <= 65_536,
          let data = rawJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      JsonEmitter.shared.emit(["ok": false, "error": "check-dock requires a valid JSON object argument (<= 64 KiB)"])
      exit(1)
    }
    switch DockFrameRequest.parse(from: obj) {
    case .valid(let req):
      var resp: [String: Any] = [
        "ok": true,
        "docked": req.docked,
        "visible": req.visible,
        "compactCard": req.compactCard,
      ]
      if let pin = req.pinnedOnTop { resp["pinnedOnTop"] = pin }
      if let rect = req.dipRect {
        resp["rect"] = ["x": rect.x, "y": rect.y, "width": rect.width, "height": rect.height]
      }
      JsonEmitter.shared.emit(resp)
      exit(0)
    case .invalid(let errMsg):
      JsonEmitter.shared.emit(["ok": false, "error": errMsg])
      exit(1)
    }

  case "check-spatial":
    guard let rawJson = parsed.positional.first, rawJson.utf8.count <= 65_536,
          let data = rawJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      JsonEmitter.shared.emit(["ok": false, "error": "check-spatial requires a valid JSON object argument (<= 64 KiB)"])
      exit(1)
    }
    switch SpatialOverlayState.parse(from: obj) {
    case .valid(let state):
      var resp: [String: Any] = [
        "ok": true,
        "fenceCount": state.fences.count,
        "directiveCount": state.directives.count,
        "hasFlashBlocked": state.flashBlocked != nil,
      ]
      if let firstFence = state.fences.first {
        resp["firstFenceKind"] = firstFence.kind.rawValue
        if let lbl = firstFence.label { resp["firstFenceLabel"] = lbl }
      }
      if let firstDir = state.directives.first {
        resp["firstDirectiveStatus"] = firstDir.status.rawValue
        resp["firstDirectiveInstruction"] = firstDir.instruction
      }
      if let flash = state.flashBlocked {
        var f: [String: Any] = ["nx": flash.nx, "ny": flash.ny]
        if let r = flash.reason { f["reason"] = r }
        resp["flashBlocked"] = f
      }
      JsonEmitter.shared.emit(resp)
      exit(0)
    case .invalid(let errMsg):
      JsonEmitter.shared.emit(["ok": false, "error": errMsg])
      exit(1)
    }

  case "check-membrane":
    guard let rawJson = parsed.positional.first, rawJson.utf8.count <= 65_536,
          let data = rawJson.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      JsonEmitter.shared.emit(["ok": false, "error": "check-membrane requires a valid JSON object argument (<= 64 KiB)"])
      exit(1)
    }
    switch MembraneHudUpdate.parse(from: obj) {
    case .valid(let update):
      var resp: [String: Any] = [
        "ok": true,
        "active": update.active ?? false,
        "hasActive": update.active != nil,
      ]
      if let b = update.badge { resp["badge"] = b }
      if let f = update.flashDrop { resp["flashDrop"] = f }
      JsonEmitter.shared.emit(resp)
      exit(0)
    case .invalid(let errMsg):
      JsonEmitter.shared.emit(["ok": false, "error": errMsg])
      exit(1)
    }

  case "check-dragout-name":
    guard let rawName = parsed.positional.first else {
      JsonEmitter.shared.emit(["ok": false, "error": "check-dragout-name requires a <rawName> argument"])
      exit(1)
    }
    let sanitized = GlassPanelController.sanitizeExportFileName(rawName)
    JsonEmitter.shared.emit([
      "ok": true,
      "sanitized": sanitized,
      "utf8Bytes": sanitized.utf8.count,
    ])
    exit(0)

  case "check-guest-call", "--check-guest-call-policy":
    let rawData: Data
    if let arg = parsed.positional.first, arg != "-" {
      guard arg.utf8.count <= 3 * 1024 * 1024, let d = arg.data(using: .utf8) else {
        JsonEmitter.shared.emit(["ok": false, "code": "INVALID_JSON", "error": "check-guest-call requires a valid UTF-8 JSON object"])
        exit(1)
      }
      rawData = d
    } else {
      let stdinData = FileHandle.standardInput.readData(ofLength: 3 * 1024 * 1024 + 1)
      guard !stdinData.isEmpty, stdinData.count <= 3 * 1024 * 1024 else {
        JsonEmitter.shared.emit(["ok": false, "code": "INVALID_JSON", "error": "check-guest-call requires JSON input via argument or stdin"])
        exit(1)
      }
      rawData = stdinData
    }
    guard let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
      JsonEmitter.shared.emit(["ok": false, "code": "INVALID_JSON", "error": "check-guest-call input is not a JSON object"])
      exit(1)
    }
    let byteCount: Int
    if let overrideStr = parsed.options["--payload-bytes"], let overrideVal = Int(overrideStr) {
      byteCount = overrideVal
    } else {
      byteCount = rawData.count
    }
    let inFlightCount: Int
    if let inFlightStr = parsed.options["--in-flight"], let inFlightVal = Int(inFlightStr), inFlightVal >= 0 {
      inFlightCount = inFlightVal
    } else {
      inFlightCount = 0
    }
    switch VsockBridge.validateGuestCallFrame(obj, rawByteCount: byteCount, currentInFlightCount: inFlightCount) {
    case .valid(let reqId, let method, _, let agent, let maxPayloadBytes):
      var resp: [String: Any] = [
        "ok": true,
        "guestReqId": reqId,
        "method": method,
        "allowedMethodsCount": VsockBridge.allowedGuestCallMethods.count,
        "maxPayloadBytes": maxPayloadBytes,
        "maxInFlight": VsockBridge.maxInFlightGuestCalls,
      ]
      if let a = agent {
        resp["agent"] = a
      }
      JsonEmitter.shared.emit(resp)
      exit(0)
    case .invalid(let maybeReqId, let code, let errMsg):
      var resp: [String: Any] = [
        "ok": false,
        "code": code,
        "error": errMsg,
      ]
      if let reqId = maybeReqId {
        resp["guestReqId"] = reqId
      }
      JsonEmitter.shared.emit(resp)
      exit(1)
    }

  case "check-audio":
    if parsed.flags.contains("--enable-audio") && parsed.flags.contains("--disable-audio") {
      throw VmHostError.invalidArguments("Cannot pass both --enable-audio and --disable-audio")
    }
    if parsed.flags.contains("--enable-mic") && parsed.flags.contains("--disable-mic") {
      throw VmHostError.invalidArguments("Cannot pass both --enable-mic and --disable-mic")
    }
    let wantAudioOut = parsed.flags.contains("--disable-audio") ? false : true
    let wantMic = parsed.flags.contains("--enable-mic")
    let micPerm = VmRunner.queryMicPermissionStatus(requestIfNotDetermined: false)
    let micAttached = wantMic && (micPerm == "authorized")
    #if arch(arm64)
    let devices = VmRunner.buildAudioDevices(audioOutputEnabled: wantAudioOut, microphoneEnabled: micAttached)
    let streamCount = (devices.first as? VZVirtioSoundDeviceConfiguration)?.streams.count ?? 0
    #else
    let devices: [Any] = []
    let streamCount = 0
    #endif
    let micDesc = Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String
    let bundleId = Bundle.main.object(forInfoDictionaryKey: "CFBundleIdentifier") as? String
    JsonEmitter.shared.emit([
      "ok": true,
      "audioOutputEnabled": wantAudioOut,
      "requestedMicrophoneEnabled": wantMic,
      "microphoneEnabled": micAttached,
      "micPermission": micPerm,
      "soundDeviceCount": devices.count,
      "streamCount": streamCount,
      "hasMicrophoneUsageDescription": (micDesc?.isEmpty == false),
      "bundleIdentifier": bundleId ?? "",
    ])
    exit(0)

  case "install":
    guard let vmDir = parsed.options["--vm-dir"], !vmDir.isEmpty else {
      throw VmHostError.invalidArguments("install requires --vm-dir <dir>")
    }
    guard let cpuStr = parsed.options["--cpu"], let cpu = Int(cpuStr), cpu >= 1 else {
      throw VmHostError.invalidArguments("install requires valid --cpu <n>")
    }
    guard let memStr = parsed.options["--memory-mb"], let memMb = UInt64(memStr), memMb >= 2048 else {
      throw VmHostError.invalidArguments("install requires valid --memory-mb <mb> (>= 2048)")
    }
    guard let diskStr = parsed.options["--disk-gb"], let diskGb = UInt64(diskStr), diskGb >= 24 && diskGb <= 512 else {
      throw VmHostError.invalidArguments("install requires valid --disk-gb <gb> (24..512)")
    }
    let localIpsw = parsed.options["--ipsw"]
    let vmName = parsed.options["--name"] ?? "BatonPass Isolated macOS"
    let vmId = parsed.options["--vm-id"] ?? "default-macos"
    try VmInstaller.run(
      vmDir: vmDir,
      vmId: vmId,
      name: vmName,
      cpuCount: cpu,
      memoryBytes: memMb * 1024 * 1024,
      diskSizeBytes: diskGb * 1024 * 1024 * 1024,
      localIpswPath: localIpsw
    )
    exit(0)

  case "run":
    guard let vmDir = parsed.options["--vm-dir"], !vmDir.isEmpty else {
      throw VmHostError.invalidArguments("run requires --vm-dir <dir>")
    }
    guard let controlSock = parsed.options["--control-sock"], !controlSock.isEmpty else {
      throw VmHostError.invalidArguments("run requires --control-sock <udsPath>")
    }
    guard let envToken = ProcessInfo.processInfo.environment["BATONPASS_VM_TOKEN"],
          !envToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      throw VmHostError.securityViolation("Missing BATONPASS_VM_TOKEN environment variable (fail-closed)")
    }
    let initialMode = VmWindowMode(rawValue: parsed.options["--window-mode"] ?? "full") ?? .full
    var initialFolders: [ValidatedFolderShare] = []
    if let foldersJson = parsed.options["--folders-json"],
       let data = foldersJson.data(using: .utf8),
       let arr = try JSONSerialization.jsonObject(with: data) as? [[String: Any]]
    {
      initialFolders = try HostFolderPolicy.validateFolders(arr)
    }

    var validatedToolsDir: String?
    if let rawTools = parsed.options["--tools-dir"], !rawTools.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      let expandedTools = (rawTools.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).expandingTildeInPath
      var noTrailingTools = expandedTools
      while noTrailingTools.count > 1 && noTrailingTools.hasSuffix("/") {
        noTrailingTools.removeLast()
      }
      var toolsSt = stat()
      guard lstat(noTrailingTools, &toolsSt) == 0 else {
        let err = errno
        throw VmHostError.ioError("Cannot stat --tools-dir \(rawTools): \(String(cString: strerror(err)))")
      }
      if (toolsSt.st_mode & S_IFMT) == S_IFLNK {
        throw VmHostError.securityViolation("Refusing symlink --tools-dir: \(rawTools)")
      }
      guard (toolsSt.st_mode & S_IFMT) == S_IFDIR else {
        throw VmHostError.invalidArguments("--tools-dir must be a directory: \(rawTools)")
      }
      validatedToolsDir = try resolveCanonicalRealpath(noTrailingTools)
    }

    if parsed.flags.contains("--enable-audio") && parsed.flags.contains("--disable-audio") {
      throw VmHostError.invalidArguments("Cannot pass both --enable-audio and --disable-audio")
    }
    if parsed.flags.contains("--enable-mic") && parsed.flags.contains("--disable-mic") {
      throw VmHostError.invalidArguments("Cannot pass both --enable-mic and --disable-mic")
    }
    var audioOutputOverride: Bool? = nil
    if parsed.flags.contains("--enable-audio") { audioOutputOverride = true }
    if parsed.flags.contains("--disable-audio") { audioOutputOverride = false }
    var microphoneOverride: Bool? = nil
    if parsed.flags.contains("--enable-mic") { microphoneOverride = true }
    if parsed.flags.contains("--disable-mic") { microphoneOverride = false }

    let runner = try VmRunner(
      vmDir: vmDir,
      controlSockPath: controlSock,
      authToken: envToken,
      initialWindowMode: initialMode,
      initialFolders: initialFolders,
      toolsDir: validatedToolsDir,
      audioOutputOverride: audioOutputOverride,
      microphoneOverride: microphoneOverride
    )
    runner.startMainLoop()
    exit(0)

  case "--help", "-h", "help":
    printUsage()
    exit(0)

  default:
    throw VmHostError.invalidArguments("Unknown subcommand: \(subcommand)")
  }
} catch {
  JsonEmitter.shared.emit([
    "event": "error",
    "ok": false,
    "message": error.localizedDescription,
    "error": error.localizedDescription,
  ])
  logStderr("fatal: \(error.localizedDescription)")
  exit(1)
}
