import Darwin
import Foundation
import Virtualization

#if arch(arm64)

struct GuestAgentState {
  var connected: Bool = false
  var accessibility: Bool = false
  var screenRecording: Bool = false
  var displaySize: [String: Any]? = nil

  func permissionsDict() -> [String: Any] {
    return [
      "accessibility": accessibility,
      "screenRecording": screenRecording,
    ]
  }
}

/// Host-side Apple `VZVirtioSocketDevice` listener & framed JSON-RPC bridge (port 52910).
/// Wire format: 4-byte big-endian UInt32 length prefix + UTF-8 JSON payload (max 12 MiB).
/// Zero TCP/NIC/SSH exposure — strictly guest-to-host virtio-vsock channel.
final class VsockBridge: NSObject, VZVirtioSocketListenerDelegate {
  static let defaultPort: UInt32 = 52910
  static let maxFrameBytes: Int = 12 * 1024 * 1024
  static let allowedMethods: Set<String> = [
    "guest.permissions",
    "guest.observe",
    "guest.probe_point",
    "guest.probe_region",
    "guest.act",
    "guest.exec",
    "guest.set_clipboard",
    "guest.ping",
    "guest.get_selected_files",
    "guest.read_file_chunk",
    "guest.drain_trajectory",
    "guest.set_trajectory_recording",
  ]

  /// Strictly restricted to host-internal human drag-out gestures inside `batonpass-vmhost`.
  /// NEVER callable through external UDS `vm.guest_rpc`, Electron IPC, or MCP tools.
  static let hostInternalOnlyMethods: Set<String> = [
    "guest.get_selected_files",
    "guest.read_file_chunk",
  ]

  /// Holds strong ownership of `VZVirtioSocketConnection` and guarantees `close()` is called
  /// at most once, strictly serialized on `writeQueue` so `write(fd, ...)` can NEVER race with `close(fd)`.
  private final class ConnectionHandle {
    let connId: UInt64
    let connection: VZVirtioSocketConnection
    var shutdownIssued = false
    var closed = false

    init(connId: UInt64, connection: VZVirtioSocketConnection) {
      self.connId = connId
      self.connection = connection
    }
  }

  private final class PendingCall {
    let connId: UInt64
    let sem = DispatchSemaphore(value: 0)
    var response: RpcResponse?

    init(connId: UInt64) {
      self.connId = connId
    }
  }

  private let port: UInt32
  /// Lock ordering invariant: `writeQueue` -> `stateQueue` (NEVER acquire `writeQueue` inside `stateQueue`).
  private let stateQueue = DispatchQueue(label: "dev.batonpass.vmhost.vsock.state")
  private let writeQueue = DispatchQueue(label: "dev.batonpass.vmhost.vsock.write")

  private var listener: VZVirtioSocketListener?
  private var activeHandle: ConnectionHandle?
  private var activeConnId: UInt64 = 0
  private var nextReqId: Int = 1
  private var pendingCalls: [Int: PendingCall] = [:]
  private var guestState = GuestAgentState()
  private var stopped = false
  var onDisplaySizeChanged: ((CGSize) -> Void)?

  init(port: UInt32 = VsockBridge.defaultPort) {
    self.port = port
    super.init()
  }

  /// Registers `VZVirtioSocketListener` on the VM's virtio-socket device. Must be called on `vmQueue`.
  func attach(to vm: VZVirtualMachine) {
    guard let sockDev = vm.socketDevices.first as? VZVirtioSocketDevice else {
      logStderr("VZVirtioSocketDevice not present on VM; VSOCK guest bridge disabled")
      return
    }
    let l = VZVirtioSocketListener()
    l.delegate = self
    self.listener = l
    sockDev.setSocketListener(l, forPort: port)
  }

  func currentSnapshot() -> GuestAgentState {
    return stateQueue.sync { guestState }
  }

  func stop() {
    var oldHandle: ConnectionHandle?
    var toFail: [PendingCall] = []
    stateQueue.sync {
      stopped = true
      oldHandle = activeHandle
      activeHandle = nil
      activeConnId &+= 1
      toFail = Array(pendingCalls.values)
      pendingCalls.removeAll()
      guestState = GuestAgentState()
    }
    for call in toFail {
      call.response = .failure(code: -32020, message: "GUEST_DISCONNECTED: VM host shutting down")
      call.sem.signal()
    }
    if let h = oldHandle {
      shutdownHandle(h)
      closeHandleOnWriteQueue(h, synchronous: true)
    }
  }

