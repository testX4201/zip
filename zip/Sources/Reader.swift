import AppKit
import PDFKit
import WebKit

/// Reads the web out of sight with a real browser engine. Search engines answer plain requests
/// from a program with unrelated pages, and many sites send an empty shell that needs scripts.
/// Nothing is kept: no cookies, no history, no pictures, no sound.
@MainActor final class WebReader: NSObject, WKNavigationDelegate, WKUIDelegate {
  static let shared = WebReader()
  private var idle: [WKWebView] = []
  private var busy = 0
  private var rules: WKContentRuleList?
  private var cleanup: Task<Void, Never>?

  private func makeView() -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.applicationNameForUserAgent = "Version/26.0 Safari/605.1.15"
    config.mediaTypesRequiringUserActionForPlayback = .all
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    if let rules { config.userContentController.add(rules) }
    let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1180, height: 1400), configuration: config)
    view.navigationDelegate = self
    view.uiDelegate = self
    return view
  }
  /// Starting the engine takes about half a second, so do it while the person is typing.
  func prepare() {
    guard idle.isEmpty, busy == 0, Bundle.main.bundleIdentifier != "dev.zip.test" else { return }
    Task {
      await loadRules()
      guard idle.isEmpty, busy == 0 else { return }
      let view = makeView()
      view.loadHTMLString("<title>Zip</title>", baseURL: nil)
      give(view)
    }
  }
  private func loadRules() async {
    guard rules == nil else { return }
    rules = try? await WKContentRuleListStore.default().compileContentRuleList(
      forIdentifier: "text-only",
      encodedContentRuleList:
        #"[{"trigger":{"url-filter":".*","resource-type":["image","media","font","popup"]},"action":{"type":"block"}}]"#
    )
  }
  private func take() async -> WKWebView {
    await loadRules()
    cleanup?.cancel()
    busy += 1
    return idle.popLast() ?? makeView()
  }
  private func give(_ view: WKWebView, used: Bool = false) {
    if used { busy -= 1 }
    view.stopLoading()
    // One warm engine is worth its memory for a while. More are not.
    if idle.isEmpty { idle.append(view) }
    cleanup?.cancel()
    cleanup = Task { [weak self] in
      try? await Task.sleep(for: .seconds(240))
      if !Task.isCancelled { self?.idle.removeAll() }
    }
  }
  nonisolated static func isPublic(_ url: URL) -> Bool {
    guard ["http", "https"].contains(url.scheme ?? ""), let host = url.host?.lowercased() else {
      return false
    }
    // Pages must not use Zip to reach this Mac or the home network.
    if host == "localhost" || host.hasSuffix(".local") || host.hasSuffix(".internal") { return false }
    if host.contains(":") { return false }
    let parts = host.split(separator: ".").compactMap { Int($0) }
    if parts.count == 4 {
      if [0, 10, 127].contains(parts[0]) || parts[0] >= 224 { return false }
      if parts[0] == 169 && parts[1] == 254 || parts[0] == 192 && parts[1] == 168 { return false }
      if parts[0] == 172 && (16...31).contains(parts[1]) { return false }
    }
    return true
  }

  /// Loads a page and polls `script` until it returns text or time runs out.
  private func ask(_ url: URL, in view: WKWebView, until seconds: Double, _ script: String) async
    -> String?
  {
    let began = ProcessInfo.processInfo.systemUptime
    _ = try? await view.evaluateJavaScript("window.__zipOld = 1; 0")
    view.load(URLRequest(url: url, timeoutInterval: seconds))
    let probe = "window.__zipOld ? '' : String((() => { \(script) })() || '')"
    while ProcessInfo.processInfo.systemUptime - began < seconds, !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(25))
      if let text = try? await view.evaluateJavaScript(probe) as? String, !text.isEmpty { return text }
    }
    return nil
  }
  private static let duck = """
    const rows = [...document.querySelectorAll('a.result-link')];
    if (!rows.length) return document.readyState === 'complete' && document.body ? '[]' : '';
    if (document.readyState === 'loading') return '';
    return JSON.stringify(rows.map((a) => {
      let row = a.closest('tr'), snippet = '';
      for (let i = 0; i < 2 && row; i++) {
        row = row.nextElementSibling;
        const cell = row && row.querySelector('.result-snippet');
        if (cell) { snippet = cell.innerText; break; }
      }
      return { title: a.innerText.trim(), url: a.href, snippet: snippet.trim(), ad: !!a.closest('.result-sponsored') };
    }));
    """
  private static let google = """
    const rows = [...document.querySelectorAll('a h3')];
    if (!rows.length) return document.readyState === 'complete' ? '[]' : '';
    if (document.readyState === 'loading') return '';
    return JSON.stringify(rows.map((h) => {
      const a = h.closest('a');
      const box = a.closest('[data-hveid]') || a.parentElement;
      const shown = box.querySelector('cite');
      return { title: h.innerText.trim(), url: a.href, shown: shown ? shown.innerText.trim() : '',
        snippet: box.innerText.split('\\n').filter((l) => l.length > 60).join(' ') };
    }));
    """
  func search(_ query: String, limit: Int) async -> [Packet] {
    guard let q = query.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return [] }
    let view = await take()
    defer { give(view, used: true) }
    for (address, script, seconds) in [
      ("https://lite.duckduckgo.com/lite/?q=", Self.duck, 3.5),
      ("https://www.google.com/search?udm=14&hl=en&q=", Self.google, 3.5),
    ] {
      guard !Task.isCancelled, let url = URL(string: address + q),
        let text = await ask(url, in: view, until: seconds, script),
        let rows = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [Packet]
      else { continue }
      var seen = Set<String>()
      let found = rows.compactMap { row -> Packet? in
        guard row["ad"] as? Bool != true, let title = row["title"] as? String, !title.isEmpty,
          let link = row["url"] as? String, link.hasPrefix("http"),
          !link.contains("duckduckgo.com/y.js"), seen.insert(link).inserted
        else { return nil }
        var out: Packet = ["title": String(title.prefix(140)), "url": link]
        if let shown = row["shown"] as? String, !shown.isEmpty { out["shown"] = shown }
        if let snippet = row["snippet"] as? String, !snippet.isEmpty {
          out["snippet"] = String(snippet.prefix(320))
        }
        return out
      }
      if !found.isEmpty { return Array(found.prefix(limit)) }
    }
    return []
  }
  /// The readable text of a page after its scripts ran.
  func read(_ address: String, limit: Int) async -> Packet {
    guard let url = URL(string: address), Self.isPublic(url) else {
      return ["url": address, "error": "Only public web addresses can be read."]
    }
    if url.pathExtension.lowercased() == "pdf" { return await pdf(url, hint: "", limit: limit) }
    let view = await take()
    defer { give(view, used: true) }
    let script = """
      const body = document.body;
      if (!body || document.readyState === 'loading') return '';
      const main = [...document.querySelectorAll('article,main,[role="main"]')]
        .map((e) => e.innerText || '').sort((a, b) => b.length - a.length)[0] || '';
      const text = main.length > 500 ? main : body.innerText || '';
      const size = text.length;
      const steady = window.__zipSize === size;
      window.__zipSize = size;
      window.__zipTries = (window.__zipTries || 0) + 1;
      if ((!steady || size < 200) && window.__zipTries < 60) return '';
      return JSON.stringify({ title: document.title, url: location.href, text });
      """
    guard let text = await ask(url, in: view, until: 6, script),
      let page = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? Packet
    else { return ["url": address, "error": "The page didn’t load in time."] }
    let body = (page["text"] as? String ?? "")
      .replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
      .replacingOccurrences(of: #"\s*\n\s*\n\s*"#, with: "\n", options: .regularExpression)
    return [
      "url": page["url"] as? String ?? address, "title": page["title"] as? String ?? "",
      "text": String(body.prefix(limit)),
    ]
  }
  /// Text of a PDF, from this Mac or the web. Pages that mention `hint` come first.
  func pdf(_ url: URL, hint: String, limit: Int) async -> Packet {
    let address = url.isFileURL ? url.path : url.absoluteString
    if !url.isFileURL && !Self.isPublic(url) {
      return ["url": address, "error": "Only public web addresses can be read."]
    }
    return await Task.detached(priority: .userInitiated) { () -> Packet in
      let document: PDFDocument?
      if url.isFileURL {
        document = PDFDocument(url: url)
      } else {
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        guard let (data, _) = try? await session.data(for: URLRequest(url: url, timeoutInterval: 12)),
          data.count < 60 * 1024 * 1024
        else { return ["url": address, "error": "The PDF didn’t download."] }
        document = PDFDocument(data: data)
      }
      guard let document else { return ["url": address, "error": "That isn’t a readable PDF."] }
      if document.isLocked { return ["url": address, "error": "The PDF needs a password."] }
      var first: [String] = []
      var rest: [String] = []
      var size = 0
      for n in 0..<min(document.pageCount, 400) {
        if hint.isEmpty && size > limit { break }
        guard let text = document.page(at: n)?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
          !text.isEmpty
        else { continue }
        let page = "--- Page \(n + 1) ---\n" + text
        if !hint.isEmpty && text.localizedCaseInsensitiveContains(hint) {
          first.append(page)
        } else if size <= limit {
          rest.append(page)
          size += page.count
        }
      }
      let title =
        document.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String
        ?? url.lastPathComponent
      return [
        "url": address, "title": title, "pages": document.pageCount, "matched_pages": first.count,
        "text": String((first + rest).joined(separator: "\n\n").prefix(limit)),
      ]
    }.value
  }

  func handle(_ m: Packet) async -> Packet {
    let limit = min(20000, max(200, (m["limit"] as? NSNumber)?.intValue ?? 5000))
    switch m["do"] as? String {
    case "search":
      return [
        "web": await search(
          m["query"] as? String ?? "", limit: min(12, (m["count"] as? NSNumber)?.intValue ?? 8))
      ]
    case "read":
      return await read(m["url"] as? String ?? "", limit: limit)
    case "pdf":
      let address = m["url"] as? String ?? ""
      let url = address.hasPrefix("/") ? URL(fileURLWithPath: address) : URL(string: address)
      guard let url else { return ["error": "Missing address."] }
      return await pdf(url, hint: m["hint"] as? String ?? "", limit: limit)
    default: return ["error": "Unknown request."]
    }
  }

  // MARK: Nothing opens, downloads or asks

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    let url = action.request.url
    let allowed = url.map { $0.absoluteString == "about:blank" || Self.isPublic($0) } ?? false
    decisionHandler(allowed && !action.shouldPerformDownload ? .allow : .cancel)
  }
  func webView(
    _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
  ) { decisionHandler(response.canShowMIMEType ? .allow : .cancel) }
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? { nil }
  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void
  ) { completionHandler() }
  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void
  ) { completionHandler(false) }
}
