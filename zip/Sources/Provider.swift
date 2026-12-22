import Foundation
import Security

/// Keys live in the macOS Keychain, one item for each service.
struct Vault {
  let account: String
  let service: String
  static let fireworks = Vault(account: "Fireworks", service: "dev.zip.mac.fireworks")
  static let gemini = Vault(account: "Gemini", service: "dev.zip.mac.gemini")
  private var base: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrAccount as String: account, kSecAttrService as String: service,
    ]
  }
  /// Looks for the item without opening it, so macOS has nothing to ask the person about.
  var isSaved: Bool { SecItemCopyMatching(base as CFDictionary, nil) == errSecSuccess }
  func store(_ key: String) -> Bool {
    let a = [kSecValueData as String: Data(key.utf8)]
    let r = SecItemUpdate(base as CFDictionary, a as CFDictionary)
    if r == errSecItemNotFound {
      var q = base.merging(a) { _, b in b }
      q[kSecAttrLabel as String] = "Zip · \(account) API key"
      return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }
    return r == errSecSuccess
  }
  func read() -> String? {
    var q = base
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let d = result as? Data
    else { return nil }
    return String(data: d, encoding: .utf8)
  }
  func forget() -> Bool {
    let r = SecItemDelete(base as CFDictionary)
    return r == errSecSuccess || r == errSecItemNotFound
  }
}

enum Problem: Error, LocalizedError {
  case http(Int)
  case empty, interrupted, malformed, invalid, badTest
  var errorDescription: String? {
    switch self {
    case .http(401): return "Fireworks rejected this key. Check the value and try again."
    case .http(402): return "Fireworks needs a funded account for this request."
    case .http(403): return "This key does not have access to the selected model."
    case .http(404): return "Model unavailable. Try a different model."
    case .http(429): return "Fireworks is rate limiting requests. Try again later."
    case .http(let s): return "Fireworks returned HTTP \(s). Check model access or try again."
    case .empty: return "No answer received. Try a shorter request."
    case .interrupted: return "The stream ended early. Nothing was applied."
    case .malformed: return "Couldn’t verify the model’s response. Try again."
    case .invalid: return "Paste a Fireworks key without spaces."
    case .badTest: return "Fireworks answered, but the sample result didn’t match."
    }
  }
}
func messageFor(_ error: Error) -> String {
  if let e = error as? Problem { return e.localizedDescription }
  if error is CancellationError || (error as? URLError)?.code == .cancelled { return "Stopped." }
  return "Couldn’t connect to Fireworks. Check your network and try again."
}
enum ThinkingMode: String, CaseIterable, Identifiable {
  case auto
  case none
  case medium
  case high
  var id: String { rawValue }
  var label: String {
    switch self {
    case .auto: return "Auto thinking"
    case .none: return "Instant (no think)"
    case .medium: return "Think"
    case .high: return "Max thinking"
    }
  }
}

