import Darwin
import Foundation

// MARK: - Error & JSON Utilities

enum BpError: LocalizedError {
  case invalidArguments(String)
  case securityViolation(String)
  case ioError(String)
  case hostError(code: String, message: String)

  var errorDescription: String? {
    switch self {
    case .invalidArguments(let msg): return msg
    case .securityViolation(let msg): return msg
    case .ioError(let msg): return msg
    case .hostError(let code, let msg): return "[\(code)] \(msg)"
    }
  }

  var errorCode: String {
    switch self {
    case .invalidArguments: return "INVALID_ARGUMENTS"
    case .securityViolation: return "SECURITY_VIOLATION"
    case .ioError: return "IO_ERROR"
    case .hostError(let code, _): return code
    }
  }
}

enum BpJson {
  static func encodeCompact(_ obj: Any) -> String? {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
          let str = String(data: data, encoding: .utf8)
    else {
      return nil
    }
    return str
  }

  static func parseBool(_ value: Any?) -> Bool? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
    return num.boolValue
  }

  static func parseInt(_ value: Any?) -> Int? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d), d >= -9_007_199_254_740_991, d <= 9_007_199_254_740_991 else {
      return nil
    }
    return Int(d)
  }

  static func sanitizeShort(_ raw: String, maxLen: Int = 128) -> String {
    let cleaned = raw.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }
    let trimmed = String(String.UnicodeScalarView(cleaned)).trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count <= maxLen { return trimmed }
    return String(trimmed.prefix(maxLen))
  }
}

func writeStdoutLine(_ text: String) {
  let out = text + "\n"
  fputs(out, stdout)
  fflush(stdout)
}

func writeStderrLine(_ text: String) {
  fputs(text + "\n", stderr)
  fflush(stderr)
}

// MARK: - Agent Identity & Global Options

struct BpConfig {
  let socketPath: String
  let agent: [String: Any]
}

func resolveConfig(
  sockOverride: String?,
  agentIdOverride: String?,
  harnessOverride: String?,
  modelOverride: String?,
  labelOverride: String?,
  defaultHarness: String
) -> BpConfig {
  let env = ProcessInfo.processInfo.environment
  let rawSock: String
  if let s = sockOverride, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    rawSock = s.trimmingCharacters(in: .whitespacesAndNewlines)
  } else if let envSock = env["BATONPASS_BP_SOCK"], !envSock.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    rawSock = envSock.trimmingCharacters(in: .whitespacesAndNewlines)
  } else {
    rawSock = (NSHomeDirectory() as NSString)
      .appendingPathComponent("Library/Application Support/BatonPassGuest/bp.sock")
  }
  let expandedSock = (rawSock as NSString).expandingTildeInPath
  let normalizedSock = URL(fileURLWithPath: expandedSock).standardizedFileURL.path

  let rawHarness = harnessOverride ?? env["BATONPASS_HARNESS"] ?? defaultHarness
  let harness = BpJson.sanitizeShort(rawHarness, maxLen: 64)
  let effectiveHarness = harness.isEmpty ? defaultHarness : harness

  let rawAgentId: String
  if let a = agentIdOverride, !a.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    rawAgentId = a
  } else if let envId = env["BATONPASS_AGENT_ID"], !envId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    rawAgentId = envId
  } else if let termId = env["TERM_SESSION_ID"], !termId.isEmpty {
    rawAgentId = "\(effectiveHarness)-\(String(termId.prefix(16)))"
  } else {
    rawAgentId = "\(effectiveHarness)-\(getppid())"
  }
  let agentId = BpJson.sanitizeShort(rawAgentId, maxLen: 128)

  var agent: [String: Any] = [
    "agentId": agentId.isEmpty ? "\(effectiveHarness)-\(getpid())" : agentId,
    "harness": effectiveHarness,
  ]
  if let rawModel = modelOverride ?? env["BATONPASS_MODEL"] {
    let m = BpJson.sanitizeShort(rawModel, maxLen: 128)
    if !m.isEmpty { agent["model"] = m }
  }
  if let rawLabel = labelOverride ?? env["BATONPASS_AGENT_LABEL"] {
    let l = BpJson.sanitizeShort(rawLabel, maxLen: 128)
    if !l.isEmpty { agent["label"] = l }
  }

  return BpConfig(socketPath: normalizedSock, agent: agent)
}

// MARK: - Hardened Local UDS Client (`0o600`, non-symlink, same-UID `getpeereid`)

struct BpReply {
  let ok: Bool
  let result: Any?
  let code: String?
  let error: String?
}

final class BpSocketClient {
  static let maxResponseBytes: Int = 12 * 1024 * 1024 // 12 MiB

  let config: BpConfig

  init(config: BpConfig) {
    self.config = config
  }

  func call(method: String, params: [String: Any], timeoutMs: Int) throws -> BpReply {
    let sockPath = config.socketPath
    let parentDir = URL(fileURLWithPath: sockPath).deletingLastPathComponent().path

    var parentSt = stat()
    if lstat(parentDir, &parentSt) == 0 {
      if (parentSt.st_mode & S_IFMT) == S_IFLNK {
        throw BpError.securityViolation("Refusing symlink parent directory for bp.sock: \(parentDir)")
      }
      if (parentSt.st_mode & S_IFMT) != S_IFDIR {
        throw BpError.securityViolation("Parent path for bp.sock is not a directory: \(parentDir)")
      }
    }

    var st = stat()
    guard lstat(sockPath, &st) == 0 else {
      let err = errno
      throw BpError.ioError("Cannot stat BatonPass guest socket \(sockPath): \(String(cString: strerror(err)))")
    }
    if (st.st_mode & S_IFMT) == S_IFLNK {
      throw BpError.securityViolation("Refusing symlink bp.sock: \(sockPath)")
    }
    if (st.st_mode & S_IFMT) != S_IFSOCK {
      throw BpError.securityViolation("Expected Unix domain socket at: \(sockPath)")
    }
    if st.st_uid != getuid() {
      throw BpError.securityViolation("Refusing foreign-owned bp.sock: \(sockPath)")
    }
    if (st.st_mode & 0o077) != 0 {
      throw BpError.securityViolation(
        String(format: "Refusing bp.sock with overly broad permissions (0%03o): %@", st.st_mode & 0o777, sockPath)
      )
    }

    let pathBytes = Array(sockPath.utf8)
    var addr = sockaddr_un()
    let sunPathCapacity = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count < sunPathCapacity else {
      throw BpError.invalidArguments("Socket path exceeds macOS sun_path limit (\(sunPathCapacity - 1) bytes): \(sockPath)")
    }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw BpError.ioError("socket(AF_UNIX) failed: \(String(cString: strerror(errno)))")
    }
    defer { close(fd) }

    var noSigPipe: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var sndTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sndTimeout, socklen_t(MemoryLayout<timeval>.size))
    let clampedTimeoutMs = max(1_000, min(660_000, timeoutMs))
    let recvSec = max(30, (clampedTimeoutMs / 1000) + 30)
    var rcvTimeout = timeval(tv_sec: recvSec, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, socklen_t(MemoryLayout<timeval>.size))

    addr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
      ptr.withMemoryRebound(to: CChar.self, capacity: sunPathCapacity) { dst in
        for (idx, byte) in pathBytes.enumerated() {
          dst[idx] = CChar(bitPattern: byte)
        }
        dst[pathBytes.count] = 0
      }
    }

    let connectRc = withUnsafePointer(to: &addr) { ptr -> Int32 in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        connect(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard connectRc == 0 else {
      let err = errno
      throw BpError.ioError("Failed connecting to BatonPass guest socket \(sockPath): \(String(cString: strerror(err)))")
    }

    var peerUid: uid_t = 0
    var peerGid: gid_t = 0
    guard getpeereid(fd, &peerUid, &peerGid) == 0, peerUid == getuid() else {
      throw BpError.securityViolation("Peer UID verification failed on bp.sock")
    }

    let reqId = "bp-\(UUID().uuidString.lowercased())"
    let requestObj: [String: Any] = [
      "guestReqId": reqId,
      "method": method,
      "params": params,
      "agent": config.agent,
      "timeoutMs": clampedTimeoutMs,
    ]
    guard JSONSerialization.isValidJSONObject(requestObj),
          var payload = try? JSONSerialization.data(withJSONObject: requestObj, options: [])
    else {
      throw BpError.invalidArguments("Failed encoding request JSON for \(method)")
    }
    payload.append(0x0A)

    let wroteAll = payload.withUnsafeBytes { rawBuf -> Bool in
      guard let base = rawBuf.baseAddress else { return false }
      var offset = 0
      while offset < rawBuf.count {
        let n = write(fd, base.advanced(by: offset), rawBuf.count - offset)
        if n < 0 {
          if errno == EINTR { continue }
          return false
        }
        if n == 0 { return false }
        offset += n
      }
      return true
    }
    guard wroteAll else {
      throw BpError.ioError("Failed writing request to bp.sock: \(String(cString: strerror(errno)))")
    }

    guard let lineData = Self.readJsonLine(fd: fd, maxBytes: Self.maxResponseBytes) else {
      throw BpError.ioError("Failed reading response from bp.sock (connection closed or timed out)")
    }
    guard let respObj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else {
      throw BpError.ioError("Received malformed JSON response from bp.sock")
    }

    let ok = BpJson.parseBool(respObj["ok"]) ?? false
    return BpReply(
      ok: ok,
      result: respObj["result"],
      code: respObj["code"] as? String,
      error: respObj["error"] as? String
    )
  }

  private static func readJsonLine(fd: Int32, maxBytes: Int) -> Data? {
    var result = Data()
    var buf = [UInt8](repeating: 0, count: 8192)
    while true {
      let n = read(fd, &buf, buf.count)
      if n < 0 {
        if errno == EINTR { continue }
        return nil
      }
      if n == 0 {
        return result.isEmpty ? nil : result
      }
      if let nlIdx = buf[0..<n].firstIndex(of: 0x0A) {
        if result.count + nlIdx > maxBytes { return nil }
        result.append(contentsOf: buf[0..<nlIdx])
        return result
      }
      if result.count + n > maxBytes {
        return nil
      }
      result.append(contentsOf: buf[0..<n])
    }
  }
}

// MARK: - Safe File Helpers (Screenshot 0o600 write & Preview Image Magic-Byte Validator)

