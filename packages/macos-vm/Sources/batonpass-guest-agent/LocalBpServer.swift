import Darwin
import Foundation

/// Local `0o600` Unix Domain Socket server inside the Guest VM for the `bp` CLI and `bp mcp`.
/// Enforces:
/// - `0o700` owned non-symlink parent directory and `0o600` non-symlink socket path
/// - Mandatory `getpeereid(fd, &euid, &egid) == 0 && euid == getuid()` per connection
/// - Bounded 2 MiB single-line JSON request limit and max 16 concurrent clients
/// - Live client disconnect detection (`poll` + `recv(..., MSG_PEEK | MSG_DONTWAIT)`) forwarding
///   `guest_cancel` immediately so Host dismisses orphaned Ask cards on Ctrl+C / exit.
final class LocalBpServer {
  static let maxRequestLineBytes: Int = 2 * 1024 * 1024 // 2 MiB
  static let maxConcurrentClients: Int = 16

  static func defaultSocketPath() -> String {
    return (NSHomeDirectory() as NSString)
      .appendingPathComponent("Library/Application Support/BatonPassGuest/bp.sock")
  }

  private let socketPath: String
  private weak var vsockClient: VsockClient?
  private let acceptQueue = DispatchQueue(label: "dev.batonpass.guest.bpsock.accept")
  private let clientQueue = DispatchQueue(label: "dev.batonpass.guest.bpsock.client", attributes: .concurrent)

  private let lock = NSLock()
  private var listenFd: Int32 = -1
  private var boundInode: ino_t = 0
  private var stopped = false
  private var activeClients: Int = 0

  init(socketPath: String = LocalBpServer.defaultSocketPath(), vsockClient: VsockClient) {
    let expanded = (socketPath as NSString).expandingTildeInPath
    self.socketPath = URL(fileURLWithPath: expanded).standardizedFileURL.path
    self.vsockClient = vsockClient
  }

  func start() throws {
    let pathBytes = Array(socketPath.utf8)
    var probeAddr = sockaddr_un()
    let sunPathCapacity = MemoryLayout.size(ofValue: probeAddr.sun_path)
    guard pathBytes.count < sunPathCapacity else {
      throw GuestAgentError.invalidArguments(
        "bp.sock path exceeds macOS sun_path limit (\(sunPathCapacity - 1) bytes): \(socketPath)"
      )
    }

    let parentDir = URL(fileURLWithPath: socketPath).deletingLastPathComponent().path
    try ensurePrivateParentDirectory(parentDir)

    var existing = stat()
    if lstat(socketPath, &existing) == 0 {
      if (existing.st_mode & S_IFMT) == S_IFLNK {
        throw GuestAgentError.permissionDenied("Refusing symlink at bp.sock path: \(socketPath)")
      }
      if (existing.st_mode & S_IFMT) != S_IFSOCK {
        throw GuestAgentError.permissionDenied("Refusing non-socket file at bp.sock path: \(socketPath)")
      }
      if existing.st_uid != getuid() {
        throw GuestAgentError.permissionDenied("Refusing foreign-owned socket at bp.sock path: \(socketPath)")
      }
      unlink(socketPath)
    } else if errno != ENOENT {
      throw GuestAgentError.internalError("lstat(\(socketPath)) failed: \(String(cString: strerror(errno)))")
    }

    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw GuestAgentError.internalError("socket(AF_UNIX) failed: \(String(cString: strerror(errno)))")
    }

    probeAddr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutablePointer(to: &probeAddr.sun_path) { ptr in
      ptr.withMemoryRebound(to: CChar.self, capacity: sunPathCapacity) { dst in
        for (idx, byte) in pathBytes.enumerated() {
          dst[idx] = CChar(bitPattern: byte)
        }
        dst[pathBytes.count] = 0
      }
    }

