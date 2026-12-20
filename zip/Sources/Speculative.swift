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
    case .switchChromeTab(let q): return "Pre-switched → \(q)"
    case .openURL(let u): return "Pre-opened → \(u)"
    case .switchApp(let a): return "Pre-focused → \(a)"
    }
  }
}

struct SpeculativeCheckpoint {
  let intent: SpeculativeIntent
  let sourcePrompt: String
  var previousAppPID: pid_t?
  var previousChromeWindow: Int?
  var previousChromeTabIndex: Int?
  var openedChromeTabID: String?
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
    engine: Engine,
    previousAppPID: pid_t?,
    onStatus: @escaping @MainActor (String) -> Void
  ) {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let deleted = lastPromptLength - trimmed.count
    lastPromptLength = trimmed.count

    guard enabled else {
      if checkpoint != nil {
        Task { await rollback(engine: engine, onStatus: onStatus) }
      }
      return
    }

    let nextIntent = SpeculativePlanner.analyze(trimmed)

    // Rollback immediately if user deleted significantly, cleared, or pivoted intent!
    if let active = checkpoint {
      if trimmed.isEmpty || deleted >= 3 || (nextIntent != nil && nextIntent != active.intent) {
        debounceTask?.cancel()
        Task { await rollback(engine: engine, onStatus: onStatus) }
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
        intent: intent, sourcePrompt: trimmed, engine: engine, previousAppPID: previousAppPID,
        onStatus: onStatus)
    }
  }

  private func execute(
    intent: SpeculativeIntent,
    sourcePrompt: String,
    engine: Engine,
    previousAppPID: pid_t?,
    onStatus: @escaping @MainActor (String) -> Void
  ) async {
    var cp = SpeculativeCheckpoint(
      intent: intent, sourcePrompt: sourcePrompt, previousAppPID: previousAppPID)
    do {
      switch intent {
      case .switchChromeTab(let query):
        if let raw = try await engine.chrome(
          "switch_tab", args: ["query": query, "read": false, "focus": true]) as? Packet
        {
          cp.previousChromeWindow = raw["window"] as? Int
          cp.previousChromeTabIndex = raw["previousIndex"] as? Int
          checkpoint = cp
          onStatus(intent.badge + " · ⌫ undo")
        }
      case .openURL(let url):
        // Check if an open tab already matches this host before opening a new one
        if let tabs = try? await engine.chrome("list_tabs") as? [Packet],
          let host = URL(string: url)?.host?.replacingOccurrences(of: "www.", with: "")
        {
          if let active = tabs.first(where: { ($0["active"] as? Bool) == true }) {
            cp.previousChromeWindow = active["window"] as? Int
            cp.previousChromeTabIndex = active["index"] as? Int
          }
          if let match = tabs.first(where: {
            (($0["url"] as? String) ?? "").lowercased().contains(host)
          }), let idx = match["index"] as? Int {
            _ = try await engine.chrome(
              "switch_tab",
              args: [
                "index": idx, "window": match["window"] as? Int ?? 1, "read": false, "focus": true,
              ])
            checkpoint = cp
            onStatus("Pre-switched → \(host) · ⌫ undo")
            return
          }
        }
        if let raw = try await engine.chrome(
          "open_url", args: ["url": url, "read": false, "wait_ms": 0, "focus": true]) as? Packet
        {
          if let i = raw["id"] as? Int {
            cp.openedChromeTabID = String(i)
          } else if let s = raw["id"] as? String {
            cp.openedChromeTabID = s
          }
          checkpoint = cp
          onStatus(intent.badge + " · ⌫ undo")
        }
      case .switchApp(let name):
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = ["-a", name]
        try proc.run()
        checkpoint = cp
        onStatus(intent.badge + " · ⌫ undo")
      }
    } catch {
      // Speculative failures are silent — full agent handles it on submit.
    }
  }

  func promote() {
    debounceTask?.cancel()
    debounceTask = nil
    checkpoint = nil
  }

  func rollback(engine: Engine, onStatus: @escaping @MainActor (String) -> Void) async {
    debounceTask?.cancel()
    debounceTask = nil
    guard let cp = checkpoint else { return }
    checkpoint = nil
    do {
      if let tabID = cp.openedChromeTabID {
        _ = try? await engine.chrome("close_tab", args: ["tabId": tabID])
      }
      if let prevIdx = cp.previousChromeTabIndex {
        _ = try? await engine.chrome(
          "switch_tab",
          args: [
            "index": prevIdx, "window": cp.previousChromeWindow ?? 1, "read": false, "focus": true,
          ])
      }
      if let pid = cp.previousAppPID, pid != ProcessInfo.processInfo.processIdentifier {
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
      }
    }
    onStatus("")
  }
}
