// Atlas — native macOS shell.
//
// A real .app: native menus, Dock icon, Spotlight, its own window. The canvas is
// drawn by WebKit, the engine the app ships on, so what gets verified during
// development is what runs here.
//
// The shell owns the filesystem. The web side never touches disk; it calls this
// over an async bridge. One place is responsible for where a board lives, what a
// board package contains, and how history is appended.
//
// Library layout is specified in SPEC.md §13. Files are the truth.

import AppKit
import CryptoKit
import WebKit

// ---------------------------------------------------------------- library paths

enum Lib {
    static var root: URL {
        let saved = UserDefaults.standard.string(forKey: "libraryPath")
        let url = saved.map { URL(fileURLWithPath: $0) }
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Atlas", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
    static var support: URL {
        let u = root.appendingPathComponent(".atlas", isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }
    static var trash: URL {
        let u = support.appendingPathComponent("trash", isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }
    static var settings: URL { support.appendingPathComponent("settings.json") }
    static var themes: URL {
        let u = support.appendingPathComponent("themes", isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }
    static var debugLog: URL { support.appendingPathComponent("debug.log") }

    /// Small append-only log. Diagnosing a running app through screenshots is
    /// how v1 shipped bugs; the app should be able to say what happened.
    static func log(_ msg: String) {
        let line = "\(Date().ISO8601Format())  \(msg)\n"
        if let h = try? FileHandle(forWritingTo: debugLog) {
            defer { try? h.close() }
            try? h.seekToEnd(); try? h.write(contentsOf: Data(line.utf8))
        } else {
            try? line.write(to: debugLog, atomically: true, encoding: .utf8)
        }
    }
    static let ext = "atlas"

    /// Refuse anything that resolves outside the library. The web side should
    /// never be able to name a path the shell will then happily write to.
    static func inside(_ path: String) -> URL? {
        let u = URL(fileURLWithPath: path).standardizedFileURL
        return u.path.hasPrefix(root.standardizedFileURL.path) ? u : nil
    }
}

// ---------------------------------------------------------------- media scheme
//
// The page is loaded from inside the bundle and WebKit will only let it read
// files from there, so an <img> cannot point at ~/Atlas directly. Rather than
// inlining megabytes of base64 into board.json, media is served over a private
// scheme that resolves paths relative to the library and refuses anything
// outside it.
//
//   atlas-media:///Board%20name.atlas/media/<sha256>.png

final class MediaScheme: NSObject, WKURLSchemeHandler {
    static let name = "atlas-media"

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { task.didFailWithError(URLError(.badURL)); return }

        let rel = url.path.removingPercentEncoding ?? url.path
        let file = Lib.root.appendingPathComponent(rel).standardizedFileURL

        guard file.path.hasPrefix(Lib.root.standardizedFileURL.path),
              let data = try? Data(contentsOf: file) else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let types = ["png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                     "gif": "image/gif", "webp": "image/webp", "heic": "image/heic",
                     "mp4": "video/mp4", "mov": "video/quicktime",
                     "html": "text/html; charset=utf-8", "css": "text/css", "js": "text/javascript",
                     "svg": "image/svg+xml", "json": "application/json"]
        let mime = types[file.pathExtension.lowercased()] ?? "application/octet-stream"

        let response = URLResponse(url: url, mimeType: mime,
                                   expectedContentLength: data.count, textEncodingName: nil)
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// ---------------------------------------------------------------- shell

final class Shell: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {

    var window: NSWindow!
    var web: WKWebView!
    var watcher: DispatchSourceFileSystemObject?
    var watchedFD: Int32 = -1
    var watchedPath: String?

    func applicationDidFinishLaunching(_ n: Notification) {
        NSApp.appearance = NSAppearance(named: .aqua)
        _ = Lib.root
        buildMenu()

        // Set the Dock tile from our own icns rather than trusting the icon cache
        // to notice. Installing replaces the bundle in place, and the Dock kept
        // drawing the grey placeholder from a cache entry it would not give up,
        // even with the icon correctly registered and every cache cleared. Doing
        // it here is not a workaround for a broken icon; the icns is fine, and
        // Finder and Launchpad read it. It is just the one way to be certain the
        // running app shows the right thing.
        if let path = Bundle.main.path(forResource: "AppIcon", ofType: "icns"),
           let icon = NSImage(contentsOfFile: path) {
            NSApp.applicationIconImage = icon
        }

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.userContentController.add(self, name: "atlas")
        config.setURLSchemeHandler(MediaScheme(), forURLScheme: MediaScheme.name)

        // The reply channel the bridge resolves promises through.
        let boot = ("""
        window.__atlasNative = true;
        window.__atlasRoot = "LIBROOT";
        window.__atlasPending = {};
        window.__atlasSeq = 0;
        window.atlasCall = function(method, params) {
          return new Promise(function(resolve, reject) {
            var id = ++window.__atlasSeq;
            window.__atlasPending[id] = { resolve: resolve, reject: reject };
            window.webkit.messageHandlers.atlas.postMessage({ id: id, method: method, params: params || {} });
          });
        };
        window.__atlasReply = function(id, ok, payload) {
          var p = window.__atlasPending[id];
          if (!p) return;
          delete window.__atlasPending[id];
          ok ? p.resolve(payload) : p.reject(new Error(payload));
        };
        """).replacingOccurrences(of: "LIBROOT", with: Lib.root.path)
        config.userContentController.addUserScript(
            WKUserScript(source: boot, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let frame = NSRect(x: 0, y: 0, width: 1480, height: 940)
        web = WKWebView(frame: frame, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        web.autoresizingMask = [.width, .height]
        web.allowsMagnification = false

        window = NSWindow(contentRect: frame,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = "Atlas"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.backgroundColor = NSColor(srgbRed: 0.969, green: 0.965, blue: 0.953, alpha: 1)
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("AtlasMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        loadPage()
        watchSettings()
    }

    func loadPage() {
        guard let root = Bundle.main.resourceURL?.appendingPathComponent("web") else { return }
        web.loadFileURL(root.appendingPathComponent("index.html"), allowingReadAccessTo: root)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ n: Notification) {
        let sem = DispatchSemaphore(value: 0)
        web.evaluateJavaScript("window.Atlas && Atlas.flush ? Atlas.flush() : null") { _, _ in sem.signal() }
        _ = sem.wait(timeout: .now() + 2.0)
    }

    /// An agent asking for a specific board writes a one-shot request file.
    ///
    /// This was a file watcher first. Atomic writes replace the inode, so the
    /// descriptor ends up watching a file nobody writes to again, and re-arming
    /// races the next write. A request file polled on a timer has none of that:
    /// it either exists or it does not.
    func watchSettings() {
        Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in
            guard let self else { return }
            let req = Lib.support.appendingPathComponent("open-request")
            guard let path = try? String(contentsOf: req, encoding: .utf8) else { return }
            try? FileManager.default.removeItem(at: req)
            let target = path.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !target.isEmpty, Lib.inside(target) != nil else { return }
            Lib.log("open request: \(target)")
            self.web.evaluateJavaScript("window.Atlas && Atlas.openPath ? (Atlas.openPath(\(self.jsLiteral(target))), 1) : 0")
        }
    }

    // ---------------------------------------------------------------- ui delegate
    //
    // A WKWebView does none of this on its own. Without these, <input type="file">
    // silently does nothing and window.confirm / window.prompt return immediately,
    // so "choose an image" and "rename this board" both looked broken.

    func webView(_ webView: WKWebView,
                 runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView,
                 runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert()
        a.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        a.accessoryView = field
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { r in
            completionHandler(r == .alertFirstButtonReturn ? field.stringValue : nil)
        }
        DispatchQueue.main.async { field.becomeFirstResponder() }
    }

    // ---------------------------------------------------------------- bridge

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let m = message.body as? [String: Any],
              let id = m["id"] as? Int,
              let method = m["method"] as? String else { return }
        let params = m["params"] as? [String: Any] ?? [:]

        // Filesystem work off the main thread; the reply hops back on.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            do {
                let result = try self.handle(method, params)
                self.reply(id, ok: true, payload: result)
            } catch {
                self.reply(id, ok: false, payload: "\(error)")
            }
        }
    }

    func reply(_ id: Int, ok: Bool, payload: Any) {
        let json: String
        if let s = payload as? String, !ok {
            json = jsLiteral(s)
        } else if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed]),
                  let s = String(data: data, encoding: .utf8) {
            json = s
        } else {
            json = "null"
        }
        DispatchQueue.main.async {
            self.web.evaluateJavaScript("window.__atlasReply(\(id), \(ok), \(json))")
        }
    }

    func jsLiteral(_ s: String) -> String {
        let d = try? JSONSerialization.data(withJSONObject: [s], options: [])
        guard let d, var t = String(data: d, encoding: .utf8) else { return "\"\"" }
        t.removeFirst(); t.removeLast()
        return t
    }

    enum Err: Error, CustomStringConvertible {
        case bad(String)
        var description: String { if case let .bad(m) = self { return m }; return "error" }
    }

    // ---------------------------------------------------------------- api

    func handle(_ method: String, _ p: [String: Any]) throws -> Any {
        let fm = FileManager.default

        switch method {

        case "library.list":
            return ["root": Lib.root.path, "entries": try scan(Lib.root, relativeTo: Lib.root)]

        case "library.reveal":
            let target = (p["path"] as? String).flatMap { Lib.inside($0) } ?? Lib.root
            DispatchQueue.main.async { NSWorkspace.shared.activateFileViewerSelecting([target]) }
            return true

        case "folder.create":
            let parent = (p["parent"] as? String).flatMap { Lib.inside($0) } ?? Lib.root
            let name = safeName(p["name"] as? String ?? "New folder")
            let url = unique(parent.appendingPathComponent(name, isDirectory: true))
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
            return ["path": url.path]

        case "board.create":
            let parent = (p["parent"] as? String).flatMap { Lib.inside($0) } ?? Lib.root
            let name = safeName(p["name"] as? String ?? "Untitled board")
            let url = unique(parent.appendingPathComponent("\(name).\(Lib.ext)", isDirectory: true))
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
            let board = p["board"] as? String ?? "{}"
            try board.write(to: url.appendingPathComponent("board.json"), atomically: true, encoding: .utf8)
            fm.createFile(atPath: url.appendingPathComponent("history.jsonl").path, contents: Data())
            return ["path": url.path, "name": url.deletingPathExtension().lastPathComponent]

        case "board.read":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }) else { throw Err.bad("path outside library") }
            let board = (try? String(contentsOf: url.appendingPathComponent("board.json"), encoding: .utf8)) ?? "null"
            let history = (try? String(contentsOf: url.appendingPathComponent("history.jsonl"), encoding: .utf8)) ?? ""
            return ["path": url.path,
                    "name": url.deletingPathExtension().lastPathComponent,
                    "board": board,
                    "history": history]

        case "board.save":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let json = p["board"] as? String else { throw Err.bad("bad save") }
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
            try json.write(to: url.appendingPathComponent("board.json"), atomically: true, encoding: .utf8)
            return true

        case "history.append":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let lines = p["lines"] as? [String], !lines.isEmpty else { return true }
            let file = url.appendingPathComponent("history.jsonl")
            if !fm.fileExists(atPath: file.path) { fm.createFile(atPath: file.path, contents: Data()) }
            // Append-only and line-atomic, so an agent writing at the same time
            // can never interleave inside a record.
            let handle = try FileHandle(forWritingTo: file)
            defer { try? handle.close() }
            try handle.seekToEnd()
            try handle.write(contentsOf: Data((lines.joined(separator: "\n") + "\n").utf8))
            return true

        case "board.rename":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let raw = p["name"] as? String else { throw Err.bad("bad rename") }
            let target = unique(url.deletingLastPathComponent()
                .appendingPathComponent("\(safeName(raw)).\(Lib.ext)", isDirectory: true))
            try fm.moveItem(at: url, to: target)
            return ["path": target.path, "name": target.deletingPathExtension().lastPathComponent]

        case "board.move":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let dest = (p["parent"] as? String).flatMap({ Lib.inside($0) }) else { throw Err.bad("bad move") }
            let target = unique(dest.appendingPathComponent(url.lastPathComponent, isDirectory: true))
            try fm.moveItem(at: url, to: target)
            return ["path": target.path]

        case "board.trash":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }) else { throw Err.bad("bad trash") }
            let target = unique(Lib.trash.appendingPathComponent(url.lastPathComponent, isDirectory: true))
            try fm.moveItem(at: url, to: target)
            return ["restore": target.path]

        case "board.duplicate":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }) else { throw Err.bad("bad duplicate") }
            let base = url.deletingPathExtension().lastPathComponent
            let target = unique(url.deletingLastPathComponent()
                .appendingPathComponent("\(base) copy.\(Lib.ext)", isDirectory: true))
            try fm.copyItem(at: url, to: target)
            return ["path": target.path, "name": target.deletingPathExtension().lastPathComponent]

