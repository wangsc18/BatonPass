import Darwin
import Foundation

/// POSIX `AF_VSOCK` client for macOS Guest -> Host `VZVirtioSocketDevice` communication (port 52910).
/// Wire format: 4-byte big-endian UInt32 length prefix + UTF-8 JSON payload (max 12 MiB).
final class VsockClient {
  static let hostCid: UInt32 = 2          // VMADDR_CID_HOST
  static let defaultPort: UInt32 = 52910
  static let maxFrameBytes: Int = 12 * 1024 * 1024

  typealias RpcHandler = (_ method: String, _ params: [String: Any]) -> Result<[String: Any], GuestAgentError>
  typealias StatusProvider = () -> [String: Any]

  struct HostCallResult {
    let ok: Bool
    let result: Any?
    let code: String?
    let error: String?

    func toDict() -> [String: Any] {
      if ok {
        return [
          "ok": true,
          "result": result ?? [String: Any](),
        ]
      }
      return [
        "ok": false,
        "code": (code?.isEmpty == false ? code! : "HOST_ERROR"),
        "error": (error?.isEmpty == false ? error! : "Host call failed"),
      ]
    }
  }

  /// Single-owner fd wrapper guaranteeing `close(fd)` runs at most once, strictly serialized on `writeQueue`.
  private final class SocketHandle {
    let fd: Int32
    var shutdownIssued = false
    var closed = false

    init(fd: Int32) {
      self.fd = fd
    }
  }

  private final class PendingHostCall {
    let guestReqId: String
    let handle: SocketHandle
    let sem = DispatchSemaphore(value: 0)
    var reply: HostCallResult?

    init(guestReqId: String, handle: SocketHandle) {
      self.guestReqId = guestReqId
      self.handle = handle
    }
  }

  private let port: UInt32
  private let handler: RpcHandler
  private let statusProvider: StatusProvider
  /// Lock ordering invariant: `writeQueue` -> `fdLock` (NEVER acquire `writeQueue` while holding `fdLock`).
  private let writeQueue = DispatchQueue(label: "dev.batonpass.guest.vsock.write")
  private let workerQueue = DispatchQueue(label: "dev.batonpass.guest.vsock.worker", attributes: .concurrent)

  private var stopped = false
  private var currentHandle: SocketHandle?
  private var pendingHostCalls: [String: PendingHostCall] = [:]
  private let fdLock = NSLock()

  init(
    port: UInt32 = VsockClient.defaultPort,
    statusProvider: @escaping StatusProvider,
    handler: @escaping RpcHandler
  ) {
    self.port = port
    self.statusProvider = statusProvider
    self.handler = handler
  }

  func stop() {
    fdLock.lock()
    stopped = true
    let handle = currentHandle
    currentHandle = nil
    let toFail = Array(pendingHostCalls.values)
    pendingHostCalls.removeAll()
    fdLock.unlock()

    for call in toFail {
      call.reply = HostCallResult(
        ok: false,
        result: nil,
        code: "GUEST_DISCONNECTED",
        error: "BatonPass Guest Agent is shutting down"
      )
      call.sem.signal()
    }

    if let h = handle {
      shutdownSocket(h)
      closeSocketOnWriteQueue(h, synchronous: true)
    }
  }