func writePrivateScreenshot(data: Data, mimeType: String, explicitOutPath: String?) throws -> String {
  let ext: String
  switch mimeType.lowercased() {
  case "image/png": ext = "png"
  case "image/webp": ext = "webp"
  default: ext = "jpg"
  }

  if let rawOut = explicitOutPath {
    let trimmed = rawOut.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw BpError.invalidArguments("--out path must not be empty")
    }
    let expanded = (trimmed as NSString).expandingTildeInPath
    let targetURL = URL(fileURLWithPath: expanded).standardizedFileURL
    let targetPath = targetURL.path
    let parentDir = targetURL.deletingLastPathComponent().path

    var parentSt = stat()
    guard lstat(parentDir, &parentSt) == 0 else {
      throw BpError.ioError("Output parent directory does not exist: \(parentDir)")
    }
    if (parentSt.st_mode & S_IFMT) == S_IFLNK || (parentSt.st_mode & S_IFMT) != S_IFDIR {
      throw BpError.securityViolation("Refusing unsafe output parent directory: \(parentDir)")
    }

    var existing = stat()
    if lstat(targetPath, &existing) == 0 {
      if (existing.st_mode & S_IFMT) == S_IFLNK {
        throw BpError.securityViolation("Refusing to write screenshot to symlink: \(targetPath)")
      }
      if (existing.st_mode & S_IFMT) != S_IFREG {
        throw BpError.securityViolation("Refusing to overwrite non-regular file: \(targetPath)")
      }
      if existing.st_uid != getuid() {
        throw BpError.securityViolation("Refusing to overwrite foreign-owned file: \(targetPath)")
      }
    }

    let tmpName = ".\(targetURL.lastPathComponent).\(getpid()).\(UUID().uuidString.prefix(8).lowercased()).tmp"
    let tmpPath = URL(fileURLWithPath: parentDir).appendingPathComponent(tmpName).path
    try writeNewPrivateFile(data: data, to: tmpPath)

    var preRename = stat()
    if lstat(targetPath, &preRename) == 0 && (preRename.st_mode & S_IFMT) == S_IFLNK {
      unlink(tmpPath)
      throw BpError.securityViolation("Refusing to replace symlink: \(targetPath)")
    }
    if rename(tmpPath, targetPath) != 0 {
      let err = errno
      unlink(tmpPath)
      throw BpError.ioError("Atomic rename failed for \(targetPath): \(String(cString: strerror(err)))")
    }
    return targetPath
  } else {
    let tmpDir = NSTemporaryDirectory()
    let fileName = "bp-see-\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(8).lowercased()).\(ext)"
    let outPath = URL(fileURLWithPath: tmpDir).appendingPathComponent(fileName).path
    try writeNewPrivateFile(data: data, to: outPath)
    return outPath
  }
}

private func writeNewPrivateFile(data: Data, to path: String) throws {
  let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  guard fd >= 0 else {
    let err = errno
    throw BpError.ioError("Failed creating private file \(path): \(String(cString: strerror(err)))")
  }
  var closed = false
  defer {
    if !closed { close(fd) }
  }
  let ok = data.withUnsafeBytes { rawBuf -> Bool in
    guard let base = rawBuf.baseAddress else { return true }
    var written = 0
    while written < rawBuf.count {
      let n = write(fd, base.advanced(by: written), rawBuf.count - written)
      if n < 0 {
        if errno == EINTR { continue }
        return false
      }
      if n == 0 { return false }
      written += n
    }
    return true
  }
  if !ok {
    close(fd)
    closed = true
    unlink(path)
    throw BpError.ioError("Failed writing private file \(path)")
  }
  _ = fchmod(fd, 0o600)
  close(fd)
  closed = true
}

func loadSafePreviewImage(at rawPath: String) throws -> [String: Any] {
  let maxPreviewBytes = 256 * 1024 // 256 KiB strict cap
  let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else {
    throw BpError.invalidArguments("--preview path must not be empty")
  }
  let expanded = (trimmed as NSString).expandingTildeInPath
  let normalized = URL(fileURLWithPath: expanded).standardizedFileURL.path

  let fd = open(normalized, O_RDONLY | O_NOFOLLOW)
  guard fd >= 0 else {
    let err = errno
    if err == ELOOP {
      throw BpError.securityViolation("Refusing symlink preview image: \(trimmed)")
    }
    throw BpError.ioError("Cannot open preview image \(trimmed): \(String(cString: strerror(err)))")
  }
  defer { close(fd) }

  var st = stat()
  guard fstat(fd, &st) == 0 else {
    throw BpError.ioError("Cannot stat preview image \(trimmed): \(String(cString: strerror(errno)))")
  }
  guard (st.st_mode & S_IFMT) == S_IFREG else {
    throw BpError.securityViolation("Preview image must be a regular file: \(trimmed)")
  }
  guard st.st_size > 0, st.st_size <= maxPreviewBytes else {
    throw BpError.invalidArguments("Preview image must be 1..\(maxPreviewBytes) bytes (got \(st.st_size)): \(trimmed)")
  }

  var data = Data()
  data.reserveCapacity(Int(st.st_size))
  var buf = [UInt8](repeating: 0, count: 8192)
  while true {
    let n = read(fd, &buf, buf.count)
    if n < 0 {
      if errno == EINTR { continue }
      throw BpError.ioError("Failed reading preview image \(trimmed): \(String(cString: strerror(errno)))")
    }
    if n == 0 { break }
    if data.count + n > maxPreviewBytes {
      throw BpError.invalidArguments("Preview image exceeded \(maxPreviewBytes) bytes while reading: \(trimmed)")
    }
    data.append(contentsOf: buf[0..<n])
  }

  guard let mimeType = detectRasterImageMime(data) else {
    throw BpError.securityViolation("Invalid preview image magic bytes (only PNG, JPEG, WebP are allowed): \(trimmed)")
  }

  let label = BpJson.sanitizeShort(URL(fileURLWithPath: normalized).lastPathComponent, maxLen: 80)
  return [
    "label": label.isEmpty ? "preview" : label,
    "mimeType": mimeType,
    "base64": data.base64EncodedString(),
  ]
}

func detectRasterImageMime(_ data: Data) -> String? {
  let bytes = [UInt8](data.prefix(12))
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if bytes.count >= 8,
     bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
     bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A
  {
    return "image/png"
  }
  // JPEG: FF D8 FF
  if bytes.count >= 3,
     bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF
  {
    return "image/jpeg"
  }
  // WebP: RIFF....WEBP
  if bytes.count >= 12,
     bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
     bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50
  {
    return "image/webp"
  }
  return nil
}

// MARK: - CLI Argument Parsing

struct ParsedArgs {
  var flags = Set<String>()
  var single: [String: String] = [:]
  var multi: [String: [String]] = [:]
  var positional: [String] = []
}

let bpValueOptions: Set<String> = [
  "--sock", "--agent-id", "--harness", "--model", "--agent-label",
  "--want", "--max-width", "--out",
  "--button", "--epoch", "--workspace-revision", "--idempotency-key", "--duration-ms",
  "--mod", "--cwd", "--timeout-ms", "--timeout",
  "--delta", "--directives", "--drops", "--coedits", "--rewind",
  "--ack-directives", "--ack-drops", "--ack-coedits", "--ack-rewind",
  "--options", "--option", "--detail", "--preview", "--interval-ms",
  "--note",
  "--premise", "--from-node", "--grant", "--mount", "--label", "--task", "--ttl", "--ttl-ms",
  "--branch", "--nodes", "--node", "--base",
  "--instruction", "--target-branch", "--merge-id", "--slot",
  "--goal", "--summary", "--to-harness", "--to-role", "--to-agent", "--to-model",
  "--artifact", "--decision", "--constraint", "--question", "--criteria",
  "--status", "--limit", "--reason",
]

let bpMultiOptions: Set<String> = [
  "--option", "--preview", "--node", "--artifact", "--decision", "--constraint", "--question", "--criteria",
]

func parseArgs(_ raw: [String]) throws -> ParsedArgs {
  var out = ParsedArgs()
  var i = 0
  var afterDoubleDash = false
  while i < raw.count {
    let arg = raw[i]
    if afterDoubleDash {
      out.positional.append(arg)
      i += 1
      continue
    }
    if arg == "--" {
      afterDoubleDash = true
      i += 1
      continue
    }
    if arg.hasPrefix("--") {
      if let eq = arg.firstIndex(of: "=") {
        let key = String(arg[..<eq])
        let val = String(arg[arg.index(after: eq)...])
        if bpMultiOptions.contains(key) {
          out.multi[key, default: []].append(val)
        } else {
          out.single[key] = val
        }
      } else if bpValueOptions.contains(arg) {
        guard i + 1 < raw.count else {
          throw BpError.invalidArguments("Option \(arg) requires a value")
        }
        let val = raw[i + 1]
        if bpMultiOptions.contains(arg) {
          out.multi[arg, default: []].append(val)
        } else {
          out.single[arg] = val
        }
        i += 1
      } else {
        out.flags.insert(arg)
      }
    } else {
      out.positional.append(arg)
    }
    i += 1
  }
  return out
}

func splitCsv(_ raw: String?) -> [String]? {
  guard let s = raw else { return nil }
  let items = s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  return items.isEmpty ? nil : items
}

func requireDouble(_ raw: String?, name: String) throws -> Double {
  guard let s = raw, let d = Double(s), d.isFinite else {
    throw BpError.invalidArguments("Expected finite numeric argument <\(name)>")
  }
  return d
}

func requireInt(_ raw: String?, name: String) throws -> Int {
  guard let s = raw, let v = Int(s) else {
    throw BpError.invalidArguments("Expected integer argument <\(name)>")
  }
  return v
}

// MARK: - Human-Readable Formatters & Guide

func formatStatusText(_ obj: [String: Any]) -> String {
  var lines: [String] = []
  let vmState = (obj["state"] as? String) ?? "unknown"
  let connected = BpJson.parseBool(obj["guestConnected"]) ?? false
  lines.append("BatonPass VM Status: state=\(vmState) guestConnected=\(connected)")
  if let floor = obj["floor"] as? [String: Any] {
    let fState = (floor["state"] as? String) ?? "?"
    let epoch = BpJson.parseInt(floor["epoch"]) ?? 0
    let deltaVer = BpJson.parseInt(floor["pendingDeltaVersion"])
    lines.append("Floor: owner=\(fState) epoch=\(epoch)\(deltaVer != nil ? " pendingDelta=\(deltaVer!)" : "")")
  }
  if let perms = obj["guestPermissions"] as? [String: Any] {
    let acc = BpJson.parseBool(perms["accessibility"]) ?? false
    let scr = BpJson.parseBool(perms["screenRecording"]) ?? false
    lines.append("Permissions: accessibility=\(acc) screenRecording=\(scr)")
  }
  if let app = obj["activeApp"] as? String, !app.isEmpty {
    lines.append("Active App: \(app)")
  }
  if let folders = obj["sharedFolders"] as? [[String: Any]], !folders.isEmpty {
    let folderSummary = folders.compactMap { f -> String? in
      guard let gp = f["guestPath"] as? String else { return nil }
      let mode = (f["mode"] as? String) ?? "ro"
      return "\(gp) (\(mode))"
    }.joined(separator: ", ")
    lines.append("Shared Folders: \(folderSummary)")
  }
  if let delta = obj["pendingDelta"] as? [String: Any], let summary = delta["summary"] as? String {
    lines.append("Pending Human Delta: \(summary)")
  }
  if let directives = obj["activeDirectives"] as? [[String: Any]], !directives.isEmpty {
    lines.append("Active Human Directives: \(directives.count)")
  }
  return lines.joined(separator: "\n")
}