  // MARK: - VZVirtioSocketListenerDelegate

  func listener(
    _ listener: VZVirtioSocketListener,
    shouldAcceptNewConnection connection: VZVirtioSocketConnection,
    from socketDevice: VZVirtioSocketDevice
  ) -> Bool {
    var replacedHandle: ConnectionHandle?
    var failedCalls: [PendingCall] = []
    var acceptedHandle: ConnectionHandle?

    stateQueue.sync {
      guard !stopped else { return }
      replacedHandle = activeHandle
      activeConnId &+= 1
      let handle = ConnectionHandle(connId: activeConnId, connection: connection)
      activeHandle = handle
      acceptedHandle = handle
      guestState = GuestAgentState(connected: true, accessibility: false, screenRecording: false, displaySize: nil)

      for (reqId, call) in pendingCalls {
        failedCalls.append(call)
        pendingCalls.removeValue(forKey: reqId)
      }
    }

    guard let newHandle = acceptedHandle else { return false }

    for call in failedCalls {
      call.response = .failure(code: -32020, message: "GUEST_RECONNECTED: Previous guest agent session replaced")
      call.sem.signal()
    }
    if let old = replacedHandle {
      // Shutdown old socket immediately to wake its readLoop; its single close() runs serialized on writeQueue
      shutdownHandle(old)
      closeHandleOnWriteQueue(old, synchronous: false)
    }

    let fd = connection.fileDescriptor
    var noSigPipe: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var sendTimeout = timeval(tv_sec: 15, tv_usec: 0)
    _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))

    emitGuestEvent(connected: true, accessibility: false, screenRecording: false, displaySize: nil)

    let readerQueue = DispatchQueue(label: "dev.batonpass.vmhost.vsock.read.\(newHandle.connId)")
    readerQueue.async { [weak self] in
      self?.readLoop(handle: newHandle)
    }
    return true
  }

  // MARK: - Framed RPC Call

  /// External UDS RPC entry point (`vm.guest_rpc`). Strictly blocks `hostInternalOnlyMethods`.
  func callGuest(method: String, params: [String: Any], timeoutMs: Int) -> RpcResponse {
    if Self.hostInternalOnlyMethods.contains(method) {
      return .failure(code: -32601, message: "Disallowed external call to host-internal method: \(method)")
    }
    guard Self.allowedMethods.contains(method) else {
      return .failure(code: -32601, message: "Disallowed guest RPC method: \(method)")
    }
    let clampedTimeout = max(1_000, min(90_000, timeoutMs))
    return performGuestCall(method: method, params: params, clampedTimeout: clampedTimeout)
  }

  /// Host-internal human-gesture-only RPC entry point (never exposed over UDS/MCP, never touches `vmQueue`).
  /// Supports tight budgets down to 50ms (e.g., 180ms Finder drag-out probe) and up to 30s for 2 MiB chunks.
  func callGuestHostInternal(method: String, params: [String: Any], timeoutMs: Int) -> RpcResponse {
    guard Self.hostInternalOnlyMethods.contains(method), Self.allowedMethods.contains(method) else {
      return .failure(code: -32601, message: "Method is not registered as host-internal: \(method)")
    }
    let clampedTimeout = max(50, min(30_000, timeoutMs))
    return performGuestCall(method: method, params: params, clampedTimeout: clampedTimeout)
  }

  private func performGuestCall(method: String, params: [String: Any], clampedTimeout: Int) -> RpcResponse {

    var targetHandle: ConnectionHandle?
    var reqId = 0
    var pending: PendingCall?

    stateQueue.sync {
      guard !stopped, let h = activeHandle, !h.closed else { return }
      targetHandle = h
      reqId = nextReqId
      nextReqId += 1
      let call = PendingCall(connId: h.connId)
      pendingCalls[reqId] = call
      pending = call
    }

    guard let handle = targetHandle, let call = pending else {
      return .failure(code: -32020, message: "GUEST_NOT_CONNECTED: BatonPass Guest Agent is not connected via VSOCK")
    }

    let requestObj: [String: Any] = [
      "id": reqId,
      "method": method,
      "params": params,
    ]
    guard JSONSerialization.isValidJSONObject(requestObj),
          let payload = try? JSONSerialization.data(withJSONObject: requestObj, options: [])
    else {
      stateQueue.sync { _ = pendingCalls.removeValue(forKey: reqId) }
      return .failure(code: -32602, message: "Invalid JSON parameters for guest RPC \(method)")
    }
    guard payload.count <= Self.maxFrameBytes else {
      stateQueue.sync { _ = pendingCalls.removeValue(forKey: reqId) }
      return .failure(code: -32602, message: "Guest RPC request exceeds 12 MiB frame limit")
    }

    // Serialized on writeQueue: connection.close() ONLY executes on writeQueue after setting handle.closed = true
    let writeOk = writeQueue.sync { () -> Bool in
      let stillUsable = stateQueue.sync {
        !self.stopped && self.activeConnId == handle.connId && !handle.closed && !handle.shutdownIssued
      }
      guard stillUsable else { return false }
      return Self.writeLengthPrefixedFrame(fd: handle.connection.fileDescriptor, payload: payload)
    }

    if !writeOk {
      stateQueue.sync { _ = pendingCalls.removeValue(forKey: reqId) }
      handleDisconnect(handle: handle)
      return .failure(code: -32021, message: "GUEST_WRITE_FAILED: Failed sending \(method) over VSOCK")
    }

    let waitResult = call.sem.wait(timeout: .now() + .milliseconds(clampedTimeout))
    if waitResult == .timedOut {
      stateQueue.sync { _ = pendingCalls.removeValue(forKey: reqId) }
      return .failure(code: -32022, message: "GUEST_RPC_TIMEOUT: \(method) timed out after \(clampedTimeout)ms")
    }

    let resp = call.response ?? .failure(code: -32020, message: "GUEST_EMPTY_RESPONSE")
    if method == "guest.permissions", case .success(let res) = resp {
      applyPermissionMetadata(from: res, connId: handle.connId, emitIfChanged: true)
    }
    return resp
  }

  // MARK: - Reader Loop & Frame I/O

  private func readLoop(handle: ConnectionHandle) {
    let fd = handle.connection.fileDescriptor
    let connId = handle.connId
    defer {
      handleDisconnect(handle: handle)
    }

    while true {
      guard let lenBytes = Self.readExact(fd: fd, count: 4) else {
        break
      }
      let frameLen =
        (Int(lenBytes[0]) << 24) |
        (Int(lenBytes[1]) << 16) |
        (Int(lenBytes[2]) << 8) |
        Int(lenBytes[3])

      if frameLen <= 0 || frameLen > Self.maxFrameBytes {
        logStderr("VSOCK invalid frame length (\(frameLen)); closing guest connection")
        break
      }

      guard let payload = Self.readExact(fd: fd, count: frameLen) else {
        break
      }

      guard let rawObj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
        logStderr("VSOCK malformed JSON frame; ignoring")
        continue
      }

      // 1. RPC response frame matching an in-flight request id
      if let idNum = rawObj["id"] as? NSNumber, CFGetTypeID(idNum) != CFBooleanGetTypeID() {
        let reqId = idNum.intValue
        var matchedCall: PendingCall?
        stateQueue.sync {
          if let c = pendingCalls[reqId], c.connId == connId {
            matchedCall = c
            pendingCalls.removeValue(forKey: reqId)
          }
        }
        if let call = matchedCall {
          let ok = ControlServer.parseJsonBool(rawObj["ok"]) ?? (rawObj["error"] == nil)
          if ok {
            let resultDict = (rawObj["result"] as? [String: Any]) ?? [:]
            call.response = .success(resultDict)
          } else {
            let errMsg: String
            if let s = rawObj["error"] as? String, !s.isEmpty {
              errMsg = s
            } else if let eObj = rawObj["error"] as? [String: Any], let m = eObj["message"] as? String {
              errMsg = m
            } else {
              errMsg = "Guest RPC failed"
            }
            call.response = .failure(code: -32023, message: errMsg)
          }
          call.sem.signal()
        }
        continue
      }

      // 2. Unsolicited guest status/hello push frame
      if let ev = rawObj["event"] as? String, (ev == "hello" || ev == "permissions") {
        applyPermissionMetadata(from: rawObj, connId: connId, emitIfChanged: true)
      }
    }
  }

  private func applyPermissionMetadata(from obj: [String: Any], connId: UInt64, emitIfChanged: Bool) {
    let permsDict = (obj["permissions"] as? [String: Any]) ?? obj
    let acc = ControlServer.parseJsonBool(permsDict["accessibility"])
    let scr = ControlServer.parseJsonBool(permsDict["screenRecording"])

    var parsedDisplay: [String: Any]?
    if let disp = obj["displaySize"] as? [String: Any],
       let w = ControlServer.parseJsonNonNegativeInt(disp["width"]), w > 0,
       let h = ControlServer.parseJsonNonNegativeInt(disp["height"]), h > 0
    {
      let scale = ControlServer.parseJsonFiniteDouble(disp["scale"]) ?? 2.0
      parsedDisplay = ["width": w, "height": h, "scale": scale]
    }

    var shouldEmit = false
    var snap = GuestAgentState()
    stateQueue.sync {
      guard !stopped && activeConnId == connId && activeHandle != nil else { return }
      guestState.connected = true
      if let a = acc { guestState.accessibility = a }
      if let s = scr { guestState.screenRecording = s }
      if let d = parsedDisplay { guestState.displaySize = d }
      snap = guestState
      shouldEmit = emitIfChanged
    }

    if shouldEmit {
      emitGuestEvent(
        connected: snap.connected,
        accessibility: snap.accessibility,
        screenRecording: snap.screenRecording,
        displaySize: snap.displaySize
      )
    }
    if let disp = parsedDisplay,
       let w = disp["width"] as? Int, w > 0,
       let h = disp["height"] as? Int, h > 0
    {
      onDisplaySizeChanged?(CGSize(width: CGFloat(w), height: CGFloat(h)))
    }
  }

  private func shutdownHandle(_ handle: ConnectionHandle) {
    let shouldShutdown: Bool = stateQueue.sync {
      guard !handle.shutdownIssued && !handle.closed else { return false }
      handle.shutdownIssued = true
      return true
    }
    if shouldShutdown {
      _ = shutdown(handle.connection.fileDescriptor, SHUT_RDWR)
    }
  }

  private func closeHandleOnWriteQueue(_ handle: ConnectionHandle, synchronous: Bool) {
    let closeWork = { [weak self] in
      guard let self = self else { return }
      let shouldClose: Bool = self.stateQueue.sync {
        guard !handle.closed else { return false }
        handle.shutdownIssued = true
        handle.closed = true
        return true
      }
      if shouldClose {
        handle.connection.close()
      }
    }
    if synchronous {
      writeQueue.sync(execute: closeWork)
    } else {
      writeQueue.async(execute: closeWork)
    }
  }

  private func handleDisconnect(handle: ConnectionHandle) {
    let connId = handle.connId
    var didDisconnectActive = false
    var toFail: [PendingCall] = []

    stateQueue.sync {
      if activeConnId == connId && activeHandle === handle {
        activeHandle = nil
        didDisconnectActive = !stopped
        guestState = GuestAgentState(connected: false, accessibility: false, screenRecording: false, displaySize: nil)
      }
      for (reqId, call) in pendingCalls where call.connId == connId {
        toFail.append(call)
        pendingCalls.removeValue(forKey: reqId)
      }
    }

    for call in toFail {
      call.response = .failure(code: -32020, message: "GUEST_DISCONNECTED: Guest agent connection closed")
      call.sem.signal()
    }
    shutdownHandle(handle)
    closeHandleOnWriteQueue(handle, synchronous: false)

    if didDisconnectActive {
      emitGuestEvent(connected: false, accessibility: false, screenRecording: false, displaySize: nil)
    }
  }

  private func emitGuestEvent(
    connected: Bool,
    accessibility: Bool,
    screenRecording: Bool,
    displaySize: [String: Any]?
  ) {
    var ev: [String: Any] = [
      "event": "guest_agent",
      "connected": connected,
      "permissions": [
        "accessibility": accessibility,
        "screenRecording": screenRecording,
      ],
    ]
    if let disp = displaySize {
      ev["displaySize"] = disp
    }
    JsonEmitter.shared.emit(ev)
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
        if n == 0 {
          return false
        }
        offset += n
      }
      return true
    }
    return ok ? data : nil
  }

  private static func writeLengthPrefixedFrame(fd: Int32, payload: Data) -> Bool {
    var header = [UInt8](repeating: 0, count: 4)
    let len = UInt32(payload.count)
    header[0] = UInt8((len >> 24) & 0xFF)
    header[1] = UInt8((len >> 16) & 0xFF)
    header[2] = UInt8((len >> 8) & 0xFF)
    header[3] = UInt8(len & 0xFF)

    var frame = Data(capacity: 4 + payload.count)
    frame.append(contentsOf: header)
    frame.append(payload)

    return frame.withUnsafeBytes { rawBuf -> Bool in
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

#endif
