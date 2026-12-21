import AppKit
import Darwin
import Foundation

enum GuestAgentError: LocalizedError {
  case invalidArguments(String)
  case permissionDenied(String)
  case invalidTarget(String)
  case internalError(String)

  var errorDescription: String? {
    switch self {
    case .invalidArguments(let msg): return msg
    case .permissionDenied(let msg): return msg
    case .invalidTarget(let msg): return msg
    case .internalError(let msg): return msg
    }
  }
}

enum GuestJson {
  static func parseBool(_ value: Any?) -> Bool? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
    return num.boolValue
  }

  static func parseNonNegativeInt(_ value: Any?, maxValue: Int = 1_000_000) -> Int? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d >= 0, d == floor(d) else { return nil }
    return Int(min(Double(maxValue), d))
  }

  static func parseFiniteDouble(_ value: Any?) -> Double? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite else { return nil }
    return d
  }
}

func guestLog(_ message: String) {
  fputs("[batonpass-guest-agent] \(message)\n", stderr)
  fflush(stderr)
}

func dispatchGuestRpc(method: String, params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
  switch method {
  case "guest.ping":
    return .success(["ok": true, "pong": true, "pid": Int(getpid())])
  case "guest.permissions":
    return .success(ScreenAndAx.permissionsPayload())
  case "guest.observe":
    return ScreenAndAx.handleObserve(params: params)
  case "guest.probe_point":
    return ScreenAndAx.handleProbePoint(params: params)
  case "guest.probe_region":
    return ScreenAndAx.handleProbeRegion(params: params)
  case "guest.act":
    return InputDriver.handleAct(params: params)
  case "guest.exec":
    return ShellRunner.handleExec(params: params)
  case "guest.set_clipboard":
    return ClipboardBridge.handleSetClipboard(params: params)
  case "guest.get_selected_files":
    return FileExportBridge.handleGetSelectedFiles(params: params)
  case "guest.read_file_chunk":
    return FileExportBridge.handleReadFileChunk(params: params)
  case "guest.drain_trajectory":
    return TrajectoryRecorder.shared.handleDrainTrajectory(params: params)
  case "guest.set_trajectory_recording":
    return TrajectoryRecorder.shared.handleSetTrajectoryRecording(params: params)
  default:
    return .failure(.invalidArguments("Unknown guest RPC method: \(method)"))
  }
}

// MARK: - CLI Entry Point

let cliArgs = Array(CommandLine.arguments.dropFirst())

if cliArgs.contains("--version") {
  print("batonpass-guest-agent 0.1.0")
  exit(0)
}

if cliArgs.contains("--check-permissions") {
  let payload = ScreenAndAx.permissionsPayload()
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
     let line = String(data: data, encoding: .utf8)
  {
    print(line)
    exit(0)
  }
  exit(1)
}

if let idx = cliArgs.firstIndex(of: "--check-export-chunk"), idx + 1 < cliArgs.count {
  let rawJson = cliArgs[idx + 1]
  guard rawJson.utf8.count <= 16_384,
        let data = rawJson.data(using: .utf8),
        let params = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else {
    print("{\"ok\":false,\"error\":\"Invalid JSON for --check-export-chunk\"}")
    exit(1)
  }
  switch FileExportBridge.handleReadFileChunk(params: params) {
  case .success(let res):
    var out = res
    out["ok"] = true
    if let outData = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]),
       let line = String(data: outData, encoding: .utf8)
    {
      print(line)
      exit(0)
    }
    exit(1)
  case .failure(let err):
    let errObj: [String: Any] = ["ok": false, "error": err.localizedDescription]
    if let outData = try? JSONSerialization.data(withJSONObject: errObj, options: [.sortedKeys]),
       let line = String(data: outData, encoding: .utf8)
    {
      print(line)
    }
    exit(1)
  }
}

if let idx = cliArgs.firstIndex(of: "--check-trajectory-sanitize"), idx + 1 < cliArgs.count {
  let rawJson = cliArgs[idx + 1]
  guard rawJson.utf8.count <= 65_536,
        let data = rawJson.data(using: .utf8),
        let params = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else {
    print("{\"ok\":false,\"error\":\"Invalid JSON for --check-trajectory-sanitize\"}")
    exit(1)
  }
  switch TrajectoryRecorder.evaluateSanitizeCheck(params: params) {
  case .success(let res):
    if let outData = try? JSONSerialization.data(withJSONObject: res, options: [.sortedKeys]),
       let line = String(data: outData, encoding: .utf8)
    {
      print(line)
      exit(0)
    }
    exit(1)
  case .failure(let err):
    let errObj: [String: Any] = ["ok": false, "error": err.localizedDescription]
    if let outData = try? JSONSerialization.data(withJSONObject: errObj, options: [.sortedKeys]),
       let line = String(data: outData, encoding: .utf8)
    {
      print(line)
    }
    exit(1)
  }
}

var vsockPort = VsockClient.defaultPort
if let portIdx = cliArgs.firstIndex(of: "--port"), portIdx + 1 < cliArgs.count,
   let parsedPort = UInt32(cliArgs[portIdx + 1]), parsedPort > 0
{
  vsockPort = parsedPort
}

var bpSockPath = LocalBpServer.defaultSocketPath()
if let sockIdx = cliArgs.firstIndex(of: "--bp-sock"), sockIdx + 1 < cliArgs.count {
  let candidate = cliArgs[sockIdx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
  if !candidate.isEmpty {
    bpSockPath = candidate
  }
}

// Initialize NSApplication with `.prohibited` policy (pure background agent: zero Dock icon, zero menu bar)
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let client = VsockClient(
  port: vsockPort,
  statusProvider: { ScreenAndAx.permissionsPayload() },
  handler: { method, params in dispatchGuestRpc(method: method, params: params) }
)

let bpServer = LocalBpServer(socketPath: bpSockPath, vsockClient: client)
do {
  try bpServer.start()
} catch {
  guestLog("Warning: failed starting LocalBpServer at \(bpSockPath): \(error.localizedDescription)")
}

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let sigQueue = DispatchQueue(label: "dev.batonpass.guest.signals")
let sigintSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
sigintSrc.setEventHandler {
  guestLog("Received SIGINT, shutting down")
  TrajectoryRecorder.shared.stop()
  bpServer.stop()
  client.stop()
  DispatchQueue.main.async { NSApplication.shared.terminate(nil); exit(0) }
}
sigintSrc.resume()

let sigtermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
sigtermSrc.setEventHandler {
  guestLog("Received SIGTERM, shutting down")
  TrajectoryRecorder.shared.stop()
  bpServer.stop()
  client.stop()
  DispatchQueue.main.async { NSApplication.shared.terminate(nil); exit(0) }
}
sigtermSrc.resume()

// P0-5: TrajectoryRecorder stays strictly OFF by default until host explicitly enables recording
// via `guest.set_trajectory_recording({ enabled: true })`.

let vsockThread = Thread {
  client.runForever()
}
vsockThread.name = "dev.batonpass.guest.vsock"
vsockThread.start()

guestLog("Starting batonpass-guest-agent (AF_VSOCK port \(vsockPort))")
app.run()