        case "media.write":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let b64 = p["data"] as? String, let data = Data(base64Encoded: b64) else { throw Err.bad("bad media") }
            let ext = (p["ext"] as? String) ?? "png"
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            let dir = url.appendingPathComponent("media", isDirectory: true)
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent("\(digest).\(ext)")
            if !fm.fileExists(atPath: file.path) { try data.write(to: file, options: .atomic) }
            return ["name": "\(digest).\(ext)"]

        case "preview.write":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let b64 = p["data"] as? String, let data = Data(base64Encoded: b64) else { throw Err.bad("bad preview") }
            try data.write(to: url.appendingPathComponent("preview.png"), options: .atomic)
            return true

        case "library.index":
            // One walk gives search and the link graph. Derived and disposable:
            // deleting it costs nothing because it is rebuilt from the files.
            var index: [[String: Any]] = []
            for dir in try boardDirs(Lib.root) {
                guard let data = try? Data(contentsOf: dir.appendingPathComponent("board.json")),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
                var text: [String] = [obj["name"] as? String ?? ""]
                var links: [String] = []
                for card in (obj["cards"] as? [[String: Any]]) ?? [] {
                    for k in (card["components"] as? [[String: Any]]) ?? [] {
                        if let t = k["text"] as? String { text.append(t) }
                        if let t = k["title"] as? String { text.append(t) }
                        if let items = k["items"] as? [String] { text.append(contentsOf: items) }
                        if let b = k["boardId"] as? String { links.append(b) }
                    }
                }
                index.append([
                    "id": obj["id"] as? String ?? "",
                    "name": dir.deletingPathExtension().lastPathComponent,
                    "path": dir.path,
                    "folder": dir.deletingLastPathComponent().path,
                    "links": links,
                    "text": text.joined(separator: " \n ").lowercased(),
                ])
            }
            return index

