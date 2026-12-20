import AppKit
import ApplicationServices
import Darwin
import Foundation
import UniformTypeIdentifiers

/// Guest-side read-only Finder selection & chunked file reader for Wave 3.5 drag-out-through-glass.
///
/// Security invariants (strictly enforced on every call):
/// - `guest.get_selected_files`: ONLY activates when frontmost app is `com.apple.finder`;
///   hard-capped at 8 files, `lstat` rejects symlinks & non-regular files (directories counted in
///   `skippedDirectories`), `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `F_GETPATH` rejects system roots
///   even behind intermediate symlink directories, and caps size at 128 MiB.
/// - `guest.read_file_chunk`: re-opens via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, re-verifies `F_GETPATH`
///   forbidden system roots + `fstat` (`S_IFREG`, `<= 128 MiB`), caps chunk length at `<= 4 MiB`,
///   and reads via `pread(2)`.
enum FileExportBridge {
  static let maxSelectedFiles: Int = 8
  static let maxRawCandidatePaths: Int = 24
  static let maxFileSizeBytes: Int64 = 128 * 1024 * 1024 // 128 MiB
  static let maxChunkBytes: Int = 4 * 1024 * 1024 // 4 MiB
  static let defaultChunkBytes: Int = 2 * 1024 * 1024 // 2 MiB
  static let finderQueryTimeoutMs: Int = 250
  static let maxPathUtf8Bytes: Int = 4096
  static let maxOsascriptOutputBytes: Int = 64 * 1024

  /// Forbidden system roots (checked case-insensitively on BOTH literal standardized path and kernel `F_GETPATH`).
  static let forbiddenSystemRoots: [String] = [
    "/System",
    "/Library",
    "/private",
    "/usr",
    "/bin",
    "/sbin",
    "/dev",
    "/etc",
    "/var",
    "/cores",
  ]

  /// Compile-time static JXA script (ZERO user input interpolation -> zero injection surface).
  /// Returns a JSON array of percent-encoded `file://` URL strings for Finder's current selection
  /// (covering both Finder windows and Desktop icons).
  private static let finderSelectionJxaScript: String = """
    (function () {
      var f = Application('Finder');
      var sel = f.selection();
      var out = [];
      var n = Math.min(sel.length, 24);
      for (var i = 0; i < n; i++) {
        try {
          var u = sel[i].url();
          if (typeof u === 'string' && u.indexOf('file://') === 0) {
            out.push(u);
          }
        } catch (e) {}
      }
      return JSON.stringify(out);
    })();
    """

  // MARK: - RPC Handlers

  static func handleGetSelectedFiles(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let finderPid = frontmostFinderPid() else {
      return .success([
        "files": [] as [[String: Any]],
        "skippedDirectories": 0,
        "skippedOversize": 0,
        "skippedSymlinks": 0,
        "skippedForbidden": 0,
        "frontmostFinder": false,
      ])
    }

    // 1. Fast Accessibility path (~2-5ms; works even mid-Finder-drag & without Automation TCC)
    var candidatePaths = queryFinderSelectionViaAx(finderPid: finderPid)

    // 2. Fallback to bounded `/usr/bin/osascript` (JXA, 250ms hard pgid timeout) if AX yields none
    if candidatePaths.isEmpty {
      candidatePaths = queryFinderSelectionViaOsascript(timeoutMs: finderQueryTimeoutMs)
    }

    var files: [[String: Any]] = []
    var seenCanonical = Set<String>()
    var skippedDirectories = 0
    var skippedOversize = 0
    var skippedSymlinks = 0
    var skippedForbidden = 0

    for rawPath in candidatePaths {
      if files.count >= maxSelectedFiles {
        break
      }
      switch inspectCandidateFile(rawPath) {
      case .accepted(let entry):
        let key = entry.guestPath.lowercased()
        if !seenCanonical.contains(key) {
          seenCanonical.insert(key)
          files.append([
            "guestPath": entry.guestPath,
            "fileName": entry.fileName,
            "sizeBytes": Int(entry.sizeBytes),
            "utiHint": entry.utiHint,
          ])
        }
      case .directory:
        skippedDirectories += 1
      case .oversize:
        skippedOversize += 1
      case .symlink:
        skippedSymlinks += 1
      case .forbidden:
        skippedForbidden += 1
      case .ignored:
        break
      }
    }

    return .success([
      "files": files,
      "skippedDirectories": skippedDirectories,
      "skippedOversize": skippedOversize,
      "skippedSymlinks": skippedSymlinks,
      "skippedForbidden": skippedForbidden,
      "frontmostFinder": true,
    ])
  }

