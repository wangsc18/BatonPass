import Darwin
import Foundation

enum RpcResponse {
  case success([String: Any])
  case failure(code: Int, message: String)
}

/// Authenticated local Unix Domain Socket JSON-RPC 2.0 server (`0o600` socket inside `0o700` dir).
/// Enforces constant-time bearer token check from `BATONPASS_VM_TOKEN` and never leaks token in errors.
final class ControlServer {
  typealias Handler = (_ method: String, _ params: [String: Any]) -> RpcResponse

  /// Strictly extracts a JSON boolean without accepting numeric `0`/`1`.
  static func parseJsonBool(_ value: Any?) -> Bool? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
    return num.boolValue
  }

  /// Strictly extracts a bounded non-negative integer from JSON without accepting booleans or NaN/Inf.
  static func parseJsonNonNegativeInt(_ value: Any?, maxValue: Int = 99_999) -> Int? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d >= 0, d == floor(d) else { return nil }
    let clamped = min(Double(maxValue), d)
    return Int(clamped)
  }

  /// Strictly extracts a finite JSON floating-point number without accepting booleans or NaN/Inf.
  static func parseJsonFiniteDouble(_ value: Any?) -> Double? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite else { return nil }
    return d
  }

  private static let maxLineBytes = 8 * 1024 * 1024 // 8 MiB safety cap (supports vm.guest_call_reply carrying observe screenshots)
  private let socketPath: String
  private let authTokenBytes: [UInt8]
  private let handler: Handler
  private let acceptQueue = DispatchQueue(label: "dev.batonpass.vmhost.uds.accept")
  private let clientQueue = DispatchQueue(label: "dev.batonpass.vmhost.uds.client", attributes: .concurrent)

  private var listenFd: Int32 = -1
  private var stopped = false

  init(socketPath: String, authToken: String, handler: @escaping Handler) throws {
    let normalized = URL(fileURLWithPath: socketPath).standardizedFileURL.path
    guard normalized.utf8.count < 103 else {
      throw VmHostError.invalidArguments("Control socket path exceeds macOS sun_path limit (103 bytes): \(normalized)")
    }
    self.socketPath = normalized
    self.authTokenBytes = Array(authToken.utf8)
    self.handler = handler
  }

  func start() throws {
    let parentDir = URL(fileURLWithPath: socketPath).deletingLastPathComponent().path
    _ = try ensurePrivateDirectory(parentDir)

    var existing = stat()
    if lstat(socketPath, &existing) == 0 {
      if (existing.st_mode & S_IFMT) == S_IFLNK {
        throw VmHostError.securityViolation("Refusing symlink at control socket path: \(socketPath)")
      }
      if (existing.st_mode & S_IFMT) != S_IFSOCK {
        throw VmHostError.securityViolation("Refusing non-socket file at control socket path: \(socketPath)")
      }
      if existing.st_uid != getuid() {
        throw VmHostError.securityViolation("Refusing foreign-owned socket at: \(socketPath)")
      }
      unlink(socketPath)
    }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
      let err = errno
      throw VmHostError.ioError("socket(AF_UNIX) failed: \(String(cString: strerror(err)))")
    }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8)
    let sunPathCapacity = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count < sunPathCapacity else {
      close(fd)
      throw VmHostError.invalidArguments("Control socket path too long for sockaddr_un")
    }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
      ptr.withMemoryRebound(to: CChar.self, capacity: sunPathCapacity) { dst in
        for (idx, byte) in pathBytes.enumerated() {
          dst[idx] = CChar(bitPattern: byte)
        }
        dst[pathBytes.count] = 0
      }
    }

    let bindRes = withUnsafePointer(to: &addr) { ptr -> Int32 in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        bind(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard bindRes == 0 else {
      let err = errno
      close(fd)
      throw VmHostError.ioError("bind(\(socketPath)) failed: \(String(cString: strerror(err)))")
    }

    if chmod(socketPath, 0o600) != 0 {
      let err = errno
      close(fd)
      unlink(socketPath)
      throw VmHostError.ioError("chmod 0600 failed on \(socketPath): \(String(cString: strerror(err)))")
    }

    guard listen(fd, 16) == 0 else {
      let err = errno
      close(fd)
      unlink(socketPath)
      throw VmHostError.ioError("listen(\(socketPath)) failed: \(String(cString: strerror(err)))")
    }

    self.listenFd = fd
    acceptQueue.async { [weak self] in
      self?.acceptLoop()
    }
  }

  func stop() {
    if stopped { return }
    stopped = true
    if listenFd >= 0 {
      shutdown(listenFd, SHUT_RDWR)
      close(listenFd)
      listenFd = -1
    }
    var st = stat()
    if lstat(socketPath, &st) == 0 && (st.st_mode & S_IFMT) == S_IFSOCK && st.st_uid == getuid() {
      unlink(socketPath)
    }
  }

  private func acceptLoop() {
    while !stopped && listenFd >= 0 {
      var clientAddr = sockaddr_un()
      var addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
      let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr -> Int32 in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
          accept(listenFd, sa, &addrLen)
        }
      }
      if clientFd < 0 {
        if errno == EINTR { continue }
        break
      }
      clientQueue.async { [weak self] in
        self?.handleClient(fd: clientFd)
      }
    }
  }

  private func handleClient(fd: Int32) {
    defer { close(fd) }
    var noSigPipe: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var recvTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &recvTimeout, socklen_t(MemoryLayout<timeval>.size))
    var sendTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 4096)

    while !stopped {
      let n = read(fd, &chunk, chunk.count)
      if n <= 0 {
        break
      }
      buffer.append(contentsOf: chunk[0..<n])
      if buffer.count > Self.maxLineBytes {
        sendJson(fd: fd, obj: [
          "jsonrpc": "2.0",
          "id": NSNull(),
          "ok": false,
          "error": ["code": -32600, "message": "Request line exceeds 1 MiB limit"],
        ])
        return
      }

      while let nlIdx = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer.subdata(in: 0..<nlIdx)
        buffer.removeSubrange(0...nlIdx)
        guard !lineData.isEmpty else { continue }
        let reply = processLine(lineData)
        sendJson(fd: fd, obj: reply)
      }
    }
  }

  private func processLine(_ data: Data) -> [String: Any] {
    guard let rawObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return [
        "jsonrpc": "2.0",
        "id": NSNull(),
        "ok": false,
        "error": ["code": -32700, "message": "Parse error"],
      ]
    }

    let reqId: Any = rawObj["id"] ?? NSNull()
    guard let token = rawObj["token"] as? String, constantTimeEqual(token, expected: authTokenBytes) else {
      return [
        "jsonrpc": "2.0",
        "id": reqId,
        "ok": false,
        "error": ["code": -32001, "message": "Unauthorized VM control token"],
      ]
    }
    guard let method = rawObj["method"] as? String, !method.isEmpty else {
      return [
        "jsonrpc": "2.0",
        "id": reqId,
        "ok": false,
        "error": ["code": -32600, "message": "Missing RPC method"],
      ]
    }

    let params = (rawObj["params"] as? [String: Any]) ?? [:]
    switch handler(method, params) {
    case .success(let result):
      return [
        "jsonrpc": "2.0",
        "id": reqId,
        "ok": true,
        "result": result,
      ]
    case .failure(let code, let message):
      let safeMessage = sanitizeToken(message)
      return [
        "jsonrpc": "2.0",
        "id": reqId,
        "ok": false,
        "error": ["code": code, "message": safeMessage],
      ]
    }
  }

  private func sanitizeToken(_ msg: String) -> String {
    guard let tokenStr = String(bytes: authTokenBytes, encoding: .utf8), !tokenStr.isEmpty else {
      return msg
    }
    return msg.replacingOccurrences(of: tokenStr, with: "[REDACTED]")
  }

  private func constantTimeEqual(_ candidate: String, expected: [UInt8]) -> Bool {
    let candBytes = Array(candidate.utf8)
    let maxLen = max(candBytes.count, expected.count)
    guard maxLen > 0 else { return false }
    var diff: UInt8 = candBytes.count == expected.count ? 0 : 1
    for i in 0..<maxLen {
      let a: UInt8 = i < candBytes.count ? candBytes[i] : 0
      let b: UInt8 = i < expected.count ? expected[i] : 0
      diff |= a ^ b
    }
    return diff == 0
  }

  private func sendJson(fd: Int32, obj: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(obj),
          var data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    else {
      return
    }
    data.append(0x0A)
    data.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return }
      var offset = 0
      while offset < rawBuf.count {
        let n = write(fd, base.advanced(by: offset), rawBuf.count - offset)
        if n < 0 {
          if errno == EINTR { continue }
          break
        }
        if n == 0 { break }
        offset += n
      }
    }
  }
}