        case "widget.write":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let name = p["name"] as? String, let html = p["html"] as? String else { throw Err.bad("bad widget") }
            let dir = url.appendingPathComponent("widgets", isDirectory: true)
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let safe = name.replacingOccurrences(of: "/", with: "-")
            try html.write(to: dir.appendingPathComponent(safe), atomically: true, encoding: .utf8)
            return ["name": safe]

        case "link.preview":
            guard let raw = p["url"] as? String, let url = URL(string: raw) else { throw Err.bad("bad url") }
            return try fetchPreview(url)

        case "history.compact":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let keep = p["keep"] as? Int, let snapshot = p["snapshot"] as? String else { throw Err.bad("bad compact") }
            let file = url.appendingPathComponent("history.jsonl")
            let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
            var lines = text.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
            guard lines.count > keep else { return ["compacted": 0] }
            let dropped = lines.count - keep
            lines = Array(lines.suffix(keep))
            let head = "{\"t\":\(Int(Date().timeIntervalSince1970 * 1000)),\"by\":\"system\",\"label\":\"Snapshot\",\"snapshot\":\(snapshot)}"
            try ([head] + lines).joined(separator: "\n").appending("\n")
                .write(to: file, atomically: true, encoding: .utf8)
            return ["compacted": dropped]

        case "themes.list":
            // Themes are files so they can be duplicated, edited and deleted
            // without touching the app.
            let items = (try? fm.contentsOfDirectory(at: Lib.themes, includingPropertiesForKeys: nil,
                                                     options: [.skipsHiddenFiles])) ?? []
            return items.filter { $0.pathExtension == "json" }
                        .sorted { $0.lastPathComponent < $1.lastPathComponent }
                        .compactMap { try? String(contentsOf: $0, encoding: .utf8) }