  static func handleReadFileChunk(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let rawPath = params["path"] as? String else {
      return .failure(.invalidArguments("guest.read_file_chunk requires string params.path"))
    }
    guard let cleanPath = normalizeInputAbsolutePath(rawPath) else {
      return .failure(.invalidArguments("guest.read_file_chunk params.path must be a valid absolute path without NUL bytes"))
    }
    if isForbiddenSystemPath(cleanPath) {
      return .failure(.permissionDenied("FORBIDDEN_SYSTEM_PATH: Refusing export from system directory"))
    }

    var offset: Int64 = 0
    if let rawOffset = params["offset"], !(rawOffset is NSNull) {
      guard let parsed = parseStrictIntRange(rawOffset, minValue: 0, maxValue: Int(maxFileSizeBytes)) else {
        return .failure(.invalidArguments("guest.read_file_chunk params.offset must be an integer in 0..\(maxFileSizeBytes)"))
      }
      offset = Int64(parsed)
    }

    var length: Int = defaultChunkBytes
    if let rawLength = params["length"], !(rawLength is NSNull) {
      guard let parsed = parseStrictIntRange(rawLength, minValue: 1, maxValue: maxChunkBytes) else {
        return .failure(.invalidArguments("guest.read_file_chunk params.length must be an integer in 1..\(maxChunkBytes)"))
      }
      length = parsed
    }

    // Open with O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC:
    // - O_NOFOLLOW atomically rejects leaf symlinks (ELOOP)
    // - O_NONBLOCK prevents hanging forever if target is a FIFO / named pipe
    // - O_CLOEXEC prevents leaking open file descriptors into child osascript processes
    let fd = open(cleanPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else {
      let err = errno
      if err == ELOOP {
        return .failure(.permissionDenied("SYMLINK_FORBIDDEN: Refusing symlink export target"))
      }
      return .failure(.invalidTarget("Cannot open file for export: \(String(cString: strerror(err)))"))
    }
    defer { close(fd) }

    // Kernel-resolved canonical path via F_GETPATH defeats intermediate symlink-directory escapes
    guard let canonicalPath = resolvedPathForFd(fd) else {
      return .failure(.permissionDenied("PATH_RESOLUTION_FAILED: Cannot verify canonical path of open file descriptor"))
    }
    if isForbiddenSystemPath(canonicalPath) {
      return .failure(.permissionDenied("FORBIDDEN_SYSTEM_PATH: Refusing export from system directory"))
    }

    var st = stat()
    guard fstat(fd, &st) == 0 else {
      let err = errno
      return .failure(.internalError("fstat failed: \(String(cString: strerror(err)))"))
    }
    let fileType = st.st_mode & S_IFMT
    if fileType != S_IFREG {
      return .failure(.permissionDenied("NON_REGULAR_FILE: Only regular files may be exported"))
    }
    let totalSize = Int64(st.st_size)
    guard totalSize >= 0 && totalSize <= maxFileSizeBytes else {
      return .failure(.invalidTarget("FILE_TOO_LARGE: File exceeds 128 MiB export limit"))
    }

    if offset >= totalSize {
      return .success([
        "dataBase64": "",
        "bytesRead": 0,
        "totalSize": Int(totalSize),
        "eof": true,
      ])
    }

    let remaining = Int(min(Int64(length), totalSize - offset))
    var buffer = Data(count: remaining)
    var totalRead = 0
    var hitEof = false

    let readError: Int32? = buffer.withUnsafeMutableBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return EIO }
      while totalRead < remaining {
        let n = pread(fd, base.advanced(by: totalRead), remaining - totalRead, off_t(offset + Int64(totalRead)))
        if n < 0 {
          if errno == EINTR { continue }
          return errno
        }
        if n == 0 {
          hitEof = true
          break
        }
        totalRead += n
      }
      return nil
    }

