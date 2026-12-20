import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum ScreenAndAx {
  private static let maxAxDepth = 6
  private static let maxAxNodes = 200
  private static let maxWindows = 80
  private static let maxTextLength = 240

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

    if wantSet.contains("ax") {
      result["ax"] = collectFrontmostAxTree()
    }

    return .success(result)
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
