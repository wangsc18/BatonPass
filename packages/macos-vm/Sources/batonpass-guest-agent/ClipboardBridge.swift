import AppKit
import Foundation

/// Guest-side pasteboard bridge for human-triggered host -> guest clipboard transfer (`guest.set_clipboard`).
/// Host-side policy ensures this RPC is NEVER exposed via MCP and only invoked on explicit human button clicks.
enum ClipboardBridge {
  static let maxClipboardBytes = 1024 * 1024 // 1 MiB

  static func handleSetClipboard(params: [String: Any]) -> Result<[String: Any], GuestAgentError> {
    guard let text = params["text"] as? String else {
      return .failure(.invalidArguments("guest.set_clipboard requires string params.text"))
    }
    let byteCount = text.utf8.count
    guard byteCount <= maxClipboardBytes else {
      return .failure(.invalidArguments("guest.set_clipboard text exceeds 1 MiB limit"))
    }

    let writeWork = {
      let pb = NSPasteboard.general
      pb.clearContents()
      pb.setString(text, forType: .string)
    }
    if Thread.isMainThread {
      writeWork()
    } else {
      DispatchQueue.main.sync(execute: writeWork)
    }

    return .success([
      "ok": true,
      "bytes": byteCount,
    ])
  }
}
