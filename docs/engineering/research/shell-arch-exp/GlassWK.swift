// Experiment B: native AppKit glass shell. Non-activating NSPanel + WKWebView (non-persistent store).
// Tests: focus theft, synthesized NSEvent delivery to a NON-key panel, isTrusted, memory.
import AppKit
import WebKit

let S = ProcessInfo.processInfo.environment["SCRATCH_DIR"] ?? NSTemporaryDirectory()
let REAL = ["https://en.wikipedia.org/wiki/Macintosh", "https://github.com/electron/electron", "https://news.ycombinator.com"]
setvbuf(stdout, nil, _IOLBF, 0)

func sh(_ a: [String]) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/env"); p.arguments = a
    let o = Pipe(); p.standardOutput = o; p.standardError = o; try? p.run(); p.waitUntilExit()
    return String(data: o.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
}
func webkitPids() -> [Int32] {
    sh(["pgrep", "-f", "com.apple.WebKit"]).split(separator: "\n").compactMap { Int32($0) }
}
var preWK = Set<Int32>()
func mem(_ label: String) {
    let wk = webkitPids().filter { !preWK.contains($0) }
    let out = sh(["python3", S + "/mem.py", String(getpid())] + wk.map { String($0) })
    print("[mem] \(label): " + (out.split(separator: "\n").last.map(String.init) ?? out))
    if label.hasPrefix("+1") || label.hasPrefix("+4") { print(out) }
}
func frontName() -> String { NSWorkspace.shared.frontmostApplication?.localizedName ?? "?" }

final class Panel: NSPanel { var allowKey = false; override var canBecomeKey: Bool { allowKey } }

