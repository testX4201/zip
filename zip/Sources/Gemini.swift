import Foundation

/// Which service a key belongs to, worked out on this Mac from how it starts.
enum KeyOwner {
  case google, fireworks
  static func of(_ text: String) -> KeyOwner? {
    let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard key.count >= 20, !key.contains(where: \.isWhitespace) else { return nil }
    if key.hasPrefix("AIza") || key.hasPrefix("AQ.") { return .google }
    return key.hasPrefix("fw_") ? .fireworks : nil
  }
  static func appears(in text: String) -> Bool {
    text.split(whereSeparator: \.isWhitespace).contains { of(String($0)) != nil }
  }
}

/// Gemini Live 1 accepts typed messages in the middle of a conversation and says when it was
/// interrupted. The full-duplex model does neither, and steering a task needs both.
enum Gemini {
  static let model = "gemini-live-1"
  static let endpoint = URL(
    string: "wss://generativelanguage.googleapis.com/ws/"
      + "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")!

  enum Failure: Error, LocalizedError, Equatable {
    case fireworks, rejected, expired, blocked, limited, unavailable, offline, silent
    case other(String)
    var errorDescription: String? {
      switch self {
      case .fireworks: return "That’s a Fireworks key. Paste one from Google AI Studio."
      case .rejected: return "Google didn’t accept this key. Copy it again from Google AI Studio."
      case .expired: return "This key has expired. Make a new one in Google AI Studio."
      case .blocked:
        return "Google doesn’t let this key use Gemini. Check its restrictions in Google AI Studio."
      case .limited:
        return "This key has reached its limit. Check its quota and billing in Google AI Studio."
      case .unavailable: return "This key can’t use Gemini Live 1. Try one from another project."
      case .offline: return "Couldn’t reach Google. Check your connection and try again."
      case .silent: return "Google didn’t answer in time. Try again."
      case .other(let reason): return "Google ended the check: " + reason
      }
    }
  }
  /// Google says why it refused in the reason it closes the connection with.
  static func failure(_ reason: String) -> Failure {
    let r = reason.lowercased()
    func says(_ words: String...) -> Bool { words.contains { r.contains($0) } }
    if says("key expired") { return .expired }
    if says("api key not valid", "api_key_invalid") { return .rejected }
    if says("quota", "rate limit", "exhausted", "billing", "credits") { return .limited }
    if says("permission", "blocked", "disabled", "has not been used") { return .blocked }
    if says("not found", "not supported") { return .unavailable }
    return reason.isEmpty ? .silent : .other(String(reason.prefix(140)))
  }

  private static let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.urlCache = nil
    c.httpCookieStorage = nil
    c.urlCredentialStorage = nil
    c.timeoutIntervalForRequest = 10
    return URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
  }()

  static func connect(_ key: String, at url: URL = endpoint) -> URLSessionWebSocketTask {
    var request = URLRequest(url: url, timeoutInterval: 10)
    // In a header, so the key never becomes part of an address.
    request.setValue(key, forHTTPHeaderField: "x-goog-api-key")
    let socket = session.webSocketTask(with: request)
    socket.maximumMessageSize = 16 * 1024 * 1024
    socket.resume()
    return socket
  }

  /// Opens a live conversation, waits for Google to accept it and closes it again. A key can be
  /// valid and still not be allowed to do that.
  static func check(_ key: String, at url: URL = endpoint) async throws {
    guard KeyOwner.of(key) != .fireworks else { throw Failure.fireworks }
    guard key.count >= 20, key.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) })
    else { throw Failure.rejected }
    let socket = connect(key, at: url)
    let limit = Task {
      try await Task.sleep(for: .seconds(10))
      socket.cancel(with: .goingAway, reason: nil)
    }
    defer {
      limit.cancel()
      socket.cancel(with: .normalClosure, reason: nil)
    }
    try await withTaskCancellationHandler {
      do {
        let setup: Packet = [
          "setup": [
            "model": "models/" + model, "generationConfig": ["responseModalities": ["AUDIO"]],
          ] as Packet
        ]
        let body = try JSONSerialization.data(withJSONObject: setup)
        try await socket.send(.string(String(decoding: body, as: UTF8.self)))
        while true {
          let bytes: Data
          switch try await socket.receive() {
          case .data(let d): bytes = d
          case .string(let s): bytes = Data(s.utf8)
          @unknown default: continue
          }
          let reply = (try? JSONSerialization.jsonObject(with: bytes)) as? Packet
          if reply?["setupComplete"] != nil { return }
          if let problem = reply?["error"] as? Packet {
            throw failure(problem["message"] as? String ?? "")
          }
        }
      } catch let problem as Failure {
        throw problem
      } catch {
        try Task.checkCancellation()
        let reason = socket.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
        if !reason.isEmpty { throw failure(reason.replacingOccurrences(of: key, with: "…")) }
        if limit.isCancelled || socket.closeCode == .goingAway { throw Failure.silent }
        throw (error as? URLError)?.code == .timedOut ? Failure.silent : Failure.offline
      }
    } onCancel: {
      socket.cancel(with: .goingAway, reason: nil)
    }
  }
}