  /// Sends a reverse Guest->Host `guest_call` frame over the active AF_VSOCK channel and waits
  /// for the matching `host_reply` frame without blocking Host->Guest RPC dispatch.
  /// Polls `isClientDisconnected` every <= 200ms and sends `guest_cancel` immediately on disconnect/timeout.
  func callHost(
    guestReqId: String,
    method: String,
    params: [String: Any],
    agent: [String: Any]?,
    timeoutMs: Int,
    isClientDisconnected: (() -> Bool)? = nil
  ) -> HostCallResult {
    let clampedTimeoutMs = max(1_000, min(660_000, timeoutMs))

    fdLock.lock()
    if stopped {
      fdLock.unlock()
      return HostCallResult(ok: false, result: nil, code: "GUEST_DISCONNECTED", error: "Guest agent is stopped")
    }
    guard let handle = currentHandle, !handle.closed, !handle.shutdownIssued else {
      fdLock.unlock()
      return HostCallResult(
        ok: false,
        result: nil,
        code: "GUEST_DISCONNECTED",
        error: "Not connected to BatonPass host over AF_VSOCK"
      )
    }
    if pendingHostCalls[guestReqId] != nil {
      fdLock.unlock()
      return HostCallResult(
        ok: false,
        result: nil,
        code: "DUPLICATE_GUEST_REQ_ID",
        error: "Duplicate in-flight guestReqId: \(guestReqId)"
      )
    }
    let pending = PendingHostCall(guestReqId: guestReqId, handle: handle)
    pendingHostCalls[guestReqId] = pending
    fdLock.unlock()

    var frame: [String: Any] = [
      "type": "guest_call",
      "guestReqId": guestReqId,
      "method": method,
      "params": params,
    ]
    if let agentObj = agent {
      frame["agent"] = agentObj
    }

    guard sendFrame(handle: handle, obj: frame) else {
      fdLock.lock()
      if pendingHostCalls[guestReqId] === pending {
        pendingHostCalls.removeValue(forKey: guestReqId)
      }
      fdLock.unlock()
      return HostCallResult(
        ok: false,
        result: nil,
        code: "GUEST_WRITE_FAILED",
        error: "Failed sending \(method) over AF_VSOCK"
      )
    }

    let deadline = Date().addingTimeInterval(Double(clampedTimeoutMs) / 1000.0)
    while true {
      let remainingMs = Int(ceil(deadline.timeIntervalSinceNow * 1000.0))
      if remainingMs <= 0 {
        fdLock.lock()
        let stillPending = (pendingHostCalls[guestReqId] === pending)
        if stillPending {
          pendingHostCalls.removeValue(forKey: guestReqId)
        }
        fdLock.unlock()
        if !stillPending, let reply = pending.reply {
          return reply
        }
        sendGuestCancel(guestReqId: guestReqId)
        return HostCallResult(
          ok: false,
          result: nil,
          code: "HOST_CALL_TIMEOUT",
          error: "Host call \(method) timed out after \(clampedTimeoutMs)ms"
        )
      }

      let sliceMs = min(200, remainingMs)
      if pending.sem.wait(timeout: .now() + .milliseconds(sliceMs)) == .success {
        return pending.reply ?? HostCallResult(
          ok: false,
          result: nil,
          code: "EMPTY_HOST_REPLY",
          error: "Received empty reply from host for \(method)"
        )
      }

      if isClientDisconnected?() == true {
        fdLock.lock()
        if pendingHostCalls[guestReqId] === pending {
          pendingHostCalls.removeValue(forKey: guestReqId)
        }
        fdLock.unlock()
        sendGuestCancel(guestReqId: guestReqId)
        return HostCallResult(
          ok: false,
          result: nil,
          code: "CLIENT_DISCONNECTED",
          error: "Local bp client disconnected while waiting for \(method)"
        )
      }
    }
  }

  func sendGuestCancel(guestReqId: String) {
    fdLock.lock()
    let handle = currentHandle
    fdLock.unlock()
    guard let h = handle else { return }
    _ = sendFrame(handle: h, obj: [
      "type": "guest_cancel",
      "guestReqId": guestReqId,
    ])
  }

  /// Blocking reconnect loop (intended to run on a dedicated background thread while `NSApplication` runs on main).
  func runForever() {
    var backoffSeconds: Double = 1.0

    while !isStopped() {
      let fd = connectToHost()
      if fd < 0 {
        Thread.sleep(forTimeInterval: backoffSeconds)
        backoffSeconds = min(5.0, backoffSeconds * 1.5)
        continue
      }

      backoffSeconds = 1.0
      let handle = SocketHandle(fd: fd)
      if !installActiveHandle(handle) {
        close(fd)
        break
      }
      guestLog("Connected to host via AF_VSOCK (CID=\(Self.hostCid), port=\(port))")

      // 1. Send immediate hello with current permissions & display geometry
      let initialStatus = statusProvider()
      var helloFrame = initialStatus
      helloFrame["event"] = "hello"
      _ = sendFrame(handle: handle, obj: helloFrame)

      // 2. Start lightweight 5s permission-change watcher so toggling macOS TCC switches updates host UI live
      let watcherStopped = AtomicFlag()
      let watcherQueue = DispatchQueue(label: "dev.batonpass.guest.permwatch")
      var lastSignature = Self.statusSignature(initialStatus)
      watcherQueue.async { [weak self] in
        while !watcherStopped.get() {
          Thread.sleep(forTimeInterval: 5.0)
          guard let self = self, !watcherStopped.get(), !self.isStopped() else { break }
          let snap = self.statusProvider()
          let sig = Self.statusSignature(snap)
          if sig != lastSignature {
            lastSignature = sig
            var ev = snap
            ev["event"] = "permissions"
            if !self.sendFrame(handle: handle, obj: ev) {
              break
            }
          }
        }
      }

      // 3. Read framed RPC requests until EOF / disconnect
      readLoop(handle: handle)

      watcherStopped.set(true)
      clearAndCloseHandle(handle)
      guestLog("Disconnected from host VSOCK; will reconnect in 1s")
      if !isStopped() {
        Thread.sleep(forTimeInterval: 1.0)
      }
    }
  }