func formatTreeText(_ obj: [String: Any]) -> String {
  var lines: [String] = []
  if let pos = obj["positions"] as? [String: Any] {
    let branch = (pos["liveBranchId"] as? String) ?? "main"
    let head = (pos["liveHeadNodeId"] as? String) ?? "none"
    let owner = (pos["controlOwner"] as? String) ?? "unknown"
    lines.append("Process Tree: liveBranch=\(branch) head=\(head) controlOwner=\(owner)")
  }
  if let branches = obj["branches"] as? [[String: Any]], !branches.isEmpty {
    lines.append("Branches (\(branches.count)):")
    for b in branches {
      let id = (b["branchId"] as? String) ?? "?"
      let label = (b["label"] as? String) ?? id
      let status = (b["status"] as? String) ?? "?"
      let premise = (b["premise"] as? String) ?? ""
      let slotId = (b["slotId"] as? String) ?? ""
      var extra: [String] = []
      if !slotId.isEmpty { extra.append("slot=\(slotId)") }
      if !premise.isEmpty { extra.append("premise=\"\(premise)\"") }
      let suffix = extra.isEmpty ? "" : " (\(extra.joined(separator: ", ")))"
      lines.append("  - [\(status)] \(id): \(label)\(suffix)")
    }
  }
  if let nodes = obj["nodes"] as? [[String: Any]], !nodes.isEmpty {
    lines.append("Recent Nodes (\(nodes.count)):")
    for n in nodes.suffix(12) {
      let id = (n["nodeId"] as? String) ?? "?"
      let kind = (n["kind"] as? String) ?? "?"
      let label = (n["label"] as? String) ?? ""
      let seq = BpJson.parseInt(n["seq"]) ?? 0
      let mergeParents = (n["mergeParentNodeIds"] as? [String]) ?? []
      let mergeSuffix = mergeParents.isEmpty ? "" : " <- merge[\(mergeParents.joined(separator: ","))]"
      lines.append("  - #\(seq) \(id) [\(kind)] \(label)\(mergeSuffix)")
    }
  }
  return lines.isEmpty ? (BpJson.encodeCompact(obj) ?? "{}") : lines.joined(separator: "\n")
}

func formatSlotsText(_ obj: [String: Any]) -> String {
  var lines: [String] = []
  if let policy = obj["policy"] as? [String: Any] {
    let enabled = BpJson.parseBool(policy["enabled"]) ?? false
    let maxSlots = BpJson.parseInt(policy["maxConcurrentSlots"]) ?? 4
    lines.append("Exploration Policy: enabled=\(enabled) maxConcurrentSlots=\(maxSlots)")
  }
  let slots = (obj["slots"] as? [[String: Any]]) ?? []
  if slots.isEmpty {
    lines.append("Active Exploration Slots: 0")
  } else {
    lines.append("Exploration Slots (\(slots.count)):")
    for s in slots {
      let id = (s["slotId"] as? String) ?? "?"
      let status = (s["status"] as? String) ?? "?"
      let branch = (s["branchLabel"] as? String) ?? (s["branchId"] as? String) ?? "?"
      let guestPath = (s["guestPath"] as? String) ?? "?"
      let premise = (s["premise"] as? String) ?? ""
      let changed = BpJson.parseInt(s["changedFileCount"]) ?? 0
      let harness = ((s["assignedHarness"] as? [String: Any])?["harness"] as? String) ?? "unassigned"
      lines.append("  - [\(status)] \(id) branch=\(branch) harness=\(harness) changed=\(changed) path=\(guestPath)")
      if !premise.isEmpty {
        lines.append("      premise: \(premise)")
      }
    }
  }
  if let notice = obj["isolationNotice"] as? String, !notice.isEmpty {
    lines.append("Notice: \(notice)")
  }
  return lines.isEmpty ? (BpJson.encodeCompact(obj) ?? "{}") : lines.joined(separator: "\n")
}

func printGuide() {
  let text = """
  ⬡ BatonPass Guest CLI (`bp`) & Local MCP (`bp mcp`) Quickstart / 快速接入指南
  ================================================================================

  [中文速览]
  你正在 BatonPass 隔离虚拟 macOS 内部运行。通过零依赖命令 `bp`（经本地 0600 UDS +
  Apple AF_VSOCK 直连宿主机，零 TCP/SSH 暴露），你可以感知屏幕、操控 GUI、向人类双向
  提问，或将任务封棒交接给下一个 Agent（跨 Harness 接力）：

    bp context --markdown          # 一次性获取完整协作上下文（共享目录/人类改动/指令/交棒）
    bp status --text               # 查看当前控制权 epoch、权限与状态
    bp see                         # 截屏落盘（0600 临时文件，返回 screenshotPath）+ AX 树 + 窗口
    bp click <x> <y>               # 视觉操控（也支持 double-click/right-click/drag/scroll/type/hotkey/open-app）
    bp exec "<cmd>"                # 经宿主机安全风控执行命令
    bp ack --all                   # 确认人类交还改动（Delta / 空间指令 / 投递 / 撤回）
    bp ask "选哪版?" --options "A,B" --preview /tmp/a.png   # 阻塞等待人类决策卡回复
    bp ask --async "选哪版?" --options "A,B"                # 立即返回 askId，不阻塞后续工具调用
    bp ask-status <askId> / bp ask-wait <askId> / bp ask-cancel <askId>
    bp need-human "需要登录双因素认证"                       # 请人类接管处理，完成后自动带回人类改动
    bp milestone "完成初稿"         # 在协同过程树标记节点
    bp explore "改用楼后访客入口" --from-node <nodeId>      # 派生独立 APFS CoW 探索槽（支持多 Harness 并行）
    bp slots --text                # 查看所有活跃探索槽的 guestPath、前提与变更数
    bp compare <nodeA> <nodeB>     # 对比多个节点的共同祖先差异（绝不暴露宿主机路径）
    bp merge-propose --nodes <nA>,<nB> --instruction "保留 A 的时间，取 B 的步行段"   # 发起三层自然语言多节点归并提案
    bp merge-propose --merge-id <id> --submit --summary "已合并复杂稿件"             # 提交 Layer 3 隔离合入槽产物等宿主核验
    bp merge-status [mergeId]      # 查看归并提案与 Layer 3 合入槽状态
    bp slot-release <slotId> --seal --reason "已完成探索"   # 封存并释放探索槽（挂载名永不复用）
    bp relay create --goal "..." --summary "..." --to-harness claude-code --artifact /Volumes/My\\ Shared\\ Files/...
    bp relay list / inspect / claim / complete / cancel

  [Agent Identity Env Vars / 身份归属环境变量]
    export BATONPASS_AGENT_ID="dsh-main"
    export BATONPASS_HARNESS="dsh"          # e.g. dsh | claude-code | codex | custom
    export BATONPASS_MODEL="deepseek-4-flash"
    export BATONPASS_AGENT_LABEL="Main Builder"

  [Local Stdio MCP Server / 零依赖本地 MCP 接入]
  Any MCP-capable harness inside the VM (dsh, Claude Code, Codex, etc.) can register:
    command: "bp"
    args:    ["mcp"]
  Exposes 25 guest-safe tools (`bp_status`, `bp_context`, `bp_observe` [native image block],
  `bp_act`, `bp_exec`, `bp_ack`, `bp_ask_human`, `bp_ask_submit`, `bp_ask_status`, `bp_ask_cancel`,
  `bp_need_human`, `bp_tree`, `bp_tree_fork_explore`, `bp_tree_list_slots`, `bp_tree_compare`,
  `bp_tree_propose_merge`, `bp_tree_merge_status`, `bp_tree_release_slot`, `bp_milestone`,
  `bp_relay_create/list/inspect/claim/complete/cancel`).

  [Dual-MCP Example: dsh + bp mcp + MiniSkydive MCP / 全双工语音与桌面协同示例]
  Enable virtual microphone in BatonPass Studio -> mount both MCP servers in dsh:
    - `bp mcp`         -> desktop vision (`bp_observe`), GUI actions (`bp_act`), async asks (`bp_ask_submit`), relays
    - `miniskydive`    -> full-duplex voice I/O using virtual macOS speaker + microphone
  `bp mcp` dispatches `tools/call` concurrently (up to 8 in-flight), so `ping`/other tools never stall!
  """
  fputs(text + "\n", stdout)
  fflush(stdout)
}

func printUsage() {
  let text = """
  Usage: bp [global-flags] <command> [args...]

  Global Flags:
    --sock <path>          Override bp.sock path (default: $BATONPASS_BP_SOCK or ~/Library/Application Support/BatonPassGuest/bp.sock)
    --agent-id <id>        Agent session ID (default: $BATONPASS_AGENT_ID)
    --harness <name>       Harness name (default: $BATONPASS_HARNESS)
    --model <name>         Model identifier (default: $BATONPASS_MODEL)
    --agent-label <label>  Human-readable agent label (default: $BATONPASS_AGENT_LABEL)

  Commands:
    ping
    status [--text]
    context [--markdown|--json]
    see [--want screenshot,ax,windows,apps,focused] [--max-width 1280] [--out <path>] [--include-base64]
    click <x> <y> [--button left|right|middle] [--epoch N]
    double-click <x> <y> [--button left|right] [--epoch N]
    right-click <x> <y> [--epoch N]
    move <x> <y> [--epoch N]
    drag <fx> <fy> <tx> <ty> [--duration-ms N] [--epoch N]
    scroll <x> <y> <dx> <dy> [--epoch N]
    type <text> [--epoch N]
    hotkey <key> [--mod command,shift,option,control] [--epoch N]
    open-app <name> [--epoch N]
    wait <ms> [--epoch N]
    exec <command> [--cwd <dir>] [--timeout-ms N] [--epoch N]
    ack [--delta <v>] [--all] [--directives id1,id2] [--drops id1,id2] [--coedits id1,id2] [--rewind <id>]
    ask [--async] <question> [--options "A,B"] [--option "A"]... [--detail "..."] [--preview <imgPath>]... [--no-custom] [--timeout 300]
    ask-status <askId>
    ask-wait <askId> [--timeout 300] [--interval-ms 500]
    ask-cancel <askId> [--reason "..."]
    need-human <reason> [--detail "..."] [--timeout 600]
    tree [--text]
    explore <premise> [--from-node <id>] [--grant <id>] [--mount <name>] [--label "..."] [--task <id>] [--ttl <sec>]
    slots [--status active|sealed|released|revoked|expired] [--branch <id>] [--all] [--text]
    compare <nodeA> <nodeB> [nodeC...] [--nodes a,b] [--base <id>] [--structured]
    merge-propose --nodes a,b --instruction "..." [--target-branch <id>] [--base <id>] [--task <id>] [--summary "..."]
    merge-propose --merge-id <id> --submit [--summary "..."]
    merge-status [mergeId]
    slot-release <slotId> [--reason "..."] [--seal] [--label "..."]
    milestone <label> [--note "..."]
    relay create|list|inspect|claim|complete|cancel ...
    guide
    mcp                    Run non-blocking concurrent JSON-RPC 2.0 stdio MCP server (25 guest-safe tools)
  """
  fputs(text + "\n", stderr)
  fflush(stderr)
}

