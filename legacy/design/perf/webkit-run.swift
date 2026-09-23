// Runs a page in a real WKWebView, waits for window.__RESULT__, prints it, exits.
//
// This is how Atlas's performance is measured against the engine it will actually
// ship on. Both candidate shells (Tauri, Swift + WKWebView) use the system WebKit,
// so benchmarking in Chrome would prove nothing about the shipped app.
//
// Doubles as a proof of the Swift shell option: this is most of what that shell is.
//
//   swiftc -O -framework AppKit -framework WebKit -o webkit-run webkit-run.swift
//   ./webkit-run gate.html?n=5000&auto

import AppKit
import WebKit

final class Runner: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var web: WKWebView!
    let target: URL
    var deadline: Date = .distantFuture

    init(url: URL) { target = url }

    func applicationDidFinishLaunching(_ n: Notification) {
        // 1440x900 is a realistic recording viewport.
        let frame = NSRect(x: 0, y: 0, width: 1440, height: 900)
        window = NSWindow(contentRect: frame,
                          styleMask: [.titled, .closable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Atlas — WebKit benchmark"

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        web = WKWebView(frame: frame, configuration: config)
        web.navigationDelegate = self
        window.contentView = web
        window.center()

        // WebKit throttles requestAnimationFrame for occluded windows. If another
        // app comes forward mid-run, frames stall for seconds and the numbers are
        // meaningless. Float the window and join all spaces so it stays visible.
        window.level = .floating
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        web.loadFileURL(target, allowingReadAccessTo: target.deletingLastPathComponent())
        deadline = Date().addingTimeInterval(120)
        poll()
    }

    func poll() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [self] in
            if Date() > deadline {
                FileHandle.standardError.write("timed out waiting for __RESULT__\n".data(using: .utf8)!)
                NSApp.terminate(nil)
                return
            }
            web.evaluateJavaScript("JSON.stringify(window.__RESULT__ ?? null)") { value, _ in
                if let s = value as? String, s != "null" {
                    print(s)
                    NSApp.terminate(nil)
                } else {
                    self.poll()
                }
            }
        }
    }
}

let args = CommandLine.arguments
guard args.count > 1 else {
    FileHandle.standardError.write("usage: webkit-run <file.html[?query]>\n".data(using: .utf8)!)
    exit(2)
}

// Split an optional ?query off the path, then rebuild it as a file URL with the
// query preserved, which loadFileURL needs spelled out explicitly.
let raw = args[1]
let parts = raw.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
let path = String(parts[0])
var comps = URLComponents(url: URL(fileURLWithPath: path).standardizedFileURL,
                          resolvingAgainstBaseURL: false)!
if parts.count > 1 { comps.query = String(parts[1]) }

let app = NSApplication.shared
let runner = Runner(url: comps.url!)
app.delegate = runner
app.setActivationPolicy(.regular)
app.run()