  private func isStopped() -> Bool {
    fdLock.lock()
    defer { fdLock.unlock() }
    return stopped
  }

  private func installActiveHandle(_ handle: SocketHandle) -> Bool {
    fdLock.lock()
    defer { fdLock.unlock() }
    guard !stopped else { return false }
    currentHandle = handle
    return true
  }

  private func shutdownSocket(_ handle: SocketHandle) {
    fdLock.lock()
    let shouldShutdown = !handle.shutdownIssued && !handle.closed
    if shouldShutdown {
      handle.shutdownIssued = true
    }
    fdLock.unlock()
    if shouldShutdown {
      _ = shutdown(handle.fd, SHUT_RDWR)
    }
  }

  private func closeSocketOnWriteQueue(_ handle: SocketHandle, synchronous: Bool) {
    let closeWork = { [weak self] in
      guard let self = self else { return }
      self.fdLock.lock()
      let shouldClose = !handle.closed
      if shouldClose {
        handle.shutdownIssued = true
        handle.closed = true
      }
      self.fdLock.unlock()
      if shouldClose {
        close(handle.fd)
      }
    }
    if synchronous {
      writeQueue.sync(execute: closeWork)
    } else {
      writeQueue.async(execute: closeWork)
    }
  }

  private func clearAndCloseHandle(_ handle: SocketHandle) {
    fdLock.lock()
    if currentHandle === handle {
      currentHandle = nil
    }
    var toFail: [PendingHostCall] = []
    for (reqId, call) in pendingHostCalls where call.handle === handle {
      toFail.append(call)
      pendingHostCalls.removeValue(forKey: reqId)
    }
    fdLock.unlock()

    for call in toFail {
      call.reply = HostCallResult(
        ok: false,
        result: nil,
        code: "GUEST_DISCONNECTED",
        error: "VSOCK connection to BatonPass host closed"
      )
      call.sem.signal()
    }

    shutdownSocket(handle)
    closeSocketOnWriteQueue(handle, synchronous: true)
  }

  private func connectToHost() -> Int32 {
    let fd = socket(AF_VSOCK, SOCK_STREAM, 0)
    guard fd >= 0 else {
      return -1
    }

    var noSigPipe: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var sendTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

    // Construct packed Darwin `struct sockaddr_vm` (12 bytes):
    // uint8 svm_len (12), sa_family_t svm_family (AF_VSOCK), uint16 svm_reserved1 (0),
    // uint32 svm_port (host order), uint32 svm_cid (host order)
    var addrBytes = [UInt8](repeating: 0, count: 12)
    addrBytes[0] = 12
    addrBytes[1] = UInt8(AF_VSOCK)
    var portHost = port
    var cidHost = Self.hostCid
    memcpy(&addrBytes[4], &portHost, 4)
    memcpy(&addrBytes[8], &cidHost, 4)

    let rc = addrBytes.withUnsafeBytes { rawBuf -> Int32 in
      guard let base = rawBuf.baseAddress else { return -1 }
      return connect(fd, base.assumingMemoryBound(to: sockaddr.self), socklen_t(addrBytes.count))
    }
    if rc != 0 {
      close(fd)
      return -1
    }
    return fd
  }