    // Create socket with restrictive umask + explicit chmod 0600
    let oldMask = umask(0o077)
    let bindRes = withUnsafePointer(to: &probeAddr) { ptr -> Int32 in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        bind(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    _ = umask(oldMask)

    guard bindRes == 0 else {
      let err = errno
      close(fd)
      throw GuestAgentError.internalError("bind(\(socketPath)) failed: \(String(cString: strerror(err)))")
    }

    if chmod(socketPath, 0o600) != 0 {
      let err = errno
      close(fd)
      unlink(socketPath)
      throw GuestAgentError.internalError("chmod 0600 failed on \(socketPath): \(String(cString: strerror(err)))")
    }

    guard listen(fd, 16) == 0 else {
      let err = errno
      close(fd)
      unlink(socketPath)
      throw GuestAgentError.internalError("listen(\(socketPath)) failed: \(String(cString: strerror(err)))")
    }

    // Record bound socket inode immediately so stop() ONLY unlinks our own socket (never a replacement process's bp.sock!)
    var boundSt = stat()
    let recordedInode: ino_t = (lstat(socketPath, &boundSt) == 0 && (boundSt.st_mode & S_IFMT) == S_IFSOCK)
      ? boundSt.st_ino
      : 0

    lock.lock()
    listenFd = fd
    boundInode = recordedInode
    stopped = false
    lock.unlock()

    guestLog("Listening for local bp CLI/MCP on \(socketPath) (0600, same-UID enforced)")
    acceptQueue.async { [weak self] in
      self?.acceptLoop()
    }
  }

  func stop() {
    lock.lock()
    if stopped {
      lock.unlock()
      return
    }
    stopped = true
    let fd = listenFd
    let expectedInode = boundInode
    listenFd = -1
    boundInode = 0
    lock.unlock()

    if fd >= 0 {
      _ = shutdown(fd, SHUT_RDWR)
      close(fd)
    }

    var st = stat()
    if expectedInode != 0,
       lstat(socketPath, &st) == 0,
       (st.st_mode & S_IFMT) == S_IFSOCK,
       st.st_uid == getuid(),
       st.st_ino == expectedInode
    {
      unlink(socketPath)
    }
  }

  private func acceptLoop() {
    while true {
      lock.lock()
      let fd = listenFd
      let isStopped = stopped
      lock.unlock()
      if isStopped || fd < 0 { break }

      var clientAddr = sockaddr_un()
      var addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
      let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr -> Int32 in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
          accept(fd, sa, &addrLen)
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

    // Mandatory peer credential verification: strictly same UID as guest-agent
    var peerUid: uid_t = 0
    var peerGid: gid_t = 0
    guard getpeereid(fd, &peerUid, &peerGid) == 0, peerUid == getuid() else {
      guestLog("Rejected local bp.sock connection with mismatched peer UID")
      return
    }

    lock.lock()
    if stopped || activeClients >= Self.maxConcurrentClients {
      lock.unlock()
      Self.writeJsonLine(fd: fd, obj: [
        "ok": false,
        "code": "TOO_MANY_CLIENTS",
        "error": "Local bp server busy (max \(Self.maxConcurrentClients) concurrent requests)",
      ])
      return
    }
    activeClients += 1
    lock.unlock()

    defer {
      lock.lock()
      activeClients = max(0, activeClients - 1)
      lock.unlock()
    }

    var rcvTimeout = timeval(tv_sec: 10, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, socklen_t(MemoryLayout<timeval>.size))
    var sndTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sndTimeout, socklen_t(MemoryLayout<timeval>.size))

    guard let lineData = Self.readJsonLine(fd: fd, maxBytes: Self.maxRequestLineBytes) else {
      Self.writeJsonLine(fd: fd, obj: [
        "ok": false,
        "code": "INVALID_REQUEST",
        "error": "Failed reading single-line JSON request (max \(Self.maxRequestLineBytes) bytes)",
      ])
      return
    }

    guard let rawObj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
          let method = rawObj["method"] as? String,
          !method.isEmpty
    else {
      Self.writeJsonLine(fd: fd, obj: [
        "ok": false,
        "code": "INVALID_REQUEST",
        "error": "Request must be a JSON object with non-empty string field \"method\"",
      ])
      return
    }

    let params: [String: Any]
    if let rawParams = rawObj["params"], !(rawParams is NSNull) {
      guard let dict = rawParams as? [String: Any] else {
        Self.writeJsonLine(fd: fd, obj: [
          "ok": false,
          "code": "INVALID_PARAMS",
          "error": "Request field \"params\" must be a JSON object",
        ])
        return
      }
      params = dict
    } else {
      params = [:]
    }

    let agent = rawObj["agent"] as? [String: Any]
    let guestReqId: String
    if let rawId = rawObj["guestReqId"] as? String, !rawId.isEmpty, rawId.count <= 128 {
      guestReqId = rawId
    } else {
      guestReqId = "bp-\(UUID().uuidString.lowercased())"
    }

    let defaultTimeoutMs: Int
    switch method {
    case "bp.need_human":
      defaultTimeoutMs = 630_000
    case "bp.ask":
      defaultTimeoutMs = 330_000
    case "bp.act", "bp.exec":
      defaultTimeoutMs = 120_000
    default:
      defaultTimeoutMs = 30_000
    }

    var timeoutMs = defaultTimeoutMs
    if let parsedTimeout = GuestJson.parseNonNegativeInt(rawObj["timeoutMs"], maxValue: 660_000), parsedTimeout >= 1_000 {
      timeoutMs = parsedTimeout
    }

    guard let vsock = vsockClient else {
      Self.writeJsonLine(fd: fd, obj: [
        "ok": false,
        "code": "GUEST_DISCONNECTED",
        "error": "BatonPass Guest Agent VSOCK client is unavailable",
      ])
      return
    }

    let reply = vsock.callHost(
      guestReqId: guestReqId,
      method: method,
      params: params,
      agent: agent,
      timeoutMs: timeoutMs,
      isClientDisconnected: {
        Self.isPeerDisconnected(fd: fd)
      }
    )

    if !Self.isPeerDisconnected(fd: fd) {
      Self.writeJsonLine(fd: fd, obj: reply.toDict())
    }
  }

  private func ensurePrivateParentDirectory(_ dirPath: String) throws {
    var st = stat()
    if lstat(dirPath, &st) == 0 {
      if (st.st_mode & S_IFMT) == S_IFLNK {
        throw GuestAgentError.permissionDenied("Refusing symlink directory for bp.sock: \(dirPath)")
      }
      if (st.st_mode & S_IFMT) != S_IFDIR {
        throw GuestAgentError.permissionDenied("Expected directory for bp.sock parent: \(dirPath)")
      }
      if st.st_uid != getuid() {
        throw GuestAgentError.permissionDenied("bp.sock parent directory not owned by current user: \(dirPath)")
      }
      if (st.st_mode & 0o077) != 0 {
        _ = chmod(dirPath, 0o700)
      }
      return
    } else if errno != ENOENT {
      throw GuestAgentError.internalError("lstat(\(dirPath)) failed: \(String(cString: strerror(errno)))")
    }

    try FileManager.default.createDirectory(
      atPath: dirPath,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    _ = chmod(dirPath, 0o700)
  }

  private static func isPeerDisconnected(fd: Int32) -> Bool {
    var pfd = pollfd(fd: fd, events: Int16(POLLIN | POLLHUP | POLLERR), revents: 0)
    let rc = poll(&pfd, 1, 0)
    if rc < 0 {
      return errno != EINTR
    }
    if rc == 0 {
      return false
    }
    if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 {
      return true
    }
    if (pfd.revents & Int16(POLLIN)) != 0 {
      var peekByte: UInt8 = 0
      let n = recv(fd, &peekByte, 1, MSG_PEEK | MSG_DONTWAIT)
      if n == 0 {
        return true
      }
      if n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
        return true
      }
    }
    return false
  }

  private static func readJsonLine(fd: Int32, maxBytes: Int) -> Data? {
    var result = Data()
    var buf = [UInt8](repeating: 0, count: 4096)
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

  private static func writeJsonLine(fd: Int32, obj: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(obj),
          var data = try? JSONSerialization.data(withJSONObject: obj, options: [])
    else {
      return
    }
    data.append(0x0A)
    _ = data.withUnsafeBytes { rawBuf -> Bool in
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
  }
}