final class Delegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var panel: Panel!
    var web: WKWebView!
    var loaded: (() -> Void)?
    var extra: [WKWebView] = []
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) { if w === web { loaded?(); loaded = nil } }
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        print("WKUIDelegate alert intercepted: \(m)"); completionHandler()
    }
    func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        print("WKUIDelegate file chooser intercepted -> injecting page.html"); completionHandler([URL(fileURLWithPath: S + "/page.html")])
    }
    func js(_ s: String, _ cb: @escaping (Any?) -> Void) { web.evaluateJavaScript(s) { r, e in if let e { print("js err", e) }; cb(r) } }

    func applicationDidFinishLaunching(_ n: Notification) {
        print("front before:", frontName())
        preWK = Set(webkitPids())
        panel = Panel(contentRect: NSRect(x: 80, y: 120, width: 900, height: 700),
                      styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView], backing: .buffered, defer: false)
        panel.level = .floating; panel.isOpaque = false; panel.backgroundColor = .clear; panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let fx = NSVisualEffectView(frame: panel.contentView!.bounds); fx.material = .hudWindow; fx.state = .active
        fx.blendingMode = .behindWindow; fx.autoresizingMask = [.width, .height]; fx.wantsLayer = true; fx.layer?.cornerRadius = 10
        panel.contentView!.addSubview(fx)
        let cfg = WKWebViewConfiguration(); cfg.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: NSRect(x: 4, y: 4, width: 892, height: 662), configuration: cfg)
        web.navigationDelegate = self; web.uiDelegate = self; web.autoresizingMask = [.width, .height]
        fx.addSubview(web)
        panel.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
            print("front after orderFrontRegardless:", frontName(), "panel.isKey=", self.panel.isKeyWindow, "NSApp.isActive=", NSApp.isActive)
            mem("shell only (panel + empty WKWebView)")
            self.loaded = { DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { self.runInputTests() } }
            self.web.loadFileURL(URL(fileURLWithPath: S + "/page.html"), allowingReadAccessTo: URL(fileURLWithPath: S))
        }
    }

    // synthesize NSEvents and push them through the (non-key) panel
    func mouse(_ type: NSEvent.EventType, _ p: NSPoint) {
        let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: panel.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1)!
        panel.sendEvent(e)
    }
    func key(_ chars: String, _ code: UInt16) {
        for t in [NSEvent.EventType.keyDown, .keyUp] {
            let e = NSEvent.keyEvent(with: t, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                     windowNumber: panel.windowNumber, context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
            if t == .keyDown { web.keyDown(with: e) } else { web.keyUp(with: e) }   // direct to view, panel stays non-key
        }
    }
    func runInputTests() {
        print("front after load:", frontName(), "panel.isKey=", panel.isKeyWindow)
        mem("+1 seat test page")
        js("JSON.stringify(['t','b','f','c','drag','drop'].reduce((o,k)=>{const r=document.getElementById(k).getBoundingClientRect();o[k]=[r.x+r.width/2,r.y+r.height/2];return o},{}))") { r in
            let d = try! JSONSerialization.jsonObject(with: (r as! String).data(using: .utf8)!) as! [String: [Double]]
            // page CSS px -> window coords (web view origin (4+4) in window; flipped y)
            func wpt(_ k: String) -> NSPoint { let v = d[k]!; let local = NSPoint(x: v[0], y: v[1]); return self.web.convert(local, to: nil) }
            self.js("window.__log.push('--- NSEvent phase (panel non-key) ---')") { _ in
                self.mouse(.leftMouseDown, wpt("t")); self.mouse(.leftMouseUp, wpt("t"))
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.key("a", 0)
                    typealias SetMarked = @convention(c) (AnyObject, Selector, Any, NSRange, NSRange) -> Void
                    let sel = Selector(("setMarkedText:selectedRange:replacementRange:"))
                    if self.web.responds(to: sel) { let f = unsafeBitCast(self.web.method(for: sel), to: SetMarked.self); f(self.web, sel, "ni" as NSString, NSRange(location: 2, length: 0), NSRange(location: NSNotFound, length: 0)) } else { print("no setMarkedText") }
                    self.web.insertText("你好")
                    print("front after click+key+ime:", frontName(), "isKey=", self.panel.isKeyWindow, "active=", NSApp.isActive)
                    self.mouse(.leftMouseDown, wpt("c")); self.mouse(.leftMouseUp, wpt("c"))
                    if ProcessInfo.processInfo.environment["DRAG"] != nil {
                        let a = wpt("drag"), b = wpt("drop")
                        self.mouse(.leftMouseDown, a)
                        for i in 1...6 { let t = Double(i) / 6; self.mouse(.leftMouseDragged, NSPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)) }
                        self.mouse(.leftMouseUp, b)
                    }
                    self.mouse(.leftMouseDown, wpt("f")); self.mouse(.leftMouseUp, wpt("f"))
                    self.js("window.__log.push('--- JS-synth phase ---');document.getElementById('b').click();setTimeout(()=>alert('hi'),10);1") { _ in }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        print("front after input:", frontName(), "panel.isKey=", self.panel.isKeyWindow, "NSApp.isActive=", NSApp.isActive)
                        self.js("window.__log.join('\\n')+'\\nVALUE='+document.getElementById('t').value+' vis='+document.visibilityState+' hasFocus='+document.hasFocus()") { r in
                            print("PAGE LOG:\n\(r ?? "nil")")
                            self.addSeats(0)
                        }
                    }
                }
            }
        }
    }
    func addSeats(_ i: Int) {
        if i >= REAL.count || ProcessInfo.processInfo.environment["NOREAL"] != nil { finish(); return }
        let cfg = WKWebViewConfiguration(); cfg.websiteDataStore = .nonPersistent()
        let w = WKWebView(frame: NSRect(x: 0, y: 0, width: 892, height: 662), configuration: cfg)
        panel.contentView!.addSubview(w, positioned: .below, relativeTo: nil); extra.append(w)
        w.load(URLRequest(url: URL(string: REAL[i])!))
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { mem("+\(i + 2) seats (\(REAL[i]))"); self.addSeats(i + 1) }
    }
    func finish() {
        let t0 = Date()
        let c = WKSnapshotConfiguration(); c.rect = NSRect(x: 0, y: 0, width: 320, height: 110)
        web.takeSnapshot(with: c) { img, _ in
            print("takeSnapshot 320x110 ms=", Int(Date().timeIntervalSince(t0) * 1000), img?.size ?? .zero)
            print("front at end:", frontName()); NSApp.terminate(nil)
        }
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let d = Delegate(); app.delegate = d
app.run()