  private func readLoop(handle: SocketHandle) {
    let fd = handle.fd
    while !isStopped() {
      guard let lenBytes = Self.readExact(fd: fd, count: 4) else {
        return
      }
      let frameLen =
        (Int(lenBytes[0]) << 24) |
        (Int(lenBytes[1]) << 16) |
        (Int(lenBytes[2]) << 8) |
        Int(lenBytes[3])

      if frameLen <= 0 || frameLen > Self.maxFrameBytes {
        guestLog("Invalid VSOCK frame length (\(frameLen)); closing connection")
        return
      }

      guard let payload = Self.readExact(fd: fd, count: frameLen) else {
        return
      }

      guard let rawObj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
        guestLog("Malformed VSOCK JSON frame; ignoring")
        continue
      }

      // 1. Reverse RPC reply from Host (`type == "host_reply"`)
      if let frameType = rawObj["type"] as? String, frameType == "host_reply" {
        guard let guestReqId = rawObj["guestReqId"] as? String, !guestReqId.isEmpty else {
          guestLog("Malformed host_reply without guestReqId; ignoring")
          continue
        }
        fdLock.lock()
        let matched = pendingHostCalls.removeValue(forKey: guestReqId)
        fdLock.unlock()
        if let call = matched {
          let ok = GuestJson.parseBool(rawObj["ok"]) ?? false
          call.reply = HostCallResult(
            ok: ok,
            result: rawObj["result"],
            code: rawObj["code"] as? String,
            error: rawObj["error"] as? String
          )
          call.sem.signal()
        }
        continue
      }

      // 2. Host -> Guest RPC request (`id` + `method`)
      guard let idNum = rawObj["id"] as? NSNumber,
            CFGetTypeID(idNum) != CFBooleanGetTypeID(),
            let method = rawObj["method"] as? String,
            !method.isEmpty
      else {
        guestLog("Malformed VSOCK request frame; ignoring")
        continue
      }

      let reqId = idNum.intValue
      let params = (rawObj["params"] as? [String: Any]) ?? [:]

      workerQueue.async { [weak self] in
        guard let self = self else { return }
        let reply: [String: Any]
        switch self.handler(method, params) {
        case .success(let res):
          reply = [
            "id": reqId,
            "ok": true,
            "result": res,
          ]
        case .failure(let err):
          reply = [
            "id": reqId,
            "ok": false,
            "error": err.localizedDescription,
          ]
        }
        _ = self.sendFrame(handle: handle, obj: reply)
      }
    }
  }

  private func sendFrame(handle: SocketHandle, obj: [String: Any]) -> Bool {
    guard JSONSerialization.isValidJSONObject(obj),
          let payload = try? JSONSerialization.data(withJSONObject: obj, options: []),
          payload.count <= Self.maxFrameBytes
    else {
      return false
    }

    var header = [UInt8](repeating: 0, count: 4)
    let len = UInt32(payload.count)
    header[0] = UInt8((len >> 24) & 0xFF)
    header[1] = UInt8((len >> 16) & 0xFF)
    header[2] = UInt8((len >> 8) & 0xFF)
    header[3] = UInt8(len & 0xFF)

    var frame = Data(capacity: 4 + payload.count)
    frame.append(contentsOf: header)
    frame.append(payload)

    // Serialized on writeQueue: close(fd) ONLY executes on writeQueue after setting handle.closed = true
    return writeQueue.sync {
      fdLock.lock()
      let isUsable = (currentHandle === handle && !stopped && !handle.closed && !handle.shutdownIssued)
      fdLock.unlock()
      guard isUsable else { return false }

      return frame.withUnsafeBytes { rawBuf -> Bool in
        guard let base = rawBuf.baseAddress else { return false }
        var offset = 0
        while offset < rawBuf.count {
          let n = write(handle.fd, base.advanced(by: offset), rawBuf.count - offset)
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

  private static func readExact(fd: Int32, count: Int) -> Data? {
    var data = Data(count: count)
    let ok = data.withUnsafeMutableBytes { rawBuf -> Bool in
      guard let base = rawBuf.baseAddress else { return false }
      var offset = 0
      while offset < count {
        let n = read(fd, base.advanced(by: offset), count - offset)
        if n < 0 {
          if errno == EINTR { continue }
          return false
        }
        if n == 0 { return false }
        offset += n
      }
      return true
    }
    return ok ? data : nil
  }

  private static func statusSignature(_ status: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys]),
          let s = String(data: data, encoding: .utf8)
    else {
      return ""
    }
    return s
  }
}

private final class AtomicFlag {
  private let lock = NSLock()
  private var value = false

  func get() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return value
  }

  func set(_ next: Bool) {
    lock.lock()
    value = next
    lock.unlock()
  }
}