        case "themes.write":
            guard let id = p["id"] as? String, let json = p["data"] as? String else { throw Err.bad("bad theme") }
            let safe = id.replacingOccurrences(of: "/", with: "-")
            try json.write(to: Lib.themes.appendingPathComponent("\(safe).json"),
                           atomically: true, encoding: .utf8)
            return true

        case "themes.delete":
            guard let id = p["id"] as? String else { throw Err.bad("bad theme") }
            let safe = id.replacingOccurrences(of: "/", with: "-")
            try? fm.removeItem(at: Lib.themes.appendingPathComponent("\(safe).json"))
            return true

        case "themes.reveal":
            DispatchQueue.main.async { NSWorkspace.shared.activateFileViewerSelecting([Lib.themes]) }
            return true

        case "sidecar.read":
            // Derived data that lives beside a board: measured card sizes today.
            // Disk is cheap and memory is not, so this is a deliberate trade.
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let name = p["name"] as? String else { throw Err.bad("bad sidecar") }
            return (try? String(contentsOf: url.appendingPathComponent(name), encoding: .utf8)) ?? ""

        case "sidecar.write":
            guard let url = (p["path"] as? String).flatMap({ Lib.inside($0) }),
                  let name = p["name"] as? String, let data = p["data"] as? String else { throw Err.bad("bad sidecar") }
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
            try data.write(to: url.appendingPathComponent(name), atomically: true, encoding: .utf8)
            return true

