import Darwin
import Foundation

/// Bounded `/bin/zsh -lc` executor for `guest.exec` with guaranteed process-group timeout termination
/// (`posix_spawn` + `POSIX_SPAWN_SETPGROUP`) and 64 KiB stdout/stderr truncation caps.
enum ShellRunner {
  static let maxCommandChars = 8192
  static let minTimeoutMs = 1_000
  static let maxTimeoutMs = 60_000
  static let defaultTimeoutMs = 15_000
  static let maxOutputBytes = 64 * 1024

  static func handleExec(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let command = params["command"] as? String else {
      return .failure(.invalidArguments("guest.exec requires string params.command"))
    }
    let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, command.count <= maxCommandChars, !command.contains("\0") else {
      return .failure(.invalidArguments("guest.exec command must be non-empty and <= \(maxCommandChars) chars"))
    }

    var timeoutMs = defaultTimeoutMs
    if let rawTimeout = params["timeoutMs"], !(rawTimeout is NSNull) {
      guard let parsed = GuestJson.parseNonNegativeInt(rawTimeout, maxValue: maxTimeoutMs),
            parsed >= minTimeoutMs
      else {
        return .failure(.invalidArguments("guest.exec timeoutMs must be integer in \(minTimeoutMs)..\(maxTimeoutMs)"))
      }
      timeoutMs = parsed
    }

    var resolvedCwd: String?
    if let rawCwd = params["cwd"] as? String, !rawCwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      let expanded = (rawCwd.trimmingCharacters(in: .whitespacesAndNewlines) as NSString).expandingTildeInPath
      var isDir: ObjCBool = false
      guard FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir), isDir.boolValue else {
        return .failure(.invalidTarget("Working directory does not exist or is not a directory: \(rawCwd)"))
      }
      resolvedCwd = expanded
    }

    return executeInProcessGroup(command: command, cwd: resolvedCwd, timeoutMs: timeoutMs)
  }

  private static func executeInProcessGroup(
    command: String,
    cwd: String?,
    timeoutMs: Int
  ) -> Result<[String: Any], GuestAgentError> {
    let startTime = Date()

    var outPipe: [Int32] = [-1, -1]
    var errPipe: [Int32] = [-1, -1]
    guard pipe(&outPipe) == 0 else {
      return .failure(.internalError("pipe(stdout) failed: \(String(cString: strerror(errno)))"))
    }
    guard pipe(&errPipe) == 0 else {
      close(outPipe[0]); close(outPipe[1])
      return .failure(.internalError("pipe(stderr) failed: \(String(cString: strerror(errno)))"))
    }

    let devNull = open("/dev/null", O_RDONLY)

    var fileActions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&fileActions)
    defer { posix_spawn_file_actions_destroy(&fileActions) }

    if devNull >= 0 {
      posix_spawn_file_actions_adddup2(&fileActions, devNull, STDIN_FILENO)
      posix_spawn_file_actions_addclose(&fileActions, devNull)
    }
    posix_spawn_file_actions_adddup2(&fileActions, outPipe[1], STDOUT_FILENO)
    posix_spawn_file_actions_adddup2(&fileActions, errPipe[1], STDERR_FILENO)
    posix_spawn_file_actions_addclose(&fileActions, outPipe[0])
    posix_spawn_file_actions_addclose(&fileActions, outPipe[1])
    posix_spawn_file_actions_addclose(&fileActions, errPipe[0])
    posix_spawn_file_actions_addclose(&fileActions, errPipe[1])

    if let dir = cwd {
      posix_spawn_file_actions_addchdir_np(&fileActions, dir)
    }

    var spawnAttr: posix_spawnattr_t?
    posix_spawnattr_init(&spawnAttr)
    defer { posix_spawnattr_destroy(&spawnAttr) }

    // Create a fresh process group (pgid = child pid) so timeout can cleanly kill child + all grandchildren
    let flags = Int16(POSIX_SPAWN_SETPGROUP)
    posix_spawnattr_setflags(&spawnAttr, flags)
    posix_spawnattr_setpgroup(&spawnAttr, 0)

    // Ensure BatonPass Guest CLI (`bp`) and common tool paths are available even under launchd
    var envMap = ProcessInfo.processInfo.environment
    let homeDir = NSHomeDirectory()
    let bpBinDir = (homeDir as NSString).appendingPathComponent("Library/Application Support/BatonPassGuest/bin")
    let localBinDir = (homeDir as NSString).appendingPathComponent(".local/bin")
    let defaultPath = "\(bpBinDir):\(localBinDir):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    if let curPath = envMap["PATH"], !curPath.isEmpty {
      var parts = curPath.split(separator: ":").map(String.init)
      for dir in ["/usr/local/bin", "/opt/homebrew/bin", localBinDir, bpBinDir] {
        if !parts.contains(dir) {
          parts.insert(dir, at: 0)
        }
      }
      envMap["PATH"] = parts.joined(separator: ":")
    } else {
      envMap["PATH"] = defaultPath
    }
    if envMap["LANG"] == nil {
      envMap["LANG"] = "en_US.UTF-8"
    }

    let argvStrings = ["/bin/zsh", "-lc", command]
    let envStrings = envMap.map { "\($0.key)=\($0.value)" }

    let cArgv: [UnsafeMutablePointer<CChar>?] = argvStrings.map { strdup($0) } + [nil]
    let cEnvp: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) } + [nil]
    defer {
      for ptr in cArgv { if let p = ptr { free(p) } }
      for ptr in cEnvp { if let p = ptr { free(p) } }
    }

    var childPid: pid_t = 0
    let spawnRc = posix_spawn(&childPid, "/bin/zsh", &fileActions, &spawnAttr, cArgv, cEnvp)

    // Close parent's write ends & devNull immediately
    if devNull >= 0 { close(devNull) }
    close(outPipe[1])
    close(errPipe[1])

    guard spawnRc == 0 else {
      close(outPipe[0])
      close(errPipe[0])
      return .failure(.internalError("posix_spawn(/bin/zsh) failed: \(String(cString: strerror(spawnRc)))"))
    }

    // Drain stdout and stderr concurrently into thread-safe capped buffers (data-race-free even if ioGroup times out)
    let ioGroup = DispatchGroup()
    let stdoutBuf = LockedCappedBuffer(maxBytes: maxOutputBytes)
    let stderrBuf = LockedCappedBuffer(maxBytes: maxOutputBytes)

    ioGroup.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      drainFd(fd: outPipe[0], into: stdoutBuf)
      close(outPipe[0])
      ioGroup.leave()
    }

    ioGroup.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      drainFd(fd: errPipe[0], into: stderrBuf)
      close(errPipe[0])
      ioGroup.leave()
    }

    // Wait for child termination with bounded timeout + full process-group kill
    let waitSem = DispatchSemaphore(value: 0)
    var waitStatus: Int32 = 0
    var waitFinished = false
    let waitLock = NSLock()

    DispatchQueue.global(qos: .userInitiated).async {
      var st: Int32 = 0
      while true {
        let r = waitpid(childPid, &st, 0)
        if r < 0 && errno == EINTR { continue }
        break
      }
      waitLock.lock()
      waitStatus = st
      waitFinished = true
      waitLock.unlock()
      waitSem.signal()
    }

    var timedOut = false
    if waitSem.wait(timeout: .now() + .milliseconds(timeoutMs)) == .timedOut {
      timedOut = true
      // Send SIGTERM to entire process group (-childPid)
      _ = kill(-childPid, SIGTERM)
      if waitSem.wait(timeout: .now() + .milliseconds(250)) == .timedOut {
        // Escalate to SIGKILL on entire process group
        _ = kill(-childPid, SIGKILL)
        _ = waitSem.wait(timeout: .now() + .seconds(2))
      }
    }

    // Wait for pipe drains (bounded so leaked grandchild fd can't hang forever)
    _ = ioGroup.wait(timeout: .now() + .seconds(2))

    waitLock.lock()
    let finished = waitFinished
    let rawStatus = waitStatus
    waitLock.unlock()

    var exitCode: Any = NSNull()
    if finished && !timedOut {
      if (rawStatus & 0x7F) == 0 {
        exitCode = Int((rawStatus >> 8) & 0xFF)
      } else {
        exitCode = Int(-(rawStatus & 0x7F))
      }
    }

    let (stdoutData, stdoutTruncated) = stdoutBuf.snapshot()
    let (stderrData, stderrTruncated) = stderrBuf.snapshot()
    let durationMs = max(0, Int(round(Date().timeIntervalSince(startTime) * 1000.0)))
    let stdoutStr = String(decoding: stdoutData, as: UTF8.self)
    let stderrStr = String(decoding: stderrData, as: UTF8.self)

    return .success([
      "exitCode": exitCode,
      "stdout": stdoutStr,
      "stderr": stderrStr,
      "stdoutTruncated": stdoutTruncated,
      "stderrTruncated": stderrTruncated,
      "timedOut": timedOut,
      "durationMs": durationMs,
    ])
  }

  private final class LockedCappedBuffer {
    private let lock = NSLock()
    private let maxBytes: Int
    private var data = Data()
    private var truncated = false

    init(maxBytes: Int) {
      self.maxBytes = maxBytes
    }

    func append(_ bytes: ArraySlice<UInt8>) {
      lock.lock()
      defer { lock.unlock() }
      if data.count < maxBytes {
        let room = maxBytes - data.count
        let take = min(room, bytes.count)
        data.append(contentsOf: bytes.prefix(take))
        if take < bytes.count {
          truncated = true
        }
      } else if !bytes.isEmpty {
        truncated = true
      }
    }

    func snapshot() -> (Data, Bool) {
      lock.lock()
      defer { lock.unlock() }
      return (data, truncated)
    }
  }

  private static func drainFd(fd: Int32, into buffer: LockedCappedBuffer) {
    var buf = [UInt8](repeating: 0, count: 4096)

    while true {
      let n = read(fd, &buf, buf.count)
      if n < 0 {
        if errno == EINTR { continue }
        break
      }
      if n == 0 { break }
      buffer.append(buf[0..<n])
    }
  }
}