    if let err = readError {
      return .failure(.internalError("pread failed: \(String(cString: strerror(err)))"))
    }

    let slice = totalRead < buffer.count ? buffer.prefix(totalRead) : buffer
    let eof = hitEof || (offset + Int64(totalRead) >= totalSize)
    return .success([
      "dataBase64": slice.base64EncodedString(),
      "bytesRead": totalRead,
      "totalSize": Int(totalSize),
      "eof": eof,
    ])
  }

  // MARK: - Candidate Validation Helpers

  private struct ValidatedExportFile {
    let guestPath: String
    let fileName: String
    let sizeBytes: Int64
    let utiHint: String
  }

  private enum CandidateInspection {
    case accepted(ValidatedExportFile)
    case directory
    case oversize
    case symlink
    case forbidden
    case ignored
  }

  private static func inspectCandidateFile(_ rawPath: String) -> CandidateInspection {
    guard let cleanPath = normalizeInputAbsolutePath(rawPath) else {
      return .ignored
    }
    if isForbiddenSystemPath(cleanPath) {
      return .forbidden
    }

    var lst = stat()
    guard lstat(cleanPath, &lst) == 0 else {
      return .ignored
    }
    let lstType = lst.st_mode & S_IFMT
    if lstType == S_IFLNK {
      return .symlink
    }
    if lstType == S_IFDIR {
      return .directory
    }
    if lstType != S_IFREG {
      return .ignored
    }
    if lst.st_size < 0 || Int64(lst.st_size) > maxFileSizeBytes {
      return .oversize
    }

    // Open with O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC and re-verify via F_GETPATH + fstat (eliminates TOCTOU & parent symlink escapes)
    let fd = open(cleanPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else {
      if errno == ELOOP { return .symlink }
      return .ignored
    }
    defer { close(fd) }

    guard let canonicalPath = resolvedPathForFd(fd) else {
      return .forbidden
    }
    if isForbiddenSystemPath(canonicalPath) {
      return .forbidden
    }

    var fst = stat()
    guard fstat(fd, &fst) == 0 else {
      return .ignored
    }
    let fstType = fst.st_mode & S_IFMT
    if fstType == S_IFDIR { return .directory }
    if fstType != S_IFREG { return .ignored }
    let sizeBytes = Int64(fst.st_size)
    guard sizeBytes >= 0 && sizeBytes <= maxFileSizeBytes else {
      return .oversize
    }

    let url = URL(fileURLWithPath: canonicalPath)
    let safeName = sanitizeSingleSegmentFileName(url.lastPathComponent)
    let ext = url.pathExtension
    let utiHint: String
    if !ext.isEmpty, let ut = UTType(filenameExtension: ext) {
      utiHint = ut.identifier
    } else {
      utiHint = UTType.data.identifier
    }

    return .accepted(ValidatedExportFile(
      guestPath: canonicalPath,
      fileName: safeName,
      sizeBytes: sizeBytes,
      utiHint: utiHint
    ))
  }

  static func normalizeInputAbsolutePath(_ raw: String) -> String? {
    guard !raw.isEmpty,
          raw.hasPrefix("/"),
          !raw.contains("\0"),
          raw.utf8.count <= maxPathUtf8Bytes
    else {
      return nil
    }
    var trimmed = raw
    while trimmed.count > 1 && trimmed.hasSuffix("/") {
      trimmed.removeLast()
    }
    // Reject explicit parent traversal components in literal path
    let parts = trimmed.split(separator: "/")
    if parts.contains("..") {
      return nil
    }
    return trimmed
  }

  static func isForbiddenSystemPath(_ rawPath: String) -> Bool {
    let standardized = URL(fileURLWithPath: rawPath).standardizedFileURL.path
    let lower = standardized.lowercased()
    if lower == "/" {
      return true
    }
    for root in forbiddenSystemRoots {
      let lowerRoot = root.lowercased()
      if lower == lowerRoot || lower.hasPrefix(lowerRoot + "/") {
        return true
      }
    }
    return false
  }

  private static func resolvedPathForFd(_ fd: Int32) -> String? {
    var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) + 1)
    let rc = fcntl(fd, F_GETPATH, &buf)
    guard rc == 0 else { return nil }
    let path = String(cString: buf)
    guard !path.isEmpty, path.hasPrefix("/"), !path.contains("\0") else {
      return nil
    }
    return path
  }

  static func sanitizeSingleSegmentFileName(_ raw: String) -> String {
    var cleaned = ""
    cleaned.reserveCapacity(min(200, raw.count))
    for scalar in raw.unicodeScalars {
      let v = scalar.value
      // Strip NUL, ASCII control characters, DEL, and Unicode BiDi override/embedding spoofing marks
      if v == 0 || v < 0x20 || v == 0x7F
        || (v >= 0x202A && v <= 0x202E)
        || (v >= 0x2066 && v <= 0x2069)
        || v == 0x200E || v == 0x200F
      {
        continue
      }
      cleaned.unicodeScalars.append(scalar)
    }

    let segments = cleaned
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .map(String.init)
      .filter { !$0.isEmpty }
    var base = segments.last ?? ""
    base = base.replacingOccurrences(of: ":", with: "_")
    while true {
      let prev = base
      base = base.trimmingCharacters(in: .whitespacesAndNewlines)
      while base.hasPrefix(".") {
        base.removeFirst()
      }
      base = base.trimmingCharacters(in: .whitespacesAndNewlines)
      if base == prev { break }
    }

    if base.isEmpty || base == "." || base == ".." {
      return "exported-file"
    }

    if base.utf8.count > 160 {
      let ns = base as NSString
      let ext = ns.pathExtension
      if !ext.isEmpty && ext.utf8.count <= 16 {
        let suffix = "." + ext
        let stemBudget = max(16, 160 - suffix.utf8.count)
        let stem = truncateUtf8(ns.deletingPathExtension, maxBytes: stemBudget)
        base = (stem.isEmpty ? "file" : stem) + suffix
      } else {
        base = truncateUtf8(base, maxBytes: 160)
      }
    }

    return base.isEmpty ? "exported-file" : base
  }

  private static func parseStrictIntRange(_ value: Any?, minValue: Int, maxValue: Int) -> Int? {
    guard let num = value as? NSNumber else { return nil }
    guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d), d >= Double(minValue), d <= Double(maxValue) else {
      return nil
    }
    return Int(d)
  }

  private static func truncateUtf8(_ s: String, maxBytes: Int) -> String {
    var out = ""
    var bytes = 0
    for scalar in s.unicodeScalars {
      let len = scalar.utf8.count
      if bytes + len > maxBytes { break }
      out.unicodeScalars.append(scalar)
      bytes += len
    }
    return out
  }

  // MARK: - Frontmost Finder Detection & Selection Query

  private static func frontmostFinderPid() -> pid_t? {
    var result: pid_t?
    let readBlock = {
      if let app = NSWorkspace.shared.frontmostApplication,
         app.bundleIdentifier == "com.apple.finder"
      {
        result = app.processIdentifier
      }
    }
    if Thread.isMainThread {
      readBlock()
    } else {
      DispatchQueue.main.sync(execute: readBlock)
    }
    return result
  }

  private static let axMessagingTimeoutSec: Float = 0.06

  /// Strictly verifies `CFGetTypeID(ref) == AXUIElementGetTypeID()` (zero unchecked `as!`)
  /// and installs a 60ms messaging timeout on the element (macOS does NOT inherit AX timeouts onto child elements).
  private static func checkedAxElement(_ ref: CFTypeRef) -> AXUIElement? {
    guard CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
    let elem = unsafeBitCast(ref, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(elem, axMessagingTimeoutSec)
    return elem
  }

  /// Fast Accessibility selection query (~2-5ms). Works even while Finder is inside a modal drag loop
  /// and does not require macOS Automation TCC approval.
  private static func queryFinderSelectionViaAx(finderPid: pid_t) -> [String] {
    guard AXIsProcessTrusted() else { return [] }
    let appElem = AXUIElementCreateApplication(finderPid)
    AXUIElementSetMessagingTimeout(appElem, axMessagingTimeoutSec)

    var focusedRef: CFTypeRef?
    let focusedErr = AXUIElementCopyAttributeValue(appElem, kAXFocusedUIElementAttribute as CFString, &focusedRef)
    guard focusedErr == .success,
          let focusedRaw = focusedRef,
          let focusedElem = checkedAxElement(focusedRaw)
    else {
      return []
    }

    var selectedElems: [AXUIElement] = []
    if let selChildren = copyAxElementArray(focusedElem, attribute: kAXSelectedChildrenAttribute as CFString),
       !selChildren.isEmpty
    {
      selectedElems = selChildren
    } else if let selRows = copyAxElementArray(focusedElem, attribute: kAXSelectedRowsAttribute as CFString),
              !selRows.isEmpty
    {
      selectedElems = selRows
    }

    guard !selectedElems.isEmpty else { return [] }

    var paths: [String] = []
    var seen = Set<String>()
    for elem in selectedElems.prefix(maxRawCandidatePaths) {
      if let filePath = extractAxFilePath(elem) {
        if !seen.contains(filePath) {
          seen.insert(filePath)
          paths.append(filePath)
        }
      }
    }
    return paths
  }

  private static func copyAxElementArray(_ elem: AXUIElement, attribute: CFString) -> [AXUIElement]? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, attribute, &ref) == .success,
          let rawRef = ref,
          CFGetTypeID(rawRef) == CFArrayGetTypeID(),
          let nsArr = rawRef as? [AnyObject]
    else {
      return nil
    }
    var out: [AXUIElement] = []
    out.reserveCapacity(min(maxRawCandidatePaths, nsArr.count))
    for item in nsArr.prefix(maxRawCandidatePaths) {
      if let axItem = checkedAxElement(item as CFTypeRef) {
        out.append(axItem)
      }
    }
    return out
  }

  private static func extractAxFilePath(_ elem: AXUIElement) -> String? {
    if let p = directAxUrlPath(elem) {
      return p
    }
    // In Finder List View, AXURL may reside on the first child cell of an AXRow
    if let children = copyAxElementArray(elem, attribute: kAXChildrenAttribute as CFString) {
      for child in children.prefix(4) {
        if let p = directAxUrlPath(child) {
          return p
        }
      }
    }
    return nil
  }

  private static func directAxUrlPath(_ elem: AXUIElement) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, kAXURLAttribute as CFString, &ref) == .success,
          let val = ref
    else {
      return nil
    }
    if let url = val as? URL, url.isFileURL {
      return url.path
    }
    if let str = val as? String, let url = URL(string: str), url.isFileURL {
      return url.path
    }
    return nil
  }

  /// Bounded `/usr/bin/osascript -l JavaScript` fallback with strict 250ms process-group hard timeout
  /// (`posix_spawn` + `POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT`, zero shell invocation, zero FD leak).
  private static func queryFinderSelectionViaOsascript(timeoutMs: Int) -> [String] {
    var outPipe: [Int32] = [-1, -1]
    guard pipe(&outPipe) == 0 else { return [] }

    let devNull = open("/dev/null", O_RDWR | O_CLOEXEC)

    var fileActions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&fileActions)
    defer { posix_spawn_file_actions_destroy(&fileActions) }

    if devNull >= 0 {
      posix_spawn_file_actions_adddup2(&fileActions, devNull, STDIN_FILENO)
      posix_spawn_file_actions_adddup2(&fileActions, devNull, STDERR_FILENO)
      if devNull > STDERR_FILENO {
        posix_spawn_file_actions_addclose(&fileActions, devNull)
      }
    }
    posix_spawn_file_actions_adddup2(&fileActions, outPipe[1], STDOUT_FILENO)
    if outPipe[0] > STDERR_FILENO {
      posix_spawn_file_actions_addclose(&fileActions, outPipe[0])
    }
    if outPipe[1] > STDERR_FILENO {
      posix_spawn_file_actions_addclose(&fileActions, outPipe[1])
    }

    var spawnAttr: posix_spawnattr_t?
    posix_spawnattr_init(&spawnAttr)
    defer { posix_spawnattr_destroy(&spawnAttr) }

    // POSIX_SPAWN_CLOEXEC_DEFAULT guarantees the child NEVER inherits AF_VSOCK or concurrent export FDs
    posix_spawnattr_setflags(&spawnAttr, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT))
    posix_spawnattr_setpgroup(&spawnAttr, 0)

    let argvStrings = ["/usr/bin/osascript", "-l", "JavaScript", "-e", finderSelectionJxaScript]
    let cArgv: [UnsafeMutablePointer<CChar>?] = argvStrings.map { strdup($0) } + [nil]
    defer {
      for ptr in cArgv { if let p = ptr { free(p) } }
    }

    var childPid: pid_t = 0
    let spawnRc = posix_spawn(&childPid, "/usr/bin/osascript", &fileActions, &spawnAttr, cArgv, environ)

    if devNull >= 0 { close(devNull) }
    close(outPipe[1])

    guard spawnRc == 0 else {
      close(outPipe[0])
      return []
    }

    let ioGroup = DispatchGroup()
    let capBuf = CappedBytesBuffer(maxBytes: maxOsascriptOutputBytes)
    ioGroup.enter()
    DispatchQueue.global(qos: .userInitiated).async {
      var tmp = [UInt8](repeating: 0, count: 4096)
      while true {
        let n = read(outPipe[0], &tmp, tmp.count)
        if n < 0 {
          if errno == EINTR { continue }
          break
        }
        if n == 0 { break }
        capBuf.append(tmp[0..<n])
      }
      close(outPipe[0])
      ioGroup.leave()
    }

    let waitSem = DispatchSemaphore(value: 0)
    var exitStatus: Int32 = -1
    var exited = false
    let waitLock = NSLock()

    DispatchQueue.global(qos: .userInitiated).async {
      var st: Int32 = 0
      while true {
        let r = waitpid(childPid, &st, 0)
        if r < 0 && errno == EINTR { continue }
        break
      }
      waitLock.lock()
      exitStatus = st
      exited = true
      waitLock.unlock()
      waitSem.signal()
    }

    var timedOut = false
    if waitSem.wait(timeout: .now() + .milliseconds(max(50, timeoutMs))) == .timedOut {
      timedOut = true
      _ = kill(-childPid, SIGTERM)
      if waitSem.wait(timeout: .now() + .milliseconds(30)) == .timedOut {
        _ = kill(-childPid, SIGKILL)
        _ = waitSem.wait(timeout: .now() + .milliseconds(80))
      }
    }

    _ = ioGroup.wait(timeout: .now() + .milliseconds(60))

    waitLock.lock()
    let didExit = exited
    let rawStatus = exitStatus
    waitLock.unlock()

    guard !timedOut, didExit, (rawStatus & 0x7F) == 0, ((rawStatus >> 8) & 0xFF) == 0 else {
      return []
    }

    let rawData = capBuf.snapshot()
    guard let urlStrings = try? JSONSerialization.jsonObject(with: rawData) as? [String] else {
      return []
    }

    var paths: [String] = []
    var seen = Set<String>()
    for rawUrl in urlStrings.prefix(maxRawCandidatePaths) {
      guard let url = URL(string: rawUrl), url.isFileURL else { continue }
      let p = url.path
      if !p.isEmpty && !seen.contains(p) {
        seen.insert(p)
        paths.append(p)
      }
    }
    return paths
  }

  private final class CappedBytesBuffer {
    private let lock = NSLock()
    private let maxBytes: Int
    private var data = Data()

    init(maxBytes: Int) {
      self.maxBytes = maxBytes
    }

    func append(_ slice: ArraySlice<UInt8>) {
      lock.lock()
      defer { lock.unlock() }
      let room = maxBytes - data.count
      guard room > 0 else { return }
      data.append(contentsOf: slice.prefix(room))
    }

    func snapshot() -> Data {
      lock.lock()
      defer { lock.unlock() }
      return data
    }
  }
}