        case "settings.read":
            return (try? String(contentsOf: Lib.settings, encoding: .utf8)) ?? "{}"

        case "settings.write":
            guard let json = p["data"] as? String else { throw Err.bad("bad settings") }
            try json.write(to: Lib.settings, atomically: true, encoding: .utf8)
            return true

        case "watch":
            let path = p["path"] as? String
            DispatchQueue.main.async { self.watch(path) }
            return true

        case "log":
            Lib.log("js: " + ((p["text"] as? String) ?? ""))
            return true

        case "title":
            let t = p["text"] as? String ?? "Atlas"
            DispatchQueue.main.async { self.window.title = t }
            return true

        default:
            throw Err.bad("unknown method \(method)")
        }
    }

    /// Walk the library into a folder/board tree. Cheap enough to do on demand;
    /// the searchable index is a separate, derived concern.
    func scan(_ dir: URL, relativeTo root: URL) throws -> [[String: Any]] {
        let fm = FileManager.default
        let items = (try? fm.contentsOfDirectory(at: dir,
            includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey],
            options: [.skipsHiddenFiles])) ?? []

        var out: [[String: Any]] = []
        for url in items.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            guard isDir else { continue }
            if url.lastPathComponent == ".atlas" { continue }

            if url.pathExtension == Lib.ext {
                let boardFile = url.appendingPathComponent("board.json")
                let modified = (try? boardFile.resourceValues(forKeys: [.contentModificationDateKey])
                    .contentModificationDate) ?? Date.distantPast
                var cards = 0
                var id = ""
                if let data = try? Data(contentsOf: boardFile),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    cards = (obj["cards"] as? [Any])?.count ?? 0
                    id = obj["id"] as? String ?? ""
                }
                out.append([
                    "type": "board", "id": id,
                    "name": url.deletingPathExtension().lastPathComponent,
                    "path": url.path,
                    "cards": cards,
                    "modified": modified.timeIntervalSince1970 * 1000,
                    "hasPreview": FileManager.default.fileExists(atPath: url.appendingPathComponent("preview.png").path),
                ])
            } else {
                out.append([
                    "type": "folder",
                    "name": url.lastPathComponent,
                    "path": url.path,
                    "children": try scan(url, relativeTo: root),
                ])
            }
        }
        return out
    }

    /// Every .atlas package under a root, at any depth.
    func boardDirs(_ root: URL) throws -> [URL] {
        var out: [URL] = []
        let fm = FileManager.default
        let items = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey],
                                                 options: [.skipsHiddenFiles])) ?? []
        for url in items {
            guard ((try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false) else { continue }
            if url.lastPathComponent == ".atlas" { continue }
            if url.pathExtension == Lib.ext { out.append(url) } else { out.append(contentsOf: try boardDirs(url)) }
        }
        return out
    }

    /// Fetch a page once and keep the bits worth showing. Deliberately not a live
    /// embed: a board should not change under you, or show a cookie banner on camera.
    func fetchPreview(_ url: URL) throws -> [String: Any] {
        var req = URLRequest(url: url, timeoutInterval: 8)
        req.setValue("Mozilla/5.0 (Macintosh) AtlasPreview/1.0", forHTTPHeaderField: "User-Agent")
        let sem = DispatchSemaphore(value: 0)
        var body = ""
        URLSession.shared.dataTask(with: req) { data, _, _ in
            if let data { body = String(data: data.prefix(400_000), encoding: .utf8) ?? "" }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 10)

        func meta(_ keys: [String]) -> String? {
            for key in keys {
                for pattern in ["<meta[^>]+(?:property|name)=[\"']\(key)[\"'][^>]+content=[\"']([^\"']+)",
                                "<meta[^>]+content=[\"']([^\"']+)[\"'][^>]+(?:property|name)=[\"']\(key)"] {
                    if let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
                       let m = re.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
                       let r = Range(m.range(at: 1), in: body) {
                        return String(body[r])
                    }
                }
            }
            return nil
        }
        var title = meta(["og:title", "twitter:title"])
        if title == nil, let re = try? NSRegularExpression(pattern: "<title[^>]*>([^<]+)", options: [.caseInsensitive]),
           let m = re.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
           let r = Range(m.range(at: 1), in: body) { title = String(body[r]) }

        func clean(_ s: String?) -> String {
            (s ?? "").replacingOccurrences(of: "&amp;", with: "&")
                     .replacingOccurrences(of: "&#39;", with: "'")
                     .replacingOccurrences(of: "&quot;", with: "\"")
                     .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return ["title": clean(title).isEmpty ? (url.host ?? raw(url)) : clean(title),
                "description": clean(meta(["og:description", "description", "twitter:description"])),
                "host": url.host ?? "",
                "url": url.absoluteString]
    }

    func raw(_ u: URL) -> String { u.absoluteString }

    func safeName(_ s: String) -> String {
        let cleaned = s.replacingOccurrences(of: "/", with: "-")
                       .replacingOccurrences(of: ":", with: "-")
                       .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "Untitled" : String(cleaned.prefix(80))
    }

    func unique(_ url: URL) -> URL {
        var target = url, n = 2
        let ext = url.pathExtension
        let base = url.deletingPathExtension().lastPathComponent
        let dir = url.deletingLastPathComponent()
        while FileManager.default.fileExists(atPath: target.path) {
            let name = ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)"
            target = dir.appendingPathComponent(name, isDirectory: true)
            n += 1
        }
        return target
    }

    // ---------------------------------------------------------------- external writes
    //
    // An agent appending to history.jsonl should show up in the running app.

    func watch(_ boardPath: String?) {
        watcher?.cancel(); watcher = nil
        if watchedFD >= 0 { close(watchedFD); watchedFD = -1 }
        guard let boardPath, let url = Lib.inside(boardPath) else { return }
        let file = url.appendingPathComponent("history.jsonl").path
        let fd = open(file, O_EVTONLY)
        guard fd >= 0 else { Lib.log("watch: could not open \(file)"); return }
        Lib.log("watching \(file)")
        watchedFD = fd
        watchedPath = file
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: [.write, .extend], queue: .main)
        src.setEventHandler { [weak self] in
            Lib.log("watcher fired")
            self?.web.evaluateJavaScript("window.Atlas && Atlas.externalChange ? (Atlas.externalChange(), 1) : 0") { v, err in
                if let err { Lib.log("externalChange failed to start: \(err)") }
                else if (v as? Int) == 0 { Lib.log("externalChange missing on page") }
            }
        }
        src.setCancelHandler { [weak self] in
            if let d = self?.watchedFD, d >= 0 { close(d) }
            self?.watchedFD = -1
        }
        src.resume()
        watcher = src
    }

    // ---------------------------------------------------------------- menu

    @objc func reloadPage(_ s: Any?) { loadPage() }
    @objc func revealLibrary(_ s: Any?) { NSWorkspace.shared.activateFileViewerSelecting([Lib.root]) }
    @objc func send(_ item: NSMenuItem) {
        let cmd = (item.representedObject as? String) ?? ""
        web.evaluateJavaScript("window.Atlas && Atlas.menu(\(jsLiteral(cmd)))")
    }

    func item(_ title: String, _ key: String, _ tag: String,
              _ mods: NSEvent.ModifierFlags? = nil) -> NSMenuItem {
        let m = NSMenuItem(title: title, action: #selector(send(_:)), keyEquivalent: key)
        m.target = self
        m.representedObject = tag
        if let mods { m.keyEquivalentModifierMask = mods }
        return m
    }

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem(); let app = NSMenu()
        app.addItem(withTitle: "About Atlas", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Atlas", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Atlas", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = app; main.addItem(appItem)

        let fileItem = NSMenuItem(); let file = NSMenu(title: "File")
        file.addItem(item("New Board", "n", "newBoard"))
        file.addItem(item("New Folder", "n", "newFolder", [.command, .shift]))
        file.addItem(.separator())
        file.addItem(item("Library", "l", "library", [.command, .shift]))
        file.addItem(.separator())
        let reload = NSMenuItem(title: "Reload", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        reload.target = self; file.addItem(reload)
        let reveal = NSMenuItem(title: "Show Library in Finder", action: #selector(revealLibrary(_:)), keyEquivalent: "")
        reveal.target = self; file.addItem(reveal)
        fileItem.submenu = file; main.addItem(fileItem)

        let editItem = NSMenuItem(); let edit = NSMenu(title: "Edit")
        edit.addItem(item("Undo", "z", "undo"))
        edit.addItem(item("Redo", "z", "redo", [.command, .shift]))
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: Selector(("cut:")), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: Selector(("copy:")), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: Selector(("paste:")), keyEquivalent: "v")
        edit.addItem(.separator())
        edit.addItem(item("Delete Selection", "\u{8}", "delete"))
        editItem.submenu = edit; main.addItem(editItem)

        let cardItem = NSMenuItem(); let card = NSMenu(title: "Card")
        card.addItem(item("New Card", "\r", "newCard"))
        card.addItem(item("Duplicate Card", "d", "duplicate"))
        card.addItem(.separator())
        card.addItem(item("Tidy Board", "t", "tidy", [.command, .shift]))
        // Not shift-command-L: that is Library, and the menu takes the key
        // before the web view ever sees it, so a second binding there is dead.
        card.addItem(item("Layout Along Arrows", "l", "toggleFlow", [.command, .option]))
        cardItem.submenu = card; main.addItem(cardItem)

        let viewItem = NSMenuItem(); let view = NSMenu(title: "View")
        view.addItem(item("Zoom In", "=", "zoomIn"))
        view.addItem(item("Zoom Out", "-", "zoomOut"))
        view.addItem(item("Actual Size", "1", "zoom100"))
        view.addItem(item("Fit Board", "0", "fit"))
        view.addItem(.separator())
        view.addItem(item("Toggle Sidebar", "\\", "toggleSide"))
        view.addItem(.separator())
        view.addItem(item("Present", "p", "present", [.command, .shift]))
        viewItem.submenu = view; main.addItem(viewItem)

        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let shell = Shell()
app.delegate = shell
app.setActivationPolicy(.regular)
app.run()