// MARK: - Zero-Dependency Stdio MCP Server (`bp mcp`)

final class BpMcpServer {
  private static let supportedProtocolVersion = "2024-11-05"
  private static let maxStdinLineBytes = 4 * 1024 * 1024
  private static let maxConcurrentToolCalls = 8

  private let client: BpSocketClient
  private let stdoutQueue = DispatchQueue(label: "dev.batonpass.bp.mcp.stdout")
  private let toolQueue = DispatchQueue(label: "dev.batonpass.bp.mcp.tools", attributes: .concurrent)
  private let concurrencySem = DispatchSemaphore(value: BpMcpServer.maxConcurrentToolCalls)
  private let inflightGroup = DispatchGroup()

  private static let toolToMethod: [String: String] = [
    "bp_status": "bp.status",
    "bp_context": "bp.context",
    "bp_observe": "bp.observe",
    "bp_act": "bp.act",
    "bp_exec": "bp.exec",
    "bp_ack": "bp.ack",
    "bp_ask_human": "bp.ask",
    "bp_ask_submit": "bp.ask_submit",
    "bp_ask_status": "bp.ask_status",
    "bp_ask_cancel": "bp.ask_cancel",
    "bp_need_human": "bp.need_human",
    "bp_tree": "bp.tree",
    "bp_tree_fork_explore": "bp.tree.fork_explore",
    "bp_tree_list_slots": "bp.tree.list_slots",
    "bp_tree_compare": "bp.tree.compare",
    "bp_tree_propose_merge": "bp.tree.propose_merge",
    "bp_tree_merge_status": "bp.tree.merge_status",
    "bp_tree_release_slot": "bp.tree.release_slot",
    "bp_milestone": "bp.milestone",
    "bp_relay_create": "bp.relay.create",
    "bp_relay_list": "bp.relay.list",
    "bp_relay_inspect": "bp.relay.inspect",
    "bp_relay_claim": "bp.relay.claim",
    "bp_relay_complete": "bp.relay.complete",
    "bp_relay_cancel": "bp.relay.cancel",
  ]

  init(client: BpSocketClient) {
    self.client = client
  }

  func run() -> Int32 {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 8192)

