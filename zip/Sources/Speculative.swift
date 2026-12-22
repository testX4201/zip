import AppKit
import Foundation

// Confident pre-submit execution with instant reversible rollback.
// While the user types, Zip detects safe, reversible navigation/inspection
// intents (switching to a Chrome tab, opening a URL, focusing an app) and
// starts ahead of Enter — immediately reverting if the user deletes or pivots.
enum SpeculativeIntent: Equatable {
  case switchChromeTab(query: String)
  case openURL(url: String)
  case switchApp(name: String)

  var badge: String {
    switch self {
    case .switchChromeTab(let q): return "Ready: \(q)"
    case .openURL(let u): return "Ready: \(URL(string: u)?.host ?? u)"
    case .switchApp(let a): return "Ready: \(a)"
    }
  }
}

struct SpeculativeCheckpoint {
  let intent: SpeculativeIntent
  let sourcePrompt: String
  var window: String?
  var previousTab: String?
  var openedTab: String?
  var launchedApp: String?
}

enum SpeculativePlanner {
  private static let blockedVerbs: [String] = [
    "send", "delete", "remove", "pay", "buy", "purchase", "submit", "post",
    "reply", "close", "quit", "kill", "rm ", "sudo", "erase", "format", "wipe",
  ]
  private static let trailingIncomplete: Set<String> = [
    "to", "in", "on", "at", "the", "a", "an", "and", "or", "for", "with", "my",
    "of", "from", "check", "open", "go", "switch", "visit", "look", "tab", "on",
  ]
  private static let knownSites: [String: String] = [
    "youtube": "https://www.youtube.com",
    "humanbenchmark": "https://humanbenchmark.com",
    "human benchmark": "https://humanbenchmark.com",
    "gauntle": "https://gauntle.com",
    "overleaf": "https://www.overleaf.com",
    "github": "https://github.com",
    "gmail": "https://mail.google.com",
    "google": "https://www.google.com",
  ]

  /// The one tab a name clearly means. Two equally good matches are left to the model.
  static func match(_ query: String, in tabs: [Packet]) -> Packet? {
    let q = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let words = q.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    guard !words.isEmpty else { return nil }
    let scored = tabs.map { tab -> (Packet, Int) in
      let title = (tab["title"] as? String ?? "").lowercased()
      let host = (URL(string: tab["url"] as? String ?? "")?.host ?? "").lowercased()
      let label = host.split(separator: ".").map(String.init)
      if words.count == 1, label.contains(q) { return (tab, 100) }
      if title.contains(q) { return (tab, 60) }
      return (tab, words.allSatisfy { title.contains($0) || host.contains($0) } ? 40 : 0)
    }
    guard let best = scored.map(\.1).max(), best > 0 else { return nil }
    let winners = scored.filter { $0.1 == best }
    return winners.count == 1 ? winners[0].0 : nil
  }

  static func analyze(_ raw: String) -> SpeculativeIntent? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count >= 9, trimmed.count <= 140 else { return nil }
    let lower = trimmed.lowercased()
    if blockedVerbs.contains(where: { lower.contains($0) }) { return nil }
    let words = lower.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    guard words.count >= 2, let last = words.last else { return nil }
    if trailingIncomplete.contains(last) && !lower.hasSuffix(" tab") { return nil }

    // 1. Explicit URL / site open: "open youtube", "go to humanbenchmark.com", "visit gauntle.com"
    if let range = lower.range(
      of: #"^(?:open|go to|go on|visit|navigate to|load)\s+([a-z0-9.-]+\.[a-z]{2,}(?:/\S*)?)"#,
      options: .regularExpression)
    {
      let matched = String(lower[range])
      let parts = matched.split(separator: " ")
      if let host = parts.last {
        let u = host.hasPrefix("http") ? String(host) : "https://\(host)"
        return .openURL(url: u)
      }
    }

    // 2. Chrome tab check / switch: "check my discord tab", "switch to youtube", "look at overleaf tab"
    let tabPrefixes = [
      "check my ", "check the ", "check ", "switch to ", "go to my ", "look at my ", "look at ",
      "open my ", "show my ", "show me my ", "read my ",
    ]
    for prefix in tabPrefixes where lower.hasPrefix(prefix) {
      var target = String(lower.dropFirst(prefix.count))
      for suffix in [" tab", " in chrome", " on chrome", " messages", " page", " please"] {
        if target.hasSuffix(suffix) { target = String(target.dropLast(suffix.count)) }
      }
      target = target.trimmingCharacters(in: .whitespacesAndNewlines)
      if target.count >= 3, !trailingIncomplete.contains(target) {
        if ["discord", "youtube", "overleaf", "mail", "icloud", "instagram", "whatsapp",
            "github", "geogebra", "dropbox", "cocalc", "nexus", "humanbenchmark", "gauntle",
            "aistudio", "gemini", "calendar", "slack", "gmail"].contains(where: { target.contains($0) })
          || lower.contains("tab")
        {
          return .switchChromeTab(query: target)
        }
      }
    }

    // 3. Named site open: "open youtube", "go to human benchmark", "open gauntle"
    for prefix in ["open ", "go to ", "go on ", "play on "] where lower.hasPrefix(prefix) {
      let rest = String(lower.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
      for (name, url) in knownSites where rest == name || rest.hasPrefix(name + " ") {
        return .openURL(url: url)
      }
    }

    // 4. Safe macOS app switch
    for app in ["Notes", "Terminal", "Finder", "Calendar", "Calculator"] {
      if lower == "open \(app.lowercased())" || lower == "switch to \(app.lowercased())" {
        return .switchApp(name: app)
      }
    }
    return nil
  }
}