enum Model: String, CaseIterable, Identifiable {
  case fast1214 = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"
  case fast = "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast"
  case flash = "accounts/fireworks/models/deepseek-v4p1-flash"
  case recent = "accounts/fireworks/models/deepseek-v4p1-flash-1214"
  case kimi = "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast"
  case qwen = "accounts/fireworks/models/qwen4-max"
  case glm = "accounts/fireworks/models/glm-5p3-flash"
  var id: String { rawValue }
  var label: String {
    switch self {
    case .fast1214: return "DeepSeek V4.1 Ultra-fast"
    case .fast: return "DeepSeek V4.1 Ultra-fast 1017"
    case .flash: return "DeepSeek V4.1 Flash"
    case .recent: return "DeepSeek V4.1 Flash 1214"
    case .kimi: return "Kimi K3.1 Pro Ultra-fast"
    case .qwen: return "Qwen4 Max"
    case .glm: return "GLM 5.3 Flash"
    }
  }
}
final class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) { completionHandler(nil) }
}
struct Reply {
  var text: String
  var first: Int
  var elapsed: Int
}
struct EventStream {
  var output = ""
  var done = false
  mutating func read(_ line: String) throws -> String? {
    guard !done, line.hasPrefix("data:") else { return nil }
    let data = line.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines)
    if data == "[DONE]" {
      done = true
      return nil
    }
    guard let j = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any],
      j["error"] == nil
    else { throw Problem.interrupted }
    guard let choice = (j["choices"] as? [[String: Any]])?.first else { return nil }
    if let reason = choice["finish_reason"] as? String {
      if reason != "stop" { throw Problem.interrupted }
      done = true
    }
    if let delta = choice["delta"] as? [String: Any], let content = delta["content"] as? String,
      !content.isEmpty
    {
      output += content
      return content
    }
    return nil
  }
  func verified() throws -> String {
    guard done else { throw Problem.interrupted }
    guard !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw Problem.empty
    }
    return output
  }
}
struct Provider {
  static let endpoint = URL(string: "https://api.fireworks.ai/inference/v1/chat/completions")!
  /// The same for every request from this Mac. Fireworks then sends them to the machine that
  /// already has Zip's instructions in memory, instead of reading them again.
  static let cacheKey: String = {
    let name = "dev.zip.cacheKey"
    if let saved = ZipPreferences.store.string(forKey: name) { return saved }
    let made = "zip-" + UUID().uuidString.lowercased()
    ZipPreferences.store.set(made, forKey: name)
    return made
  }()
  private static var lastPrewarm: TimeInterval = 0
  static let remote: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.urlCache = nil
    c.httpCookieStorage = nil
    c.urlCredentialStorage = nil
    c.httpMaximumConnectionsPerHost = 6
    c.timeoutIntervalForRequest = 35
    c.timeoutIntervalForResource = 120
    return URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
  }()
  static func prewarm() {
    let now = ProcessInfo.processInfo.systemUptime
    guard now - lastPrewarm > 30 else { return }
    lastPrewarm = now
    var req = URLRequest(url: URL(string: "https://api.fireworks.ai/")!)
    req.httpMethod = "HEAD"
    req.timeoutInterval = 2.5
    remote.dataTask(with: req) { _, _, _ in }.resume()
  }
  static func request(
    key: String, model: Model, system: String, prompt: String, image: Data?, limit: Int,
    noThinking: Bool
  ) throws -> URLRequest {
    guard key.count > 8, key.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else {
      throw Problem.invalid
    }
    var content: Any = prompt
    if let im = image {
      content =
        [
          ["type": "text", "text": prompt],
          [
            "type": "image_url",
            "image_url": ["url": "data:image/jpeg;base64," + im.base64EncodedString()],
          ],
        ] as [[String: Any]]
    }
    var req = URLRequest(url: endpoint)
    req.httpMethod = "POST"
    req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    var body: [String: Any] = [
      "model": model.rawValue, "max_tokens": limit, "stream": true, "prompt_cache_key": cacheKey,
      "messages": [["role": "system", "content": system], ["role": "user", "content": content]],
    ]
    if noThinking { body["reasoning_effort"] = "none" }
    req.httpBody = try JSONSerialization.data(withJSONObject: body)
    return req
  }
  static func ask(
    key: String, model: Model, system: String, prompt: String, image: Data? = nil, limit: Int = 900,
    session: URLSession = remote, update: @escaping @MainActor (String) -> Void = { _ in }
  ) async throws -> Reply {
    let started = ProcessInfo.processInfo.systemUptime
    func ms() -> Int { Int((ProcessInfo.processInfo.systemUptime - started) * 1000) }
    for direct in [true, false] {
      try Task.checkCancellation()
      let req = try request(
        key: key, model: model, system: system, prompt: prompt, image: image, limit: limit,
        noThinking: direct)
      let (bytes, response) = try await session.bytes(for: req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if code == 400 && direct { continue }
      guard code == 200 else { throw Problem.http(code) }
      var stream = EventStream()
      var first: Int?
      for try await line in bytes.lines {
        try Task.checkCancellation()
        if let piece = try stream.read(line) {
          if first == nil { first = ms() }
          await update(piece)
        }
        if stream.done { break }
      }
      try Task.checkCancellation()
      return Reply(text: try stream.verified(), first: first ?? ms(), elapsed: ms())
    }
    throw Problem.empty
  }
  static func classify(
    key: String, prompt: String, hasPhoto: Bool, session: URLSession = remote
  ) async -> Bool {
    guard !key.isEmpty else { return false }
    let system =
      "Route the user's macOS assistant request. Reply ONLY with 'AGENT' or 'CHAT'. "
      + "Reply AGENT if answering accurately requires ANY of: live web search, current events/news/models/benchmarks/weather, "
      + "viewing the screen/menu bar/open browser tabs/PDFs, controlling browser/apps/files/Reminders/Calendar/Slides/Docs, "
      + "running shell/code/system diagnostics, generating or editing content in an app, or anything where a plain offline LLM might refuse or guess stale facts. "
      + "Reply CHAT ONLY for self-contained general writing, brainstorming, translation, or timeless conceptual explanations that need zero live tools."
    let userText = hasPhoto ? "[Image attached]\n\(prompt)" : prompt
    var req = URLRequest(url: endpoint)
    req.httpMethod = "POST"
    req.timeoutInterval = 1.6
    req.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    let body: [String: Any] = [
      "model": Model.fast1214.rawValue,
      "max_tokens": 6,
      "temperature": 0,
      "stream": false,
      "reasoning_effort": "none",
      "messages": [
        ["role": "system", "content": system],
        ["role": "user", "content": String(userText.prefix(600))],
      ],
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: body) else { return false }
    req.httpBody = data
    do {
      let (respData, response) = try await session.data(for: req)
      guard (response as? HTTPURLResponse)?.statusCode == 200,
        let obj = try JSONSerialization.jsonObject(with: respData) as? [String: Any],
        let choices = obj["choices"] as? [[String: Any]],
        let msg = choices.first?["message"] as? [String: Any],
        let text = msg["content"] as? String
      else { return false }
      return text.trimmingCharacters(in: .whitespacesAndNewlines).uppercased().hasPrefix("AGENT")
    } catch {
      return false
    }
  }
}