    while true {
      let n = read(STDIN_FILENO, &chunk, chunk.count)
      if n < 0 {
        if errno == EINTR { continue }
        inflightGroup.wait()
        return 1
      }
      if n == 0 {
        if !buffer.isEmpty {
          processLine(buffer)
        }
        inflightGroup.wait()
        return 0
      }

      buffer.append(contentsOf: chunk[0..<n])
      if buffer.count > Self.maxStdinLineBytes {
        writeStderrLine("[bp mcp] Incoming JSON-RPC line exceeded 4 MiB limit; dropping buffer")
        buffer.removeAll(keepingCapacity: false)
        continue
      }

      while let nlIdx = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer.subdata(in: 0..<nlIdx)
        buffer.removeSubrange(0...nlIdx)
        processLine(lineData)
      }
    }
  }

  private func processLine(_ rawLine: Data) {
    // Strip trailing \r and skip blank lines
    var trimmed = rawLine
    while let last = trimmed.last, last == 0x0D || last == 0x20 || last == 0x09 {
      trimmed.removeLast()
    }
    if trimmed.isEmpty { return }

    guard let msg = try? JSONSerialization.jsonObject(with: trimmed) as? [String: Any] else {
      emitError(id: NSNull(), code: -32700, message: "Parse error: invalid JSON")
      return
    }

    let hasId = msg["id"] != nil && !(msg["id"] is NSNull)
    let idVal: Any = msg["id"] ?? NSNull()
    guard let method = msg["method"] as? String, !method.isEmpty else {
      if hasId {
        emitError(id: idVal, code: -32600, message: "Invalid Request: missing string method")
      }
      return
    }
    let params = (msg["params"] as? [String: Any]) ?? [:]

    // Notifications (no id) MUST NOT emit a response per JSON-RPC 2.0 & MCP spec
    if !hasId {
      return
    }

    // Lightweight local protocol methods execute immediately on the reader thread (never blocked by slow tools/call!)
    switch method {
    case "initialize":
      let clientProto = (params["protocolVersion"] as? String) ?? Self.supportedProtocolVersion
      let protoVersion = clientProto.isEmpty ? Self.supportedProtocolVersion : clientProto
      emitResult(id: idVal, result: [
        "protocolVersion": protoVersion,
        "capabilities": [
          "tools": [String: Any](),
        ],
        "serverInfo": [
          "name": "batonpass-guest-bp",
          "version": "0.1.0",
        ],
      ])

    case "ping":
      emitResult(id: idVal, result: [String: Any]())

    case "tools/list":
      emitResult(id: idVal, result: [
        "tools": Self.toolDefinitions(),
      ])

    case "tools/call":
      inflightGroup.enter()
      toolQueue.async { [weak self] in
        guard let self = self else { return }
        self.concurrencySem.wait()
        defer {
          self.concurrencySem.signal()
          self.inflightGroup.leave()
        }
        self.handleToolCall(id: idVal, params: params)
      }

    default:
      emitError(id: idVal, code: -32601, message: "Method not found: \(method)")
    }
  }

  private func handleToolCall(id: Any, params: [String: Any]) {
    guard let toolName = params["name"] as? String, !toolName.isEmpty else {
      emitError(id: id, code: -32602, message: "tools/call requires string params.name")
      return
    }
    guard let hostMethod = Self.toolToMethod[toolName] else {
      emitError(id: id, code: -32602, message: "Unknown guest tool: \(toolName)")
      return
    }

    var args = (params["arguments"] as? [String: Any]) ?? [:]

    // Convenience defaults for idempotency keys & timeouts
    if (toolName == "bp_act" || toolName == "bp_exec"),
       (args["idempotencyKey"] as? String)?.isEmpty != false
    {
      args["idempotencyKey"] = "bp-mcp-\(UUID().uuidString.lowercased())"
    }

    let timeoutMs: Int
    switch toolName {
    case "bp_need_human":
      let requested = BpJson.parseInt(args["timeoutMs"]) ?? 600_000
      timeoutMs = max(5_000, min(600_000, requested)) + 30_000
    case "bp_ask_human":
      let requested = BpJson.parseInt(args["timeoutMs"]) ?? 300_000
      timeoutMs = max(5_000, min(600_000, requested)) + 30_000
    case "bp_act", "bp_exec":
      timeoutMs = 120_000
    case "bp_tree_fork_explore", "bp_tree_propose_merge":
      timeoutMs = 60_000
    case "bp_tree_compare":
      timeoutMs = 45_000
    default:
      timeoutMs = 30_000
    }

    do {
      let reply = try client.call(method: hostMethod, params: args, timeoutMs: timeoutMs)
      if !reply.ok {
        let errObj: [String: Any] = [
          "ok": false,
          "code": reply.code ?? "HOST_ERROR",
          "error": reply.error ?? "Host rejected \(hostMethod)",
        ]
        emitResult(id: id, result: [
          "content": [
            ["type": "text", "text": BpJson.encodeCompact(errObj) ?? "{\"ok\":false}"],
          ],
          "isError": true,
        ])
        return
      }

      // Special handling for `bp_observe`: return native MCP `image` content block + lightweight JSON text!
      if toolName == "bp_observe", var resDict = reply.result as? [String: Any] {
        var contentBlocks: [[String: Any]] = []
        if var shot = resDict["screenshot"] as? [String: Any],
           let b64 = shot["base64"] as? String,
           !b64.isEmpty
        {
          let mime = (shot["mimeType"] as? String) ?? "image/jpeg"
          contentBlocks.append([
            "type": "image",
            "data": b64,
            "mimeType": mime,
          ])
          shot.removeValue(forKey: "base64")
          shot["base64InImageBlock"] = true
          resDict["screenshot"] = shot
        }
        let textJson = BpJson.encodeCompact(resDict) ?? "{}"
        contentBlocks.append([
          "type": "text",
          "text": textJson,
        ])
        emitResult(id: id, result: [
          "content": contentBlocks,
          "isError": false,
        ])
        return
      }

      let payloadText: String
      if let res = reply.result, let encoded = BpJson.encodeCompact(res) {
        payloadText = encoded
      } else {
        payloadText = "{}"
      }
      emitResult(id: id, result: [
        "content": [
          ["type": "text", "text": payloadText],
        ],
        "isError": false,
      ])
    } catch {
      let errCode = (error as? BpError)?.errorCode ?? "IO_ERROR"
      let errObj: [String: Any] = [
        "ok": false,
        "code": errCode,
        "error": error.localizedDescription,
      ]
      emitResult(id: id, result: [
        "content": [
          ["type": "text", "text": BpJson.encodeCompact(errObj) ?? "{\"ok\":false}"],
        ],
        "isError": true,
      ])
    }
  }

  private func emitResult(id: Any, result: [String: Any]) {
    let resp: [String: Any] = [
      "jsonrpc": "2.0",
      "id": id,
      "result": result,
    ]
    if let line = BpJson.encodeCompact(resp) {
      stdoutQueue.sync {
        writeStdoutLine(line)
      }
    }
  }

  private func emitError(id: Any, code: Int, message: String) {
    let resp: [String: Any] = [
      "jsonrpc": "2.0",
      "id": id,
      "error": [
        "code": code,
        "message": message,
      ],
    ]
    if let line = BpJson.encodeCompact(resp) {
      stdoutQueue.sync {
        writeStdoutLine(line)
      }
    }
  }

  private static func toolDefinitions() -> [[String: Any]] {
    return [
      [
        "name": "bp_status",
        "description": "Read current BatonPass VM seat status, floor ownership/epoch, guest permissions, shared folders, and pending human deltas.",
        "inputSchema": [
          "type": "object",
          "properties": [String: Any](),
          "additionalProperties": false,
        ],
      ],
      [
        "name": "bp_context",
        "description": "Get full sanitized collaborative context (shared folders, human deltas, spatial directives, file drops, recent steps, process tree head, active ask, and cross-harness relays) plus a concise markdown summary.",
        "inputSchema": [
          "type": "object",
          "properties": [String: Any](),
          "additionalProperties": false,
        ],
      ],
      [
        "name": "bp_observe",
        "description": "Observe the isolated macOS VM desktop (screenshot returned as native MCP image block, plus Accessibility tree, windows, running apps, and focused element).",
        "inputSchema": [
          "type": "object",
          "properties": [
            "want": [
              "type": "array",
              "items": ["type": "string", "enum": ["screenshot", "windows", "ax", "apps", "focused"]],
            ],
            "maxWidth": ["type": "integer", "minimum": 320, "maximum": 1920],
            "ackDirectiveIds": ["type": "array", "items": ["type": "string"]],
            "ackDropIds": ["type": "array", "items": ["type": "string"]],
            "ackCoEditIds": ["type": "array", "items": ["type": "string"]],
            "ackRewindId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_act",
        "description": "Perform a controlled GUI action inside the isolated macOS VM (click, double_click, move, drag, scroll, type, hotkey, open_app, wait) through BatonPass host safety policies.",
        "inputSchema": [
          "type": "object",
          "required": ["action"],
          "properties": [
            "action": [
              "type": "object",
              "required": ["kind"],
              "properties": [
                "kind": [
                  "type": "string",
                  "enum": ["click", "double_click", "move", "drag", "scroll", "type", "hotkey", "open_app", "wait"],
                ],
                "x": ["type": "number"],
                "y": ["type": "number"],
                "button": ["type": "string", "enum": ["left", "right", "middle"]],
                "fromX": ["type": "number"],
                "fromY": ["type": "number"],
                "toX": ["type": "number"],
                "toY": ["type": "number"],
                "durationMs": ["type": "integer"],
                "deltaX": ["type": "number"],
                "deltaY": ["type": "number"],
                "text": ["type": "string"],
                "key": ["type": "string"],
                "modifiers": [
                  "type": "array",
                  "items": ["type": "string", "enum": ["command", "control", "option", "shift"]],
                ],
                "app": ["type": "string"],
                "ms": ["type": "integer"],
              ],
            ],
            "epoch": ["type": "integer"],
            "workspaceRevision": ["type": "integer"],
            "idempotencyKey": ["type": "string"],
            "ackDirectiveIds": ["type": "array", "items": ["type": "string"]],
            "ackRewindId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_exec",
        "description": "Execute a shell command through BatonPass host risk assessment and co-edit safety checks.",
        "inputSchema": [
          "type": "object",
          "required": ["command"],
          "properties": [
            "command": ["type": "string"],
            "cwd": ["type": "string"],
            "timeoutMs": ["type": "integer", "minimum": 1000, "maximum": 60000],
            "epoch": ["type": "integer"],
            "workspaceRevision": ["type": "integer"],
            "idempotencyKey": ["type": "string"],
            "ackRewindId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_ack",
        "description": "Acknowledge pending human deltas, spatial steering directives, membrane file drops, co-edit diffs, or timeline rewinds.",
        "inputSchema": [
          "type": "object",
          "properties": [
            "deltaVersion": ["type": "integer"],
            "all": ["type": "boolean"],
            "ackDirectiveIds": ["type": "array", "items": ["type": "string"]],
            "ackDropIds": ["type": "array", "items": ["type": "string"]],
            "ackCoEditIds": ["type": "array", "items": ["type": "string"]],
            "ackRewindId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_ask_human",
        "description": "Present a non-intrusive Baton Ask Card on the host UI to ask the human a decision question (with optional choices, free text, and up to 4 PNG/JPEG/WebP image previews) and wait for the answer.",
        "inputSchema": [
          "type": "object",
          "required": ["question"],
          "properties": [
            "question": ["type": "string"],
            "detail": ["type": "string"],
            "options": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["id", "label"],
                "properties": [
                  "id": ["type": "string"],
                  "label": ["type": "string"],
                  "description": ["type": "string"],
                ],
              ],
            ],
            "allowCustomText": ["type": "boolean"],
            "previews": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["mimeType", "base64"],
                "properties": [
                  "label": ["type": "string"],
                  "mimeType": ["type": "string", "enum": ["image/png", "image/jpeg", "image/webp"]],
                  "base64": ["type": "string"],
                ],
              ],
            ],
            "timeoutMs": ["type": "integer", "minimum": 5000, "maximum": 600000],
          ],
        ],
      ],
      [
        "name": "bp_ask_submit",
        "description": "Submit a non-blocking Baton Ask Card on the host UI and immediately return its askId/status without blocking subsequent tool calls. Poll with bp_ask_status or cancel with bp_ask_cancel.",
        "inputSchema": [
          "type": "object",
          "required": ["question"],
          "properties": [
            "question": ["type": "string"],
            "detail": ["type": "string"],
            "options": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["id", "label"],
                "properties": [
                  "id": ["type": "string"],
                  "label": ["type": "string"],
                  "description": ["type": "string"],
                ],
              ],
            ],
            "allowCustomText": ["type": "boolean"],
            "previews": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["mimeType", "base64"],
                "properties": [
                  "label": ["type": "string"],
                  "mimeType": ["type": "string", "enum": ["image/png", "image/jpeg", "image/webp"]],
                  "base64": ["type": "string"],
                ],
              ],
            ],
            "timeoutMs": ["type": "integer", "minimum": 5000, "maximum": 600000],
          ],
        ],
      ],
      [
        "name": "bp_ask_status",
        "description": "Query the current status (pending, answered, takeover, declined, cancelled, timeout, or not_found) and final response of a previously submitted askId.",
        "inputSchema": [
          "type": "object",
          "required": ["askId"],
          "properties": [
            "askId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_ask_cancel",
        "description": "Cancel a pending or queued Baton Ask Card by askId so it is dismissed from the host UI.",
        "inputSchema": [
          "type": "object",
          "required": ["askId"],
          "properties": [
            "askId": ["type": "string"],
            "reason": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_need_human",
        "description": "Request human takeover for a step the agent should not or cannot do alone (e.g. 2FA/login/captcha/visual sign-off) and wait until the human finishes and hands back control.",
        "inputSchema": [
          "type": "object",
          "required": ["reason"],
          "properties": [
            "reason": ["type": "string"],
            "detail": ["type": "string"],
            "timeoutMs": ["type": "integer", "minimum": 5000, "maximum": 600000],
          ],
        ],
      ],
      [
        "name": "bp_tree",
        "description": "Inspect the collaborative process tree (branches, sealed/marker/merge DAG nodes, three-position state) in read-only mode.",
        "inputSchema": [
          "type": "object",
          "properties": [String: Any](),
          "additionalProperties": false,
        ],
      ],
      [
        "name": "bp_tree_fork_explore",
        "description": "Fork an isolated APFS CoW exploration slot from a process tree node so this harness can explore a declared premise in parallel without overwriting mainline or other harnesses. Returns sanitized guestPath (never hostPath) and isolation notice.",
        "inputSchema": [
          "type": "object",
          "required": ["premise"],
          "properties": [
            "premise": ["type": "string"],
            "baseNodeId": ["type": "string"],
            "fromNodeId": ["type": "string"],
            "sourceGrantId": ["type": "string"],
            "sourceMountName": ["type": "string"],
            "label": ["type": "string"],
            "taskId": ["type": "string"],
            "ttlMs": ["type": "integer", "minimum": 60000, "maximum": 86400000],
          ],
        ],
      ],
      [
        "name": "bp_tree_list_slots",
        "description": "List sanitized exploration slots (guestPath, branchId, premise, assignedHarness, status, changedFileCount, and isolationNotice) without exposing any hostPath.",
        "inputSchema": [
          "type": "object",
          "properties": [
            "status": ["type": "string", "enum": ["active", "sealed", "released", "revoked", "expired", "all"]],
            "branchId": ["type": "string"],
            "includeReleased": ["type": "boolean"],
          ],
        ],
      ],
      [
        "name": "bp_tree_compare",
        "description": "Compare two or more process tree nodes (or an active exploration slot) relative to their Lowest Common Ancestor (LCA) base and return sanitized file/structured diffs without exposing host paths.",
        "inputSchema": [
          "type": "object",
          "properties": [
            "nodeIds": [
              "type": "array",
              "minItems": 2,
              "items": ["type": "string"],
            ],
            "fromNodeId": ["type": "string"],
            "toNodeId": ["type": "string"],
            "slotId": ["type": "string"],
            "baseNodeId": ["type": "string"],
            "includeStructuredDiffs": ["type": "boolean"],
          ],
        ],
      ],
      [
        "name": "bp_tree_propose_merge",
        "description": "Propose a 3-layer natural-language multi-node merge across 2+ nodes (file assembly, structured deterministic merge, or isolated Layer 3 agent semantic merge slot), or submit completed Layer 3 output for an open mergeId. Never overwrites mainline directly — requires host verification and human confirmation.",
        "inputSchema": [
          "type": "object",
          "properties": [
            "selectedNodeIds": [
              "type": "array",
              "minItems": 2,
              "items": ["type": "string"],
            ],
            "nodeIds": [
              "type": "array",
              "minItems": 2,
              "items": ["type": "string"],
            ],
            "instruction": ["type": "string"],
            "targetBranchId": ["type": "string"],
            "baseNodeId": ["type": "string"],
            "taskId": ["type": "string"],
            "mergeId": ["type": "string"],
            "submitOutput": ["type": "boolean"],
            "summary": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_tree_merge_status",
        "description": "Inspect the status of a multi-node merge proposal and any open Layer 3 agent semantic staging slot (read-only input guestPaths, writable output guestPath, mandatory human constraints, and host verification summary).",
        "inputSchema": [
          "type": "object",
          "properties": [
            "mergeId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_tree_release_slot",
        "description": "Release an exploration slot (optionally sealing a final checkpoint first) and unmount it from the unified DesiredMountTable. Released slot mount names are permanently retired and never reused.",
        "inputSchema": [
          "type": "object",
          "required": ["slotId"],
          "properties": [
            "slotId": ["type": "string"],
            "reason": ["type": "string"],
            "sealCheckpoint": ["type": "boolean"],
            "sealLabel": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_milestone",
        "description": "Record a semantic milestone marker node on the current active branch of the collaborative process tree.",
        "inputSchema": [
          "type": "object",
          "required": ["label"],
          "properties": [
            "label": ["type": "string"],
            "note": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_relay_create",
        "description": "Create a persistent Cross-Harness Relay baton package to hand off a task, guest artifact paths, human decisions, constraints, and acceptance criteria to another agent.",
        "inputSchema": [
          "type": "object",
          "required": ["taskGoal", "handoffSummary"],
          "properties": [
            "taskGoal": ["type": "string"],
            "handoffSummary": ["type": "string"],
            "target": [
              "type": "object",
              "properties": [
                "harness": ["type": "string"],
                "role": ["type": "string"],
                "agentId": ["type": "string"],
                "model": ["type": "string"],
              ],
            ],
            "artifacts": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["guestPath"],
                "properties": [
                  "guestPath": ["type": "string"],
                  "label": ["type": "string"],
                  "kind": ["type": "string", "enum": ["file", "directory", "note"]],
                ],
              ],
            ],
            "humanDecisions": ["type": "array", "items": ["type": "string"]],
            "constraints": ["type": "array", "items": ["type": "string"]],
            "openQuestions": ["type": "array", "items": ["type": "string"]],
            "acceptanceCriteria": ["type": "array", "items": ["type": "string"]],
            "sealMilestone": ["type": "boolean"],
          ],
        ],
      ],
      [
        "name": "bp_relay_list",
        "description": "List persistent Cross-Harness Relay batons (filterable by status or target harness).",
        "inputSchema": [
          "type": "object",
          "properties": [
            "status": ["type": "string", "enum": ["open", "claimed", "completed", "cancelled", "expired"]],
            "harness": ["type": "string"],
            "branchId": ["type": "string"],
            "limit": ["type": "integer", "minimum": 1, "maximum": 100],
          ],
        ],
      ],
      [
        "name": "bp_relay_inspect",
        "description": "Inspect the full details of a specific Cross-Harness Relay baton package by batonId.",
        "inputSchema": [
          "type": "object",
          "required": ["batonId"],
          "properties": [
            "batonId": ["type": "string"],
          ],
        ],
      ],
      [
        "name": "bp_relay_claim",
        "description": "Atomically claim an open Cross-Harness Relay baton for the current agent session.",
        "inputSchema": [
          "type": "object",
          "required": ["batonId"],
          "properties": [
            "batonId": ["type": "string"],
            "force": ["type": "boolean"],
          ],
        ],
      ],
      [
        "name": "bp_relay_complete",
        "description": "Mark a claimed Cross-Harness Relay baton as completed with a summary and optional output guest artifact paths.",
        "inputSchema": [
          "type": "object",
          "required": ["batonId", "completionSummary"],
          "properties": [
            "batonId": ["type": "string"],
            "completionSummary": ["type": "string"],
            "completionArtifacts": [
              "type": "array",
              "items": [
                "type": "object",
                "required": ["guestPath"],
                "properties": [
                  "guestPath": ["type": "string"],
                  "label": ["type": "string"],
                  "kind": ["type": "string", "enum": ["file", "directory", "note"]],
                ],
              ],
            ],
          ],
        ],
      ],
      [
        "name": "bp_relay_cancel",
        "description": "Cancel an open or claimed Cross-Harness Relay baton with an optional reason.",
        "inputSchema": [
          "type": "object",
          "required": ["batonId"],
          "properties": [
            "batonId": ["type": "string"],
            "reason": ["type": "string"],
            "force": ["type": "boolean"],
          ],
        ],
      ],
    ]
  }
}

// MARK: - CLI Dispatch Helpers

func buildActParams(action: [String: Any], parsed: ParsedArgs) throws -> [String: Any] {
  var params: [String: Any] = [
    "action": action,
    "idempotencyKey": parsed.single["--idempotency-key"] ?? "bp-\(UUID().uuidString.lowercased())",
  ]
  if let epochStr = parsed.single["--epoch"] {
    params["epoch"] = try requireInt(epochStr, name: "--epoch")
  }
  if let revStr = parsed.single["--workspace-revision"] {
    params["workspaceRevision"] = try requireInt(revStr, name: "--workspace-revision")
  }
  if let dirs = splitCsv(parsed.single["--ack-directives"]) {
    params["ackDirectiveIds"] = dirs
  }
  if let rw = parsed.single["--ack-rewind"], !rw.isEmpty {
    params["ackRewindId"] = rw
  }
  return params
}

func emitSuccessResult(_ result: Any?) {
  if let res = result, let encoded = BpJson.encodeCompact(res) {
    writeStdoutLine(encoded)
  } else {
    writeStdoutLine("{}")
  }
}

func unwrapReply(_ reply: BpReply) throws -> Any? {
  if reply.ok {
    return reply.result
  }
  throw BpError.hostError(
    code: reply.code ?? "HOST_ERROR",
    message: reply.error ?? "Host call failed"
  )
}

func runRelayCommand(args: [String], client: BpSocketClient) throws {
  guard let sub = args.first else {
    throw BpError.invalidArguments("bp relay requires a subcommand: create | list | inspect | claim | complete | cancel")
  }
  let parsed = try parseArgs(Array(args.dropFirst()))

  switch sub {
  case "create":
    guard let goal = parsed.single["--goal"], !goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw BpError.invalidArguments("bp relay create requires --goal <text>")
    }
    guard let summary = parsed.single["--summary"], !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw BpError.invalidArguments("bp relay create requires --summary <text>")
    }
    var params: [String: Any] = [
      "taskGoal": goal,
      "handoffSummary": summary,
    ]
    var target: [String: Any] = [:]
    if let h = parsed.single["--to-harness"], !h.isEmpty { target["harness"] = h }
    if let r = parsed.single["--to-role"], !r.isEmpty { target["role"] = r }
    if let a = parsed.single["--to-agent"], !a.isEmpty { target["agentId"] = a }
    if let m = parsed.single["--to-model"], !m.isEmpty { target["model"] = m }
    if !target.isEmpty { params["target"] = target }

    if let artifacts = parsed.multi["--artifact"], !artifacts.isEmpty {
      params["artifacts"] = artifacts.map { ["guestPath": $0] }
    }
    if let decisions = parsed.multi["--decision"], !decisions.isEmpty {
      params["humanDecisions"] = decisions
    }
    if let constraints = parsed.multi["--constraint"], !constraints.isEmpty {
      params["constraints"] = constraints
    }
    if let questions = parsed.multi["--question"], !questions.isEmpty {
      params["openQuestions"] = questions
    }
    if let criteria = parsed.multi["--criteria"], !criteria.isEmpty {
      params["acceptanceCriteria"] = criteria
    }
    if parsed.flags.contains("--seal-milestone") {
      params["sealMilestone"] = true
    }

    let res = try unwrapReply(try client.call(method: "bp.relay.create", params: params, timeoutMs: 30_000))
    emitSuccessResult(res)

  case "list":
    var params: [String: Any] = [:]
    if let status = parsed.single["--status"], !status.isEmpty {
      params["status"] = status
    }
    if let harness = parsed.single["--to-harness"], !harness.isEmpty {
      params["harness"] = harness
    }
    if let limitStr = parsed.single["--limit"] {
      params["limit"] = try requireInt(limitStr, name: "--limit")
    }
    let res = try unwrapReply(try client.call(method: "bp.relay.list", params: params, timeoutMs: 30_000))
    emitSuccessResult(res)

  case "inspect":
    guard let batonId = parsed.positional.first, !batonId.isEmpty else {
      throw BpError.invalidArguments("bp relay inspect requires <batonId>")
    }
    let res = try unwrapReply(try client.call(method: "bp.relay.inspect", params: ["batonId": batonId], timeoutMs: 30_000))
    emitSuccessResult(res)

  case "claim":
    guard let batonId = parsed.positional.first, !batonId.isEmpty else {
      throw BpError.invalidArguments("bp relay claim requires <batonId>")
    }
    var params: [String: Any] = ["batonId": batonId]
    if parsed.flags.contains("--force") {
      params["force"] = true
    }
    let res = try unwrapReply(try client.call(method: "bp.relay.claim", params: params, timeoutMs: 30_000))
    emitSuccessResult(res)

  case "complete":
    guard let batonId = parsed.positional.first, !batonId.isEmpty else {
      throw BpError.invalidArguments("bp relay complete requires <batonId>")
    }
    guard let summary = parsed.single["--summary"], !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw BpError.invalidArguments("bp relay complete requires --summary <text>")
    }
    var params: [String: Any] = [
      "batonId": batonId,
      "completionSummary": summary,
    ]
    if let artifacts = parsed.multi["--artifact"], !artifacts.isEmpty {
      params["completionArtifacts"] = artifacts.map { ["guestPath": $0] }
    }
    let res = try unwrapReply(try client.call(method: "bp.relay.complete", params: params, timeoutMs: 30_000))
    emitSuccessResult(res)

  case "cancel":
    guard let batonId = parsed.positional.first, !batonId.isEmpty else {
      throw BpError.invalidArguments("bp relay cancel requires <batonId>")
    }
    var params: [String: Any] = ["batonId": batonId]
    if let reason = parsed.single["--reason"], !reason.isEmpty {
      params["reason"] = reason
    }
    if parsed.flags.contains("--force") {
      params["force"] = true
    }
    let res = try unwrapReply(try client.call(method: "bp.relay.cancel", params: params, timeoutMs: 30_000))
    emitSuccessResult(res)

  default:
    throw BpError.invalidArguments("Unknown bp relay subcommand: \(sub)")
  }
}

// MARK: - Main Entry Point

func mainEntry() -> Int32 {
  let rawArgs = Array(CommandLine.arguments.dropFirst())
  guard !rawArgs.isEmpty else {
    printUsage()
    return 2
  }

  // Extract optional leading global flags before subcommand
  var leadingOpts: [String: String] = [:]
  var idx = 0
  let globalOptKeys: Set<String> = ["--sock", "--agent-id", "--harness", "--model", "--agent-label"]
  while idx < rawArgs.count {
    let a = rawArgs[idx]
    if a == "--version" || a == "-v" {
      writeStdoutLine("bp 0.1.0")
      return 0
    }
    if a == "--help" || a == "-h" || a == "help" {
      printUsage()
      return 0
    }
    if a.hasPrefix("--") {
      if let eq = a.firstIndex(of: "=") {
        let key = String(a[..<eq])
        if globalOptKeys.contains(key) {
          leadingOpts[key] = String(a[a.index(after: eq)...])
          idx += 1
          continue
        }
      } else if globalOptKeys.contains(a), idx + 1 < rawArgs.count {
        leadingOpts[a] = rawArgs[idx + 1]
        idx += 2
        continue
      }
    }
    break
  }

  guard idx < rawArgs.count else {
    printUsage()
    return 2
  }

  let subcommand = rawArgs[idx]
  let subArgs = Array(rawArgs.dropFirst(idx + 1))

  if subcommand == "guide" {
    printGuide()
    return 0
  }

  do {
    let parsed = try parseArgs(subArgs)
    let defaultHarness = (subcommand == "mcp") ? "mcp" : "cli"
    let cfg = resolveConfig(
      sockOverride: parsed.single["--sock"] ?? leadingOpts["--sock"],
      agentIdOverride: parsed.single["--agent-id"] ?? leadingOpts["--agent-id"],
      harnessOverride: parsed.single["--harness"] ?? leadingOpts["--harness"],
      modelOverride: parsed.single["--model"] ?? leadingOpts["--model"],
      labelOverride: parsed.single["--agent-label"] ?? leadingOpts["--agent-label"],
      defaultHarness: defaultHarness
    )
    let client = BpSocketClient(config: cfg)

    switch subcommand {
    case "mcp":
      let server = BpMcpServer(client: client)
      return server.run()

    case "ping":
      let res = try unwrapReply(try client.call(method: "bp.ping", params: [:], timeoutMs: 15_000))
      emitSuccessResult(res)
      return 0

    case "status":
      let res = try unwrapReply(try client.call(method: "bp.status", params: [:], timeoutMs: 30_000))
      if parsed.flags.contains("--text"), let dict = res as? [String: Any] {
        writeStdoutLine(formatStatusText(dict))
      } else {
        emitSuccessResult(res)
      }
      return 0

    case "context":
      let res = try unwrapReply(try client.call(method: "bp.context", params: [:], timeoutMs: 30_000))
      if parsed.flags.contains("--markdown"),
         let dict = res as? [String: Any],
         let md = dict["markdown"] as? String
      {
        writeStdoutLine(md)
      } else {
        emitSuccessResult(res)
      }
      return 0

    case "see":
      var params: [String: Any] = [:]
      if let wantList = splitCsv(parsed.single["--want"]) {
        params["want"] = wantList
      } else {
        params["want"] = ["screenshot", "ax", "windows", "apps", "focused"]
      }
      if let maxWStr = parsed.single["--max-width"] {
        let maxW = try requireInt(maxWStr, name: "--max-width")
        params["maxWidth"] = max(320, min(1920, maxW))
      }
      if let dirs = splitCsv(parsed.single["--ack-directives"]) { params["ackDirectiveIds"] = dirs }
      if let drops = splitCsv(parsed.single["--ack-drops"]) { params["ackDropIds"] = drops }
      if let coedits = splitCsv(parsed.single["--ack-coedits"]) { params["ackCoEditIds"] = coedits }
      if let rw = parsed.single["--ack-rewind"], !rw.isEmpty { params["ackRewindId"] = rw }

      let rawRes = try unwrapReply(try client.call(method: "bp.observe", params: params, timeoutMs: 30_000))
      let includeBase64 = parsed.flags.contains("--include-base64")
      if var dict = rawRes as? [String: Any],
         var shot = dict["screenshot"] as? [String: Any],
         let b64 = shot["base64"] as? String,
         !b64.isEmpty
      {
        guard let imgData = Data(base64Encoded: b64) else {
          throw BpError.ioError("Host returned invalid base64 screenshot payload")
        }
        let mime = (shot["mimeType"] as? String) ?? "image/jpeg"
        let savedPath = try writePrivateScreenshot(data: imgData, mimeType: mime, explicitOutPath: parsed.single["--out"])
        dict["screenshotPath"] = savedPath
        shot["path"] = savedPath
        shot["byteLength"] = imgData.count
        if !includeBase64 {
          shot.removeValue(forKey: "base64")
          shot["base64Omitted"] = true
        }
        dict["screenshot"] = shot
        emitSuccessResult(dict)
      } else {
        emitSuccessResult(rawRes)
      }
      return 0

    case "click":
      guard parsed.positional.count >= 2 else {
        throw BpError.invalidArguments("bp click requires <x> <y>")
      }
      let x = try requireDouble(parsed.positional[0], name: "x")
      let y = try requireDouble(parsed.positional[1], name: "y")
      var action: [String: Any] = ["kind": "click", "x": x, "y": y]
      if let btn = parsed.single["--button"] {
        guard ["left", "right", "middle"].contains(btn) else {
          throw BpError.invalidArguments("--button must be left | right | middle")
        }
        action["button"] = btn
      }
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "double-click":
      guard parsed.positional.count >= 2 else {
        throw BpError.invalidArguments("bp double-click requires <x> <y>")
      }
      let x = try requireDouble(parsed.positional[0], name: "x")
      let y = try requireDouble(parsed.positional[1], name: "y")
      var action: [String: Any] = ["kind": "double_click", "x": x, "y": y]
      if let btn = parsed.single["--button"] {
        guard ["left", "right"].contains(btn) else {
          throw BpError.invalidArguments("--button for double-click must be left | right")
        }
        action["button"] = btn
      }
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "right-click":
      guard parsed.positional.count >= 2 else {
        throw BpError.invalidArguments("bp right-click requires <x> <y>")
      }
      let x = try requireDouble(parsed.positional[0], name: "x")
      let y = try requireDouble(parsed.positional[1], name: "y")
      let action: [String: Any] = ["kind": "click", "x": x, "y": y, "button": "right"]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "move":
      guard parsed.positional.count >= 2 else {
        throw BpError.invalidArguments("bp move requires <x> <y>")
      }
      let x = try requireDouble(parsed.positional[0], name: "x")
      let y = try requireDouble(parsed.positional[1], name: "y")
      let action: [String: Any] = ["kind": "move", "x": x, "y": y]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "drag":
      guard parsed.positional.count >= 4 else {
        throw BpError.invalidArguments("bp drag requires <fromX> <fromY> <toX> <toY>")
      }
      let fx = try requireDouble(parsed.positional[0], name: "fromX")
      let fy = try requireDouble(parsed.positional[1], name: "fromY")
      let tx = try requireDouble(parsed.positional[2], name: "toX")
      let ty = try requireDouble(parsed.positional[3], name: "toY")
      var action: [String: Any] = ["kind": "drag", "fromX": fx, "fromY": fy, "toX": tx, "toY": ty]
      if let durStr = parsed.single["--duration-ms"] {
        action["durationMs"] = try requireInt(durStr, name: "--duration-ms")
      }
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "scroll":
      guard parsed.positional.count >= 4 else {
        throw BpError.invalidArguments("bp scroll requires <x> <y> <deltaX> <deltaY>")
      }
      let x = try requireDouble(parsed.positional[0], name: "x")
      let y = try requireDouble(parsed.positional[1], name: "y")
      let dx = try requireDouble(parsed.positional[2], name: "deltaX")
      let dy = try requireDouble(parsed.positional[3], name: "deltaY")
      let action: [String: Any] = ["kind": "scroll", "x": x, "y": y, "deltaX": dx, "deltaY": dy]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "type":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp type requires <text>")
      }
      let text = parsed.positional.joined(separator: " ")
      let action: [String: Any] = ["kind": "type", "text": text]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "hotkey":
      guard let key = parsed.positional.first, !key.isEmpty else {
        throw BpError.invalidArguments("bp hotkey requires <key>")
      }
      var action: [String: Any] = ["kind": "hotkey", "key": key]
      if let mods = splitCsv(parsed.single["--mod"]) {
        let allowedMods: Set<String> = ["command", "control", "option", "shift"]
        let normalizedMods = mods.map { $0.lowercased() }
        for m in normalizedMods {
          guard allowedMods.contains(m) else {
            throw BpError.invalidArguments("Invalid modifier \"\(m)\" (allowed: command, control, option, shift)")
          }
        }
        action["modifiers"] = normalizedMods
      }
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "open-app":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp open-app requires <name>")
      }
      let appName = parsed.positional.joined(separator: " ")
      let action: [String: Any] = ["kind": "open_app", "app": appName]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "wait":
      guard let msStr = parsed.positional.first else {
        throw BpError.invalidArguments("bp wait requires <ms>")
      }
      let ms = try requireInt(msStr, name: "ms")
      let action: [String: Any] = ["kind": "wait", "ms": max(0, ms)]
      let params = try buildActParams(action: action, parsed: parsed)
      let res = try unwrapReply(try client.call(method: "bp.act", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "exec":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp exec requires <command>")
      }
      let command = parsed.positional.joined(separator: " ")
      var params: [String: Any] = [
        "command": command,
        "idempotencyKey": parsed.single["--idempotency-key"] ?? "bp-\(UUID().uuidString.lowercased())",
      ]
      if let cwd = parsed.single["--cwd"], !cwd.isEmpty { params["cwd"] = cwd }
      if let tStr = parsed.single["--timeout-ms"] {
        params["timeoutMs"] = try requireInt(tStr, name: "--timeout-ms")
      }
      if let epochStr = parsed.single["--epoch"] {
        params["epoch"] = try requireInt(epochStr, name: "--epoch")
      }
      if let revStr = parsed.single["--workspace-revision"] {
        params["workspaceRevision"] = try requireInt(revStr, name: "--workspace-revision")
      }
      if let rw = parsed.single["--ack-rewind"], !rw.isEmpty {
        params["ackRewindId"] = rw
      }
      let res = try unwrapReply(try client.call(method: "bp.exec", params: params, timeoutMs: 120_000))
      emitSuccessResult(res)
      return 0

    case "ack":
      var params: [String: Any] = [:]
      if let deltaStr = parsed.single["--delta"] {
        params["deltaVersion"] = try requireInt(deltaStr, name: "--delta")
      }
      if parsed.flags.contains("--all") {
        params["all"] = true
      }
      if let dirs = splitCsv(parsed.single["--directives"]) { params["ackDirectiveIds"] = dirs }
      if let drops = splitCsv(parsed.single["--drops"]) { params["ackDropIds"] = drops }
      if let coedits = splitCsv(parsed.single["--coedits"]) { params["ackCoEditIds"] = coedits }
      if let rw = parsed.single["--rewind"], !rw.isEmpty { params["ackRewindId"] = rw }
      let res = try unwrapReply(try client.call(method: "bp.ack", params: params, timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "ask":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp ask requires <question>")
      }
      let question = parsed.positional.joined(separator: " ")
      var rawLabels: [String] = []
      if let csvOpts = splitCsv(parsed.single["--options"]) {
        rawLabels.append(contentsOf: csvOpts)
      }
      if let repOpts = parsed.multi["--option"] {
        rawLabels.append(contentsOf: repOpts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
      }
      if rawLabels.count > 8 {
        throw BpError.invalidArguments("bp ask supports at most 8 options (got \(rawLabels.count))")
      }
      let optionObjs: [[String: Any]] = rawLabels.enumerated().map { idx, label in
        ["id": "opt-\(idx + 1)", "label": label]
      }

      let previewPaths = parsed.multi["--preview"] ?? []
      if previewPaths.count > 4 {
        throw BpError.invalidArguments("bp ask supports at most 4 preview images (got \(previewPaths.count))")
      }
      var previews: [[String: Any]] = []
      for p in previewPaths {
        previews.append(try loadSafePreviewImage(at: p))
      }

      let timeoutSec: Int
      if let tStr = parsed.single["--timeout"] {
        timeoutSec = max(5, min(600, try requireInt(tStr, name: "--timeout")))
      } else {
        timeoutSec = 300
      }
      let timeoutMs = timeoutSec * 1000

      var params: [String: Any] = [
        "question": question,
        "allowCustomText": !parsed.flags.contains("--no-custom"),
        "timeoutMs": timeoutMs,
      ]
      if let detail = parsed.single["--detail"], !detail.isEmpty {
        params["detail"] = detail
      }
      if !optionObjs.isEmpty {
        params["options"] = optionObjs
      }
      if !previews.isEmpty {
        params["previews"] = previews
      }
      if parsed.flags.contains("--async") {
        let res = try unwrapReply(try client.call(method: "bp.ask_submit", params: params, timeoutMs: 30_000))
        emitSuccessResult(res)
      } else {
        let res = try unwrapReply(try client.call(method: "bp.ask", params: params, timeoutMs: timeoutMs + 30_000))
        emitSuccessResult(res)
      }
      return 0

    case "ask-status":
      guard let askId = parsed.positional.first, !askId.isEmpty else {
        throw BpError.invalidArguments("bp ask-status requires <askId>")
      }
      let res = try unwrapReply(try client.call(method: "bp.ask_status", params: ["askId": askId], timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "ask-wait":
      guard let askId = parsed.positional.first, !askId.isEmpty else {
        throw BpError.invalidArguments("bp ask-wait requires <askId>")
      }
      let timeoutSec: Int
      if let tStr = parsed.single["--timeout"] {
        timeoutSec = max(1, min(600, try requireInt(tStr, name: "--timeout")))
      } else {
        timeoutSec = 300
      }
      let intervalMs: Int
      if let iStr = parsed.single["--interval-ms"] {
        intervalMs = max(100, min(5_000, try requireInt(iStr, name: "--interval-ms")))
      } else {
        intervalMs = 500
      }
      let deadline = Date().addingTimeInterval(Double(timeoutSec))
      while true {
        let res = try unwrapReply(try client.call(method: "bp.ask_status", params: ["askId": askId], timeoutMs: 30_000))
        if let dict = res as? [String: Any],
           let status = dict["status"] as? String,
           status != "pending" && status != "queued"
        {
          emitSuccessResult(dict)
          return 0
        }
        if Date() >= deadline {
          emitSuccessResult([
            "askId": askId,
            "status": "timeout",
            "timedOut": true,
          ])
          return 1
        }
        usleep(useconds_t(intervalMs * 1000))
      }

    case "ask-cancel":
      guard let askId = parsed.positional.first, !askId.isEmpty else {
        throw BpError.invalidArguments("bp ask-cancel requires <askId>")
      }
      var params: [String: Any] = ["askId": askId]
      if let reason = parsed.single["--reason"], !reason.isEmpty {
        params["reason"] = reason
      }
      let res = try unwrapReply(try client.call(method: "bp.ask_cancel", params: params, timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "need-human":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp need-human requires <reason>")
      }
      let reason = parsed.positional.joined(separator: " ")
      let timeoutSec: Int
      if let tStr = parsed.single["--timeout"] {
        timeoutSec = max(5, min(600, try requireInt(tStr, name: "--timeout")))
      } else {
        timeoutSec = 600
      }
      let timeoutMs = timeoutSec * 1000
      var params: [String: Any] = [
        "reason": reason,
        "timeoutMs": timeoutMs,
      ]
      if let detail = parsed.single["--detail"], !detail.isEmpty {
        params["detail"] = detail
      }
      let res = try unwrapReply(try client.call(method: "bp.need_human", params: params, timeoutMs: timeoutMs + 30_000))
      emitSuccessResult(res)
      return 0

    case "tree":
      let res = try unwrapReply(try client.call(method: "bp.tree", params: [:], timeoutMs: 30_000))
      if parsed.flags.contains("--text"), let dict = res as? [String: Any] {
        writeStdoutLine(formatTreeText(dict))
      } else {
        emitSuccessResult(res)
      }
      return 0

    case "explore":
      let premiseRaw = parsed.single["--premise"] ?? parsed.positional.joined(separator: " ")
      let premise = premiseRaw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !premise.isEmpty else {
        throw BpError.invalidArguments("bp explore requires <premise> (or --premise <text>)")
      }
      var params: [String: Any] = ["premise": premise]
      if let fromNode = parsed.single["--from-node"], !fromNode.isEmpty {
        params["baseNodeId"] = fromNode
        params["fromNodeId"] = fromNode
      }
      if let grantId = parsed.single["--grant"], !grantId.isEmpty {
        params["sourceGrantId"] = grantId
      }
      if let mountName = parsed.single["--mount"], !mountName.isEmpty {
        params["sourceMountName"] = mountName
      }
      if let label = parsed.single["--label"], !label.isEmpty {
        params["label"] = label
      }
      if let taskId = parsed.single["--task"], !taskId.isEmpty {
        params["taskId"] = taskId
      }
      if let ttlMsStr = parsed.single["--ttl-ms"] {
        let ttlMs = try requireInt(ttlMsStr, name: "--ttl-ms")
        params["ttlMs"] = max(60_000, min(86_400_000, ttlMs))
      } else if let ttlSecStr = parsed.single["--ttl"] {
        let ttlSec = try requireInt(ttlSecStr, name: "--ttl")
        params["ttlMs"] = max(60_000, min(86_400_000, ttlSec * 1000))
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.fork_explore", params: params, timeoutMs: 60_000))
      emitSuccessResult(res)
      return 0

    case "slots":
      var params: [String: Any] = [:]
      if let status = parsed.single["--status"], !status.isEmpty {
        let allowedSlotStatuses: Set<String> = ["active", "sealed", "released", "revoked", "expired", "all"]
        guard allowedSlotStatuses.contains(status) else {
          throw BpError.invalidArguments("--status must be active | sealed | released | revoked | expired | all")
        }
        params["status"] = status
      } else if parsed.flags.contains("--all") {
        params["status"] = "all"
      }
      if let branchId = parsed.single["--branch"], !branchId.isEmpty {
        params["branchId"] = branchId
      }
      if parsed.flags.contains("--all") {
        params["includeReleased"] = true
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.list_slots", params: params, timeoutMs: 30_000))
      if parsed.flags.contains("--text"), let dict = res as? [String: Any] {
        writeStdoutLine(formatSlotsText(dict))
      } else {
        emitSuccessResult(res)
      }
      return 0

    case "compare":
      var collectedNodes: [String] = []
      var seenNodes = Set<String>()
      let appendNode = { (rawId: String) in
        let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, !seenNodes.contains(trimmed) {
          seenNodes.insert(trimmed)
          collectedNodes.append(trimmed)
        }
      }
      if let csvNodes = splitCsv(parsed.single["--nodes"]) {
        for n in csvNodes { appendNode(n) }
      }
      if let multiNodes = parsed.multi["--node"] {
        for n in multiNodes { appendNode(n) }
      }
      for n in parsed.positional { appendNode(n) }
      let slotIdOpt = parsed.single["--slot"]?.trimmingCharacters(in: .whitespacesAndNewlines)
      let hasSlot = (slotIdOpt != nil && !slotIdOpt!.isEmpty)
      guard collectedNodes.count >= 2 || hasSlot else {
        throw BpError.invalidArguments("bp compare requires at least 2 node IDs (<nodeA> <nodeB> or --nodes a,b) or --slot <slotId>")
      }
      var params: [String: Any] = [:]
      if !collectedNodes.isEmpty {
        params["nodeIds"] = collectedNodes
      }
      if hasSlot, let sid = slotIdOpt {
        params["slotId"] = sid
      }
      if let baseNode = parsed.single["--base"], !baseNode.isEmpty {
        params["baseNodeId"] = baseNode
      }
      if parsed.flags.contains("--structured") {
        params["includeStructuredDiffs"] = true
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.compare", params: params, timeoutMs: 45_000))
      emitSuccessResult(res)
      return 0

    case "merge-propose":
      var collectedNodes: [String] = []
      var seenNodes = Set<String>()
      let appendNode = { (rawId: String) in
        let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, !seenNodes.contains(trimmed) {
          seenNodes.insert(trimmed)
          collectedNodes.append(trimmed)
        }
      }
      if let csvNodes = splitCsv(parsed.single["--nodes"]) {
        for n in csvNodes { appendNode(n) }
      }
      if let multiNodes = parsed.multi["--node"] {
        for n in multiNodes { appendNode(n) }
      }
      for n in parsed.positional { appendNode(n) }

      let mergeId = parsed.single["--merge-id"]?.trimmingCharacters(in: .whitespacesAndNewlines)
      let submitOutput = parsed.flags.contains("--submit")
      let instruction = parsed.single["--instruction"]?.trimmingCharacters(in: .whitespacesAndNewlines)

      var params: [String: Any] = [:]
      if submitOutput || (mergeId != nil && !mergeId!.isEmpty && collectedNodes.isEmpty) {
        guard let mid = mergeId, !mid.isEmpty else {
          throw BpError.invalidArguments("bp merge-propose --submit requires --merge-id <mergeId>")
        }
        params["mergeId"] = mid
        params["submitOutput"] = true
        if let summary = parsed.single["--summary"], !summary.isEmpty {
          params["summary"] = summary
        }
        if let instr = instruction, !instr.isEmpty {
          params["instruction"] = instr
        }
      } else {
        guard collectedNodes.count >= 2 else {
          throw BpError.invalidArguments("bp merge-propose requires at least 2 node IDs (--nodes a,b or <nodeA> <nodeB>)")
        }
        guard let instr = instruction, !instr.isEmpty else {
          throw BpError.invalidArguments("bp merge-propose requires --instruction <text>")
        }
        params["nodeIds"] = collectedNodes
        params["instruction"] = instr
        if let targetBranch = parsed.single["--target-branch"], !targetBranch.isEmpty {
          params["targetBranchId"] = targetBranch
        }
        if let baseNode = parsed.single["--base"], !baseNode.isEmpty {
          params["baseNodeId"] = baseNode
        }
        if let taskId = parsed.single["--task"], !taskId.isEmpty {
          params["taskId"] = taskId
        }
        if let summary = parsed.single["--summary"], !summary.isEmpty {
          params["summary"] = summary
        }
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.propose_merge", params: params, timeoutMs: 60_000))
      emitSuccessResult(res)
      return 0

    case "merge-status":
      var params: [String: Any] = [:]
      if let mid = parsed.single["--merge-id"] ?? parsed.positional.first, !mid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        params["mergeId"] = mid.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.merge_status", params: params, timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "slot-release":
      let rawSlotId = parsed.single["--slot"] ?? parsed.positional.first ?? ""
      let slotId = rawSlotId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !slotId.isEmpty else {
        throw BpError.invalidArguments("bp slot-release requires <slotId>")
      }
      var params: [String: Any] = ["slotId": slotId]
      if let reason = parsed.single["--reason"], !reason.isEmpty {
        params["reason"] = reason
      }
      if parsed.flags.contains("--seal") {
        params["sealCheckpoint"] = true
        if params["sealLabel"] == nil {
          params["sealLabel"] = parsed.single["--label"] ?? "Sealed exploration slot"
        }
      }
      if let label = parsed.single["--label"], !label.isEmpty {
        params["sealLabel"] = label
      }
      let res = try unwrapReply(try client.call(method: "bp.tree.release_slot", params: params, timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "milestone":
      guard !parsed.positional.isEmpty else {
        throw BpError.invalidArguments("bp milestone requires <label>")
      }
      let label = parsed.positional.joined(separator: " ")
      var params: [String: Any] = ["label": label]
      if let note = parsed.single["--note"], !note.isEmpty {
        params["note"] = note
      }
      let res = try unwrapReply(try client.call(method: "bp.milestone", params: params, timeoutMs: 30_000))
      emitSuccessResult(res)
      return 0

    case "relay":
      try runRelayCommand(args: subArgs, client: client)
      return 0

    default:
      throw BpError.invalidArguments("Unknown command: \(subcommand)")
    }
  } catch {
    let code = (error as? BpError)?.errorCode ?? "INTERNAL_ERROR"
    let errObj: [String: Any] = [
      "ok": false,
      "code": code,
      "error": error.localizedDescription,
    ]
    if let encoded = BpJson.encodeCompact(errObj) {
      writeStderrLine(encoded)
    } else {
      writeStderrLine("Error [\(code)]: \(error.localizedDescription)")
    }
    return 1
  }
}

exit(mainEntry())