@MainActor final class SpeculativeCoordinator {
  private var debounceTask: Task<Void, Never>?
  private(set) var checkpoint: SpeculativeCheckpoint?
  private var lastPromptLength = 0

  func reset() {
    debounceTask?.cancel()
    debounceTask = nil
    checkpoint = nil
    lastPromptLength = 0
  }

  func onEdit(
    prompt: String,
    enabled: Bool,
    previousAppPID: pid_t?,
    onStatus: @escaping @MainActor (String) -> Void
  ) {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let deleted = lastPromptLength - trimmed.count
    lastPromptLength = trimmed.count

    guard enabled else {
      if checkpoint != nil {
        Task { await rollback(onStatus: onStatus) }
      }
      return
    }

    let nextIntent = SpeculativePlanner.analyze(trimmed)

    // Rollback immediately if user deleted significantly, cleared, or pivoted intent!
    if let active = checkpoint {
      if trimmed.isEmpty || deleted >= 3 || (nextIntent != nil && nextIntent != active.intent) {
        debounceTask?.cancel()
        Task { await rollback(onStatus: onStatus) }
      } else {
        return
      }
    }

    debounceTask?.cancel()
    guard let intent = nextIntent else { return }

    debounceTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(420))
      guard let self, !Task.isCancelled else { return }
      await self.execute(
        intent: intent, sourcePrompt: trimmed, previousAppPID: previousAppPID, onStatus: onStatus)
    }
  }

  private func execute(
    intent: SpeculativeIntent,
    sourcePrompt: String,
    previousAppPID: pid_t?,
    onStatus: @escaping @MainActor (String) -> Void
  ) async {
    var cp = SpeculativeCheckpoint(intent: intent, sourcePrompt: sourcePrompt)
    func ask(_ request: Packet) async -> Packet {
      await BrowserLink.handle(request, preferredPID: previousAppPID)
    }
    // Everything here happens behind the prompt. Taking the keyboard away from
    // someone who is still typing would close the panel under their hands.
    func show(_ tab: Packet, among tabs: [Packet], note: String) async {
      let current = tabs.first {
        $0["active"] as? Bool == true && $0["windowId"] as? String == tab["windowId"] as? String
      }
      guard current?["id"] as? String != tab["id"] as? String else { return }
      cp.previousTab = current?["id"] as? String
      cp.window = tab["windowId"] as? String
      // Recorded first, so an edit that lands meanwhile can always undo it.
      checkpoint = cp
      let done = await ask([
        "do": "select", "tab": tab["id"] ?? "", "windowId": tab["windowId"] ?? "", "focus": false,
      ])
      if done["error"] != nil {
        if checkpoint?.sourcePrompt == sourcePrompt { checkpoint = nil }
      } else if checkpoint?.sourcePrompt == sourcePrompt {
        onStatus(note)
      }
    }
    switch intent {
    case .switchChromeTab(let query):
      let tabs = await ask(["do": "tabs"])["tabs"] as? [Packet] ?? []
      guard !Task.isCancelled, let match = SpeculativePlanner.match(query, in: tabs) else { return }
      await show(match, among: tabs, note: intent.badge)
    case .openURL(let url):
      let tabs = await ask(["do": "tabs"])["tabs"] as? [Packet] ?? []
      guard !Task.isCancelled else { return }
      let host = URL(string: url)?.host?.replacingOccurrences(of: "www.", with: "") ?? url
      if let match = tabs.first(where: {
        (URL(string: $0["url"] as? String ?? "")?.host ?? "").hasSuffix(host)
      }) {
        await show(match, among: tabs, note: "Ready: \(host)")
        return
      }
      checkpoint = cp
      let made = await ask(["do": "open", "url": url, "focus": false])
      guard let tab = made["tab"] as? String, let window = made["windowId"] as? String else {
        if checkpoint?.sourcePrompt == sourcePrompt { checkpoint = nil }
        return
      }
      if Task.isCancelled && checkpoint == nil {
        // The person changed course while the tab was opening.
        _ = await ask(["do": "close", "tab": tab, "windowId": window])
        return
      }
      cp.openedTab = tab
      cp.window = window
      cp.previousTab =
        tabs.first {
          $0["active"] as? Bool == true && $0["windowId"] as? String == window
        }?["id"] as? String
      checkpoint = cp
      onStatus(intent.badge)
    case .switchApp(let name):
      // Launching is the slow part, so do that quietly and bring it forward on Return.
      let known = NSWorkspace.shared.runningApplications.contains { $0.localizedName == name }
      guard !known else { return }
      let proc = Process()
      proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
      proc.arguments = ["-g", "-a", name]
      guard (try? proc.run()) != nil else { return }
      cp.launchedApp = name
      checkpoint = cp
      onStatus(intent.badge)
    }
  }

  func promote() {
    debounceTask?.cancel()
    debounceTask = nil
    checkpoint = nil
  }

  func rollback(onStatus: @escaping @MainActor (String) -> Void) async {
    debounceTask?.cancel()
    debounceTask = nil
    guard let cp = checkpoint else { return }
    checkpoint = nil
    onStatus("")
    if let window = cp.window {
      if let previous = cp.previousTab {
        _ = await BrowserLink.handle(
          ["do": "select", "tab": previous, "windowId": window, "focus": false], preferredPID: nil)
      }
      if let opened = cp.openedTab {
        _ = await BrowserLink.handle(
          ["do": "close", "tab": opened, "windowId": window], preferredPID: nil)
      }
    }
    if let name = cp.launchedApp {
      NSWorkspace.shared.runningApplications.first { $0.localizedName == name }?.terminate()
    }
  }
}
