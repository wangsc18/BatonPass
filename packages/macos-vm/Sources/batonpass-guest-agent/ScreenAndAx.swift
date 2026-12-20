import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum ScreenAndAx {
  private static let maxAxDepth = 6
  private static let maxAxNodes = 200
  private static let maxWindows = 80
  private static let maxTextLength = 240
  private static let maxSnapshotItems = 40
  private static let maxSnapshotValueLength = 120
  private static let maxSnapshotWalkDepth = 8
  private static let maxSnapshotVisitedNodes = 400
  private static let maxProbeParentClimb = 3
  private static let maxRegionVisitedNodes = 250
  private static let maxRegionControls = 24
  private static let maxRegionWalkDepth = 8

  private static let regionControlRoles: Set<String> = [
    "AXButton", "AXMenuItem", "AXMenuBarItem", "AXLink",
    "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXSwitch",
    "AXTab", "AXMenuButton", "AXToolbarButton", "AXTextField",
    "AXTextArea", "AXSearchField", "AXComboBox", "AXSlider",
    "AXStaticText", "AXCell", "AXRow", "AXImage", "AXDisclosureTriangle",
  ]

  private static let probeInteractiveRoles: Set<String> = [
    "AXButton", "AXMenuItem", "AXMenuBarItem", "AXLink",
    "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTab",
    "AXMenuButton", "AXToolbarButton", "AXSecureTextField",
    "AXTextField", "AXTextArea", "AXComboBox", "AXCell",
  ]

  private static let textSnapshotRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXStaticText", "AXComboBox",
  ]

  private static let sensitiveKeywords: [String] = [
    "password", "passwd", "passcode", "secret", "token", "api key", "apikey",
    "private key", "privatekey", "keychain", "otp", "one-time", "verification code",
    "pin code", "credit card", "cvv", "ssn",
    "密码", "口令", "私钥", "密钥", "验证码", "支付密码", "安全码",
  ]

  static func mainDisplayMetrics() -> (width: Int, height: Int, scale: Double) {
    let mainId = CGMainDisplayID()
    let bounds = CGDisplayBounds(mainId)
    let logicalW = max(1, Int(round(bounds.width)))
    let logicalH = max(1, Int(round(bounds.height)))

    var scale: Double = 2.0
    if let mode = CGDisplayCopyDisplayMode(mainId), bounds.width > 0 {
      let computed = Double(mode.pixelWidth) / Double(bounds.width)
      if computed.isFinite && computed >= 1.0 && computed <= 4.0 {
        scale = computed
      }
    }
    return (logicalW, logicalH, scale)
  }

  static func permissionsPayload() -> [String: Any] {
    let acc = AXIsProcessTrusted()
    let scr = CGPreflightScreenCaptureAccess()
    let disp = mainDisplayMetrics()
    var out: [String: Any] = [
      "accessibility": acc,
      "screenRecording": scr,
      "permissions": [
        "accessibility": acc,
        "screenRecording": scr,
      ],
      "displaySize": [
        "width": disp.width,
        "height": disp.height,
        "scale": disp.scale,
      ],
    ]
    if let front = frontmostAppName() {
      out["activeApp"] = front
    }
    return out
  }

  static func frontmostAppName() -> String? {
    var name: String?
    if Thread.isMainThread {
      name = NSWorkspace.shared.frontmostApplication?.localizedName
    } else {
      DispatchQueue.main.sync {
        name = NSWorkspace.shared.frontmostApplication?.localizedName
      }
    }
    return name
  }

  static func handleObserve(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    let rawWant = (params["want"] as? [String]) ?? ["screenshot", "windows", "apps"]
    let wantSet = Set(rawWant)
    let requestedMaxW = GuestJson.parseNonNegativeInt(params["maxWidth"], maxValue: 1920) ?? 1280
    let maxWidth = max(320, min(1920, requestedMaxW))

    let disp = mainDisplayMetrics()
    var result: [String: Any] = [
      "displaySize": [
        "width": disp.width,
        "height": disp.height,
        "scale": disp.scale,
      ],
    ]
    if let front = frontmostAppName() {
      result["activeApp"] = front
    }

    if wantSet.contains("screenshot") {
      switch captureScreenshot(maxWidth: maxWidth) {
      case .success(let shot):
        result["screenshot"] = shot
      case .failure(let err):
        return .failure(err)
      }
    }

    if wantSet.contains("windows") {
      result["windows"] = listVisibleWindows()
    }

    if wantSet.contains("apps") {
      result["apps"] = listRunningApps()
    }

    var privacyRedacted = false

    if wantSet.contains("ax") {
      let axTree = collectFrontmostAxTree()
      result["ax"] = axTree
      if let rc = axTree["redactedCount"] as? Int, rc > 0 {
        privacyRedacted = true
      }
    }

    if wantSet.contains("ax") || wantSet.contains("focused") {
      let semantic = collectFocusedAndTextSnapshot()
      if let focused = semantic.focusedElement {
        result["focusedElement"] = focused
      } else {
        result["focusedElement"] = NSNull()
      }
      result["textSnapshot"] = semantic.textSnapshot
      if semantic.privacyRedacted {
        privacyRedacted = true
      }
      result["privacyRedacted"] = privacyRedacted
    }

    return .success(result)
  }

  // MARK: - Read-only Native macOS Click Hit-Test (`guest.probe_point`)

  static func handleProbePoint(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let x = GuestJson.parseFiniteDouble(params["x"]),
          let y = GuestJson.parseFiniteDouble(params["y"]),
          abs(x) <= 32_768, abs(y) <= 32_768
    else {
      return .failure(.invalidArguments("guest.probe_point requires finite numeric x and y"))
    }

    guard AXIsProcessTrusted() else {
      return .success([
        "found": false,
        "role": "AXUnknown",
        "permissionMissing": true,
      ])
    }

    let systemWide = AXUIElementCreateSystemWide()
    var hitRef: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &hitRef)
    guard err == .success, let hitEl = hitRef else {
      return .success([
        "found": false,
        "role": "AXUnknown",
      ])
    }

    let hitMeta = readElementMeta(hitEl)
    var isPasswordField = hitMeta.isSensitive
    var chosenEl = hitEl
    var chosenMeta = hitMeta

    // Climb up to 3 parent levels to resolve clickable controls wrapping inner labels/icons
    // and to detect enclosing password/sensitive containers.
    var cursor = hitEl
    for _ in 0..<maxProbeParentClimb {
      guard let parent = axElementAttribute(cursor, kAXParentAttribute as CFString) else {
        break
      }
      let pMeta = readElementMeta(parent)
      if pMeta.isSensitive {
        isPasswordField = true
        if pMeta.role == "AXSecureTextField" || pMeta.subrole == "AXSecureTextField" {
          chosenEl = parent
          chosenMeta = pMeta
        }
      } else if !isPasswordField
        && !probeInteractiveRoles.contains(chosenMeta.role)
        && probeInteractiveRoles.contains(pMeta.role)
      {
        chosenEl = parent
        chosenMeta = pMeta
      }
      cursor = parent
    }

    if chosenMeta.isSensitive {
      isPasswordField = true
    }

    // Resolve owner app & window context BEFORE any AXStaticText fallback read so revealed rows
    // inside password managers / Keychain Access can NEVER leak plaintext via kAXValueAttribute.
    var pid: pid_t = 0
    _ = AXUIElementGetPid(chosenEl, &pid)
    let ownerInfo = resolveOwnerAppInfo(pid: pid)
    let windowTitle = resolveWindowTitle(for: chosenEl)
    let inSensitiveApp = isSensitiveAppContext(
      appName: ownerInfo.appName,
      bundleId: ownerInfo.bundleId,
      windowTitle: windowTitle
    )
    let isDialogChromeControl = ["AXButton", "AXCheckBox", "AXSwitch", "AXRadioButton"].contains(chosenMeta.role)
    let redactSensitiveContent = inSensitiveApp && !isDialogChromeControl
    if redactSensitiveContent {
      isPasswordField = true
    }

    var hitStaticText: String?
    var childStaticText: String?
    if !isPasswordField && !inSensitiveApp {
      if !hitMeta.isSensitive && hitMeta.role == "AXStaticText" {
        hitStaticText = extractStaticTextContent(hitEl, meta: hitMeta)
      }
      let hasDirectLabel = !(chosenMeta.title ?? "").isEmpty
        || !(chosenMeta.description ?? "").isEmpty
        || !(chosenMeta.linkedLabel ?? "").isEmpty
      if !hasDirectLabel {
        childStaticText = collectChildStaticText(chosenEl, maxDepth: 2, maxNodes: 12)
      }
    }

    let synthesizedLabel: String?
    if redactSensitiveContent {
      synthesizedLabel = nil
    } else if isPasswordField || inSensitiveApp {
      synthesizedLabel = firstNonEmpty([
        chosenMeta.title,
        chosenMeta.description,
        chosenMeta.linkedLabel,
        chosenMeta.placeholder,
        chosenMeta.help,
      ])
    } else {
      synthesizedLabel = firstNonEmpty([
        chosenMeta.title,
        chosenMeta.description,
        chosenMeta.linkedLabel,
        childStaticText,
        hitStaticText,
        chosenMeta.placeholder,
        chosenMeta.help,
      ])
    }

    var probe: [String: Any] = [
      "found": true,
      "role": chosenMeta.role,
      "isPasswordField": isPasswordField,
    ]
    if let sr = chosenMeta.subrole, !sr.isEmpty {
      probe["subrole"] = sr
    }
    if !redactSensitiveContent {
      if let lbl = synthesizedLabel, !lbl.isEmpty {
        probe["label"] = truncateText(normalizeInlineText(lbl), limit: 160)
      }
      if let t = chosenMeta.title, !t.isEmpty {
        probe["title"] = truncateText(normalizeInlineText(t), limit: 160)
      }
      if let d = chosenMeta.description, !d.isEmpty {
        probe["description"] = truncateText(normalizeInlineText(d), limit: 160)
      }
      if let h = chosenMeta.help, !h.isEmpty {
        probe["help"] = truncateText(normalizeInlineText(h), limit: 160)
      }
    }
    if let bounds = axBoundsAttribute(chosenEl) {
      probe["bounds"] = bounds
    }
    if let enabled = axBoolAttribute(chosenEl, kAXEnabledAttribute as CFString) {
      probe["enabled"] = enabled
    }
    if let appName = ownerInfo.appName, !appName.isEmpty {
      probe["appName"] = truncateText(appName, limit: 120)
    }
    if let bundleId = ownerInfo.bundleId, !bundleId.isEmpty {
      probe["bundleId"] = truncateText(bundleId, limit: 160)
    }
    if let winTitle = windowTitle, !winTitle.isEmpty {
      probe["windowTitle"] = truncateText(normalizeInlineText(winTitle), limit: 160)
    }

    return .success(probe)
  }

  // MARK: - Read-only Region Control Sampling (`guest.probe_region`)

  static func handleProbeRegion(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let x = GuestJson.parseFiniteDouble(params["x"]),
          let y = GuestJson.parseFiniteDouble(params["y"]),
          let width = GuestJson.parseFiniteDouble(params["width"]),
          let height = GuestJson.parseFiniteDouble(params["height"]),
          abs(x) <= 32_768, abs(y) <= 32_768,
          width > 0, height > 0,
          width <= 32_768, height <= 32_768
    else {
      return .failure(.invalidArguments("guest.probe_region requires finite numeric x, y and positive width, height"))
    }

    guard AXIsProcessTrusted() else {
      return .success([
        "controls": [],
        "privacyRedacted": false,
        "permissionMissing": true,
      ])
    }

    let targetRect = CGRect(x: x, y: y, width: width, height: height)

    var frontApp: NSRunningApplication?
    if Thread.isMainThread {
      frontApp = NSWorkspace.shared.frontmostApplication
    } else {
      DispatchQueue.main.sync {
        frontApp = NSWorkspace.shared.frontmostApplication
      }
    }

    var controls: [[String: Any]] = []
    var seenKeys: Set<String> = []
    var privacyRedacted = false

    if let app = frontApp {
      let appName = app.localizedName ?? app.executableURL?.lastPathComponent
      let bundleId = app.bundleIdentifier
      let appEl = AXUIElementCreateApplication(app.processIdentifier)
      let rootWindow = axElementAttribute(appEl, kAXFocusedWindowAttribute as CFString)
        ?? axArrayAttribute(appEl, kAXWindowsAttribute as CFString)?.first
      let rootWinTitle = rootWindow.flatMap { axStringAttribute($0, kAXTitleAttribute as CFString) }

      // HARD SECURITY REDLINE: NEVER traverse or read any AX text inside password managers / security dialogs!
      if isSensitiveAppContext(appName: appName, bundleId: bundleId, windowTitle: rootWinTitle) {
        return .success([
          "controls": [],
          "privacyRedacted": true,
        ])
      }

      if let root = rootWindow {
        var visited = 0

        func walkRegion(_ el: AXUIElement, depth: Int) {
          if visited >= maxRegionVisitedNodes || controls.count >= maxRegionControls {
            return
          }
          visited += 1

          if axBoolAttribute(el, kAXHiddenAttribute as CFString) == true {
            return
          }

          let meta = readElementMeta(el)
          // HARD SECURITY REDLINE: NEVER read kAXValueAttribute or descend into password/sensitive controls!
          if meta.isSensitive {
            privacyRedacted = true
            return
          }

          if regionControlRoles.contains(meta.role),
             let bounds = axBoundsAttribute(el),
             let bx = bounds["x"] as? Int,
             let by = bounds["y"] as? Int,
             let bw = bounds["width"] as? Int,
             let bh = bounds["height"] as? Int,
             bw > 0, bh > 0
          {
            let nodeRect = CGRect(x: bx, y: by, width: bw, height: bh)
            if nodeRect.intersects(targetRect) {
              var staticTextFallback: String?
              if meta.role == "AXStaticText"
                && (meta.title ?? "").isEmpty
                && (meta.description ?? "").isEmpty
              {
                staticTextFallback = extractStaticTextContent(el, meta: meta)
              }

              let rawLabel = firstNonEmpty([
                meta.description,
                meta.linkedLabel,
                meta.placeholder,
                meta.title,
                staticTextFallback,
              ])
              let rawTitle = firstNonEmpty([meta.title, staticTextFallback])
              let cleanLabel = rawLabel.map { truncateText(normalizeInlineText($0), limit: 120) }
              let cleanTitle = rawTitle.map { truncateText(normalizeInlineText($0), limit: 120) }

              let isMeaningful = (cleanLabel != nil && !cleanLabel!.isEmpty)
                || (cleanTitle != nil && !cleanTitle!.isEmpty)
                || probeInteractiveRoles.contains(meta.role)

              if isMeaningful {
                let dedupeKey = "\(meta.role)|\(cleanLabel ?? "")|\(cleanTitle ?? "")|\(bx),\(by),\(bw),\(bh)"
                if !seenKeys.contains(dedupeKey) {
                  seenKeys.insert(dedupeKey)
                  var item: [String: Any] = [
                    "role": meta.role,
                    "bounds": bounds,
                  ]
                  if let l = cleanLabel, !l.isEmpty { item["label"] = l }
                  if let t = cleanTitle, !t.isEmpty { item["title"] = t }
                  if let en = axBoolAttribute(el, kAXEnabledAttribute as CFString) {
                    item["enabled"] = en
                  }
                  controls.append(item)
                }
              }
            }
          }

          guard depth < maxRegionWalkDepth,
                visited < maxRegionVisitedNodes,
                controls.count < maxRegionControls
          else {
            return
          }
          if let kids = axArrayAttribute(el, kAXChildrenAttribute as CFString) {
            for child in kids {
              if visited >= maxRegionVisitedNodes || controls.count >= maxRegionControls {
                break
              }
              walkRegion(child, depth: depth + 1)
            }
          }
        }

        walkRegion(root, depth: 0)
      }
    }

    // Fallback: if frontmost window traversal yielded no intersecting controls, probe rectangle center
    if controls.isEmpty && !privacyRedacted {
      if case .success(let centerProbe) = handleProbePoint(params: [
        "x": Double(targetRect.midX),
        "y": Double(targetRect.midY),
      ]) {
        let centerSensitiveApp = isSensitiveAppContext(
          appName: centerProbe["appName"] as? String,
          bundleId: centerProbe["bundleId"] as? String,
          windowTitle: centerProbe["windowTitle"] as? String
        )
        if (centerProbe["isPasswordField"] as? Bool) == true || centerSensitiveApp {
          privacyRedacted = true
        } else if (centerProbe["found"] as? Bool) == true,
                  let role = centerProbe["role"] as? String,
                  let bounds = centerProbe["bounds"] as? [String: Any]
        {
          var item: [String: Any] = [
            "role": role,
            "bounds": bounds,
          ]
          if let l = centerProbe["label"] as? String, !l.isEmpty { item["label"] = truncateText(l, limit: 120) }
          if let t = centerProbe["title"] as? String, !t.isEmpty { item["title"] = truncateText(t, limit: 120) }
          if let en = centerProbe["enabled"] as? Bool { item["enabled"] = en }
          controls.append(item)
        }
      }
    }

    return .success([
      "controls": controls,
      "privacyRedacted": privacyRedacted,
    ])
  }

  // MARK: - ScreenCaptureKit Screenshot (macOS 14.0+)

  private static func captureScreenshot(maxWidth: Int) -> Result<[String: Any], GuestAgentError> {
    guard CGPreflightScreenCaptureAccess() else {
      return .failure(.permissionDenied("SCREEN_RECORDING_DENIED: Screen Recording permission is not granted for BatonPass Guest Agent"))
    }

    let contentSem = DispatchSemaphore(value: 0)
    var shareable: SCShareableContent?
    var shareErr: Error?
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, err in
      shareable = content
      shareErr = err
      contentSem.signal()
    }
    if contentSem.wait(timeout: .now() + 8) == .timedOut {
      return .failure(.internalError("Timed out querying SCShareableContent"))
    }
    if let err = shareErr {
      let msg = err.localizedDescription
      if msg.lowercased().contains("declined") || msg.lowercased().contains("permission") || msg.lowercased().contains("tcc") {
        return .failure(.permissionDenied("SCREEN_RECORDING_DENIED: \(msg)"))
      }
      return .failure(.internalError("SCShareableContent failed: \(msg)"))
    }

    let mainId = CGMainDisplayID()
    guard let displays = shareable?.displays,
          let targetDisplay = displays.first(where: { $0.displayID == mainId }) ?? displays.first
    else {
      return .failure(.internalError("No active display available for screenshot"))
    }

    let dispMetrics = mainDisplayMetrics()
    let logicalW = max(1, Int(round(targetDisplay.frame.width)))
    let logicalH = max(1, Int(round(targetDisplay.frame.height)))
    let nativePixelW = max(1, Int(round(Double(logicalW) * dispMetrics.scale)))
    let targetW = min(maxWidth, nativePixelW)
    let targetH = max(1, Int(round(Double(targetW) * Double(logicalH) / Double(logicalW))))

    let filter = SCContentFilter(display: targetDisplay, excludingWindows: [])
    let cfg = SCStreamConfiguration()
    cfg.width = targetW
    cfg.height = targetH
    cfg.scalesToFit = true
    cfg.showsCursor = true

    let shotSem = DispatchSemaphore(value: 0)
    var capturedImage: CGImage?
    var shotErr: Error?
    SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) { img, err in
      capturedImage = img
      shotErr = err
      shotSem.signal()
    }
    if shotSem.wait(timeout: .now() + 10) == .timedOut {
      return .failure(.internalError("Timed out capturing screenshot via ScreenCaptureKit"))
    }
    if let err = shotErr {
      let msg = err.localizedDescription
      if msg.lowercased().contains("declined") || msg.lowercased().contains("permission") {
        return .failure(.permissionDenied("SCREEN_RECORDING_DENIED: \(msg)"))
      }
      return .failure(.internalError("SCScreenshotManager failed: \(msg)"))
    }
    guard let cgImage = capturedImage else {
      return .failure(.internalError("SCScreenshotManager returned empty image"))
    }

    guard let jpegData = encodeJpeg(cgImage: cgImage, quality: 0.78) else {
      return .failure(.internalError("Failed encoding screenshot as JPEG"))
    }

    return .success([
      "mimeType": "image/jpeg",
      "base64": jpegData.base64EncodedString(),
      "displayWidth": logicalW,
      "displayHeight": logicalH,
      "imageWidth": cgImage.width,
      "imageHeight": cgImage.height,
      "scale": dispMetrics.scale,
    ])
  }

  private static func encodeJpeg(cgImage: CGImage, quality: Double) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(
      data as CFMutableData,
      UTType.jpeg.identifier as CFString,
      1,
      nil
    ) else {
      return nil
    }
    let opts: [CFString: Any] = [
      kCGImageDestinationLossyCompressionQuality: quality,
    ]
    CGImageDestinationAddImage(dest, cgImage, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
      return nil
    }
    return data as Data
  }

  // MARK: - Visible Windows & Running Apps

  private static func listVisibleWindows() -> [[String: Any]] {
    guard let infoList = CGWindowListCopyWindowInfo(
      [.optionOnScreenOnly, .excludeDesktopElements],
      kCGNullWindowID
    ) as? [[String: Any]] else {
      return []
    }

    var windows: [[String: Any]] = []
    for entry in infoList {
      if windows.count >= maxWindows { break }
      let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
      if layer < 0 || layer > 25 { continue }

      let boundsDict = entry[kCGWindowBounds as String] as? [String: Any]
      let x = (boundsDict?["X"] as? NSNumber)?.doubleValue ?? 0
      let y = (boundsDict?["Y"] as? NSNumber)?.doubleValue ?? 0
      let w = (boundsDict?["Width"] as? NSNumber)?.doubleValue ?? 0
      let h = (boundsDict?["Height"] as? NSNumber)?.doubleValue ?? 0
      if w < 10 || h < 10 { continue }

      let windowId = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
      let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
      let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
      let rawTitle = (entry[kCGWindowName as String] as? String) ?? ""
      let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? true

      windows.append([
        "windowId": windowId,
        "ownerName": truncateText(ownerName, limit: 120),
        "ownerPid": ownerPid,
        "title": truncateText(rawTitle, limit: 200),
        "bounds": [
          "x": Int(round(x)),
          "y": Int(round(y)),
          "width": Int(round(w)),
          "height": Int(round(h)),
        ],
        "isOnScreen": isOnScreen,
        "layer": layer,
      ])
    }
    return windows
  }

  private static func listRunningApps() -> [[String: Any]] {
    var result: [[String: Any]] = []
    let collect = {
      for app in NSWorkspace.shared.runningApplications {
        guard app.activationPolicy == .regular else { continue }
        var item: [String: Any] = [
          "name": app.localizedName ?? app.bundleIdentifier ?? "App",
          "pid": Int(app.processIdentifier),
          "active": app.isActive,
          "hidden": app.isHidden,
        ]
        if let bid = app.bundleIdentifier {
          item["bundleId"] = bid
        }
        result.append(item)
      }
    }
    if Thread.isMainThread {
      collect()
    } else {
      DispatchQueue.main.sync(execute: collect)
    }
    return result
  }

  // MARK: - Bounded Accessibility Tree with Strict Password/Secret Scrubbing

  private static func collectFrontmostAxTree() -> [String: Any] {
    var frontApp: NSRunningApplication?
    if Thread.isMainThread {
      frontApp = NSWorkspace.shared.frontmostApplication
    } else {
      DispatchQueue.main.sync {
        frontApp = NSWorkspace.shared.frontmostApplication
      }
    }

    let appName = frontApp?.localizedName
    let bundleId = frontApp?.bundleIdentifier

    guard AXIsProcessTrusted() else {
      var denied: [String: Any] = [
        "nodes": [],
        "truncated": false,
        "redactedCount": 0,
        "permissionMissing": true,
        "note": "ACCESSIBILITY_DENIED: Accessibility permission is not granted for BatonPass Guest Agent",
      ]
      if let n = appName { denied["appName"] = n }
      if let b = bundleId { denied["bundleId"] = b }
      return denied
    }

    guard let app = frontApp else {
      return [
        "nodes": [],
        "truncated": false,
        "redactedCount": 0,
        "note": "No active frontmost application",
      ]
    }

    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    var rootElements: [AXUIElement] = []
    if let focusedWin = axElementAttribute(appElement, kAXFocusedWindowAttribute as CFString) {
      rootElements = [focusedWin]
    } else if let children = axArrayAttribute(appElement, kAXWindowsAttribute as CFString), !children.isEmpty {
      rootElements = [children[0]]
    } else {
      rootElements = [appElement]
    }

    var nodeCount = 0
    var truncated = false
    var redactedCount = 0

    func walk(_ el: AXUIElement, depth: Int) -> [String: Any]? {
      if nodeCount >= maxAxNodes {
        truncated = true
        return nil
      }
      nodeCount += 1

      let role = axStringAttribute(el, kAXRoleAttribute as CFString) ?? "AXUnknown"
      let subrole = axStringAttribute(el, kAXSubroleAttribute as CFString)
      let title = axStringAttribute(el, kAXTitleAttribute as CFString)
      let label = axStringAttribute(el, kAXDescriptionAttribute as CFString)
        ?? axStringAttribute(el, kAXPlaceholderValueAttribute as CFString)
      let helpText = axStringAttribute(el, kAXHelpAttribute as CFString)
      let identifier = axStringAttribute(el, kAXIdentifierAttribute as CFString)
      let linkedTitleLabel = axLinkedStaticTextLabel(el)

      let isSensitive = isSensitiveAxElement(
        role: role,
        subrole: subrole,
        title: title,
        label: label,
        helpText: helpText,
        linkedLabel: linkedTitleLabel,
        identifier: identifier
      )

      var node: [String: Any] = ["role": role]
      if let sr = subrole, !sr.isEmpty {
        node["subrole"] = sr
      }
      if let t = title, !t.isEmpty {
        node["title"] = truncateText(t, limit: maxTextLength)
      }
      if let l = label, !l.isEmpty {
        node["label"] = truncateText(l, limit: maxTextLength)
      }

      // HARD SECURITY REDLINE: NEVER read or transmit kAXValueAttribute on AXSecureTextField
      // or any password/secret/token/keychain field!
      if isSensitive {
        node["redacted"] = true
        redactedCount += 1
      } else if let val = axStringAttribute(el, kAXValueAttribute as CFString), !val.isEmpty {
        node["value"] = truncateText(val, limit: maxTextLength)
      }

      if let enabled = axBoolAttribute(el, kAXEnabledAttribute as CFString) {
        node["enabled"] = enabled
      }
      if let focused = axBoolAttribute(el, kAXFocusedAttribute as CFString) {
        node["focused"] = focused
      }
      if let bounds = axBoundsAttribute(el) {
        node["bounds"] = bounds
      }

      if depth < maxAxDepth && !isSensitive {
        if let kids = axArrayAttribute(el, kAXChildrenAttribute as CFString), !kids.isEmpty {
          var childDicts: [[String: Any]] = []
          for child in kids {
            if nodeCount >= maxAxNodes {
              truncated = true
              break
            }
            if let walked = walk(child, depth: depth + 1) {
              childDicts.append(walked)
            }
          }
          if !childDicts.isEmpty {
            node["children"] = childDicts
          }
        }
      } else if depth >= maxAxDepth {
        if let kids = axArrayAttribute(el, kAXChildrenAttribute as CFString), !kids.isEmpty {
          truncated = true
        }
      }

      return node
    }

    var nodes: [[String: Any]] = []
    for root in rootElements {
      if let n = walk(root, depth: 0) {
        nodes.append(n)
      }
    }

    var out: [String: Any] = [
      "nodes": nodes,
      "truncated": truncated,
      "redactedCount": redactedCount,
    ]
    if let n = appName { out["appName"] = n }
    if let b = bundleId { out["bundleId"] = b }
    return out
  }

  // MARK: - Semantic Focused Element & Bounded Frontmost Text Snapshot

  private struct ElementMeta {
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let placeholder: String?
    let help: String?
    let identifier: String?
    let linkedLabel: String?
    let isSensitive: Bool
  }

  private static func readElementMeta(_ el: AXUIElement) -> ElementMeta {
    let role = axStringAttribute(el, kAXRoleAttribute as CFString) ?? "AXUnknown"
    let subrole = axStringAttribute(el, kAXSubroleAttribute as CFString)
    let title = axStringAttribute(el, kAXTitleAttribute as CFString)
    let desc = axStringAttribute(el, kAXDescriptionAttribute as CFString)
    let placeholder = axStringAttribute(el, kAXPlaceholderValueAttribute as CFString)
    let help = axStringAttribute(el, kAXHelpAttribute as CFString)
    let identifier = axStringAttribute(el, kAXIdentifierAttribute as CFString)
    let linkedLabel = axLinkedStaticTextLabel(el)
    let labelForCheck = desc ?? placeholder
    let sensitive = isSensitiveAxElement(
      role: role,
      subrole: subrole,
      title: title,
      label: labelForCheck,
      helpText: help,
      linkedLabel: linkedLabel,
      identifier: identifier
    )
    return ElementMeta(
      role: role,
      subrole: subrole,
      title: title,
      description: desc,
      placeholder: placeholder,
      help: help,
      identifier: identifier,
      linkedLabel: linkedLabel,
      isSensitive: sensitive
    )
  }

  private static let sensitiveAppKeywords: [String] = [
    "keychain", "1password", "bitwarden", "keepass", "lastpass", "dashlane",
    "passwords", "securityagent", "authenticator", "authy", "钥匙串", "密码",
  ]

  static func isSensitiveApp(name: String?, bundleId: String?, windowTitle: String? = nil) -> Bool {
    return isSensitiveAppContext(appName: name, bundleId: bundleId, windowTitle: windowTitle)
  }

  private static func isSensitiveAppContext(appName: String?, bundleId: String?, windowTitle: String?) -> Bool {
    let combined = [appName ?? "", bundleId ?? "", windowTitle ?? ""]
      .joined(separator: " ")
      .lowercased()
    for kw in sensitiveAppKeywords {
      if combined.contains(kw) {
        return true
      }
    }
    return false
  }

  private static func hasSensitiveParent(_ el: AXUIElement) -> Bool {
    var cur = el
    for _ in 0..<2 {
      guard let parent = axElementAttribute(cur, kAXParentAttribute as CFString) else { break }
      if readElementMeta(parent).isSensitive {
        return true
      }
      cur = parent
    }
    return false
  }

  private static func collectFocusedAndTextSnapshot() -> (
    focusedElement: [String: Any]?,
    textSnapshot: [[String: Any]],
    privacyRedacted: Bool
  ) {
    guard AXIsProcessTrusted() else {
      return (nil, [], false)
    }

    var frontApp: NSRunningApplication?
    if Thread.isMainThread {
      frontApp = NSWorkspace.shared.frontmostApplication
    } else {
      DispatchQueue.main.sync {
        frontApp = NSWorkspace.shared.frontmostApplication
      }
    }

    guard let app = frontApp else {
      return (nil, [], false)
    }

    let appName = app.localizedName ?? app.bundleIdentifier
    let bundleId = app.bundleIdentifier
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    var privacyRedacted = false

    // 1. Focused UI element summary (NEVER reads kAXValueAttribute on password/sensitive controls)
    var focusedDict: [String: Any]?
    let focusedEl = axElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString)
      ?? axElementAttribute(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute as CFString)

    if let fEl = focusedEl {
      let fMeta = readElementMeta(fEl)
      var pid: pid_t = 0
      _ = AXUIElementGetPid(fEl, &pid)
      let fOwner = pid > 0 ? resolveOwnerAppInfo(pid: pid) : (appName: appName, bundleId: bundleId)
      let fWinTitle = resolveWindowTitle(for: fEl)

      var item: [String: Any] = ["role": fMeta.role]
      if let an = fOwner.appName ?? appName, !an.isEmpty { item["appName"] = truncateText(an, limit: 120) }
      if let bid = fOwner.bundleId ?? bundleId, !bid.isEmpty { item["bundleId"] = truncateText(bid, limit: 160) }
      if let wt = fWinTitle, !wt.isEmpty { item["windowTitle"] = truncateText(normalizeInlineText(wt), limit: 160) }
      if let sr = fMeta.subrole, !sr.isEmpty { item["subrole"] = sr }
      if let t = fMeta.title, !t.isEmpty { item["title"] = truncateText(normalizeInlineText(t), limit: 120) }
      if let lbl = firstNonEmpty([fMeta.description, fMeta.linkedLabel, fMeta.placeholder, fMeta.title]), !lbl.isEmpty {
        item["label"] = truncateText(normalizeInlineText(lbl), limit: 120)
      }
      if let bounds = axBoundsAttribute(fEl) {
        item["bounds"] = bounds
      }

      let fSensitive = fMeta.isSensitive
        || hasSensitiveParent(fEl)
        || isSensitiveAppContext(appName: fOwner.appName ?? appName, bundleId: fOwner.bundleId ?? bundleId, windowTitle: fWinTitle)

      if fSensitive {
        item["redacted"] = true
        privacyRedacted = true
      } else if let rawVal = axStringAttribute(fEl, kAXValueAttribute as CFString) {
        let cleaned = normalizeInlineText(rawVal)
        if !cleaned.isEmpty {
          item["value"] = truncateText(cleaned, limit: maxSnapshotValueLength)
        }
      }
      focusedDict = item
    }

    // 2. Bounded frontmost window textSnapshot (<= 40 visible non-password text controls, value <= 120 chars)
    let rootWindow = axElementAttribute(appElement, kAXFocusedWindowAttribute as CFString)
      ?? axArrayAttribute(appElement, kAXWindowsAttribute as CFString)?.first
    let rootWinTitle = rootWindow.flatMap { axStringAttribute($0, kAXTitleAttribute as CFString) }
    let windowIsSensitive = isSensitiveAppContext(appName: appName, bundleId: bundleId, windowTitle: rootWinTitle)

    var snapshot: [[String: Any]] = []
    if windowIsSensitive {
      privacyRedacted = true
    } else if let root = rootWindow {
      var visited = 0

      func walkText(_ el: AXUIElement, depth: Int) {
        if snapshot.count >= maxSnapshotItems || visited >= maxSnapshotVisitedNodes {
          return
        }
        visited += 1

        if axBoolAttribute(el, kAXHiddenAttribute as CFString) == true {
          return
        }

        let meta = readElementMeta(el)
        // HARD SECURITY REDLINE: NEVER read kAXValueAttribute or descend into sensitive/password fields!
        if meta.isSensitive {
          privacyRedacted = true
          return
        }

        if textSnapshotRoles.contains(meta.role) {
          var isVisible = true
          if let b = axBoundsAttribute(el),
             let w = b["width"] as? Int,
             let h = b["height"] as? Int,
             (w <= 0 || h <= 0)
          {
            isVisible = false
          }

          if isVisible {
            var rawVal = axStringAttribute(el, kAXValueAttribute as CFString)
            if (rawVal == nil || rawVal!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
              && meta.role == "AXStaticText"
            {
              rawVal = meta.title
            }
            if let v = rawVal {
              let cleanedVal = normalizeInlineText(v)
              if !cleanedVal.isEmpty {
                let bestLabel = firstNonEmpty([
                  meta.title,
                  meta.description,
                  meta.linkedLabel,
                  meta.placeholder,
                  meta.identifier,
                  meta.role,
                ]) ?? meta.role

                var entry: [String: Any] = [
                  "role": meta.role,
                  "label": truncateText(normalizeInlineText(bestLabel), limit: maxSnapshotValueLength),
                  "value": truncateText(cleanedVal, limit: maxSnapshotValueLength),
                ]
                if let an = appName, !an.isEmpty {
                  entry["appName"] = truncateText(an, limit: 120)
                }
                snapshot.append(entry)
              }
            }
          }
        }

        guard depth < maxSnapshotWalkDepth,
              snapshot.count < maxSnapshotItems,
              visited < maxSnapshotVisitedNodes
        else {
          return
        }
        if let kids = axArrayAttribute(el, kAXChildrenAttribute as CFString) {
          for child in kids {
            if snapshot.count >= maxSnapshotItems || visited >= maxSnapshotVisitedNodes {
              break
            }
            walkText(child, depth: depth + 1)
          }
        }
      }

      walkText(root, depth: 0)
    }

    return (focusedDict, snapshot, privacyRedacted)
  }

  private static func extractStaticTextContent(_ el: AXUIElement, meta: ElementMeta) -> String? {
    guard !meta.isSensitive, meta.role == "AXStaticText" else { return nil }
    let raw = firstNonEmpty([
      meta.title,
      axStringAttribute(el, kAXValueAttribute as CFString),
      meta.description,
    ])
    guard let text = raw else { return nil }
    let cleaned = normalizeInlineText(text)
    return cleaned.isEmpty ? nil : cleaned
  }

  private static func collectChildStaticText(_ el: AXUIElement, maxDepth: Int, maxNodes: Int) -> String? {
    var parts: [String] = []
    var visited = 0

    func visit(_ node: AXUIElement, depth: Int) {
      if depth > maxDepth || visited >= maxNodes { return }
      guard let kids = axArrayAttribute(node, kAXChildrenAttribute as CFString) else { return }
      for child in kids {
        if visited >= maxNodes { break }
        visited += 1
        let meta = readElementMeta(child)
        if meta.isSensitive { continue }
        if meta.role == "AXStaticText", let text = extractStaticTextContent(child, meta: meta) {
          if !parts.contains(text) {
            parts.append(text)
          }
        } else if depth < maxDepth {
          visit(child, depth: depth + 1)
        }
      }
    }

    visit(el, depth: 1)
    guard !parts.isEmpty else { return nil }
    return truncateText(parts.joined(separator: " "), limit: 160)
  }

  private static func resolveOwnerAppInfo(pid: pid_t) -> (appName: String?, bundleId: String?) {
    guard pid > 0 else { return (nil, nil) }
    var appName: String?
    var bundleId: String?
    let lookup = {
      if let running = NSRunningApplication(processIdentifier: pid) {
        appName = running.localizedName ?? running.executableURL?.lastPathComponent
        bundleId = running.bundleIdentifier
      }
    }
    if Thread.isMainThread {
      lookup()
    } else {
      DispatchQueue.main.sync(execute: lookup)
    }
    if appName == nil || appName!.isEmpty {
      var nameBuf = [CChar](repeating: 0, count: 256)
      let len = proc_name(pid, &nameBuf, UInt32(nameBuf.count))
      if len > 0 {
        let procStr = String(cString: nameBuf)
        if !procStr.isEmpty {
          appName = procStr
        }
      }
    }
    return (appName, bundleId)
  }

  private static func resolveWindowTitle(for el: AXUIElement) -> String? {
    if let win = axElementAttribute(el, kAXWindowAttribute as CFString),
       let title = axStringAttribute(win, kAXTitleAttribute as CFString),
       !title.isEmpty
    {
      return title
    }
    var cur = el
    for _ in 0..<6 {
      guard let parent = axElementAttribute(cur, kAXParentAttribute as CFString) else { break }
      if axStringAttribute(parent, kAXRoleAttribute as CFString) == "AXWindow",
         let title = axStringAttribute(parent, kAXTitleAttribute as CFString),
         !title.isEmpty
      {
        return title
      }
      cur = parent
    }
    return nil
  }

  private static func firstNonEmpty(_ candidates: [String?]) -> String? {
    for c in candidates {
      if let s = c?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
        return s
      }
    }
    return nil
  }

  private static func normalizeInlineText(_ raw: String) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    var prevSpace = false
    for scalar in raw.unicodeScalars {
      if scalar == "\n" || scalar == "\r" || scalar == "\t" || scalar == " " {
        if !prevSpace && !out.isEmpty {
          out.append(" ")
          prevSpace = true
        }
      } else if scalar.value >= 0x20 && scalar.value != 0x7F {
        out.unicodeScalars.append(scalar)
        prevSpace = false
      }
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func isSensitiveAxElement(
    role: String,
    subrole: String?,
    title: String?,
    label: String?,
    helpText: String? = nil,
    linkedLabel: String? = nil,
    identifier: String?
  ) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
      return true
    }
    let combined = [
      role,
      subrole ?? "",
      title ?? "",
      label ?? "",
      helpText ?? "",
      linkedLabel ?? "",
      identifier ?? "",
    ]
      .joined(separator: " ")
      .lowercased()
    for kw in sensitiveKeywords {
      if combined.contains(kw) {
        return true
      }
    }
    return false
  }

  /// Resolves `kAXTitleUIElementAttribute` ONLY when the linked element is `AXStaticText`
  /// (so AppKit/SwiftUI/Safari password/OTP fields labelled by an external `AXStaticText` are detected and redacted).
  private static func axLinkedStaticTextLabel(_ el: AXUIElement) -> String? {
    guard let titleEl = axElementAttribute(el, kAXTitleUIElementAttribute as CFString) else {
      return nil
    }
    guard axStringAttribute(titleEl, kAXRoleAttribute as CFString) == "AXStaticText" else {
      return nil
    }
    let parts = [
      axStringAttribute(titleEl, kAXTitleAttribute as CFString),
      axStringAttribute(titleEl, kAXValueAttribute as CFString),
      axStringAttribute(titleEl, kAXDescriptionAttribute as CFString),
    ].compactMap { $0 }.filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }

  private static func axStringAttribute(_ el: AXUIElement, _ attr: CFString) -> String? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &val) == .success, let v = val else {
      return nil
    }
    if let s = v as? String { return s }
    if let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.stringValue }
    return nil
  }

  private static func axBoolAttribute(_ el: AXUIElement, _ attr: CFString) -> Bool? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &val) == .success, let v = val else {
      return nil
    }
    if let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() {
      return n.boolValue
    }
    return nil
  }

  private static func axElementAttribute(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &val) == .success, let v = val else {
      return nil
    }
    guard CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
  }

  private static func axArrayAttribute(_ el: AXUIElement, _ attr: CFString) -> [AXUIElement]? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &val) == .success, let v = val else {
      return nil
    }
    return v as? [AXUIElement]
  }

  private static func axBoundsAttribute(_ el: AXUIElement) -> [String: Any]? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, CFGetTypeID(pVal) == AXValueGetTypeID(),
          let sVal = sizeRef, CFGetTypeID(sVal) == AXValueGetTypeID()
    else {
      return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sVal as! AXValue, .cgSize, &sz),
          pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite
    else {
      return nil
    }
    return [
      "x": Int(round(pt.x)),
      "y": Int(round(pt.y)),
      "width": Int(round(sz.width)),
      "height": Int(round(sz.height)),
    ]
  }

  private static func truncateText(_ s: String, limit: Int) -> String {
    if s.count <= limit { return s }
    return String(s.prefix(limit)) + "…"
  }
}
