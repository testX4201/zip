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
  static let transcribeModel = "gemini-transcribe-live-1"
  static let ttsModel = "gemini-3.8-flash-lite-tts"
  static let voices = ["Kore", "Puck", "Aoede", "Charon", "Fenrir", "Orus"]
  static let endpoint = URL(
    string: "wss://generativelanguage.googleapis.com/ws/"
      + "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")!

  static func validVoice(_ voice: String) -> String {
    let trimmed = voice.trimmingCharacters(in: .whitespacesAndNewlines)
    return voices.first { $0.caseInsensitiveCompare(trimmed) == .orderedSame } ?? "Kore"
  }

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

  private static let ttsSession: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.urlCache = nil
    c.httpCookieStorage = nil
    c.urlCredentialStorage = nil
    c.timeoutIntervalForRequest = 20
    c.timeoutIntervalForResource = 120
    return URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
  }()

  static func transcribeSetup(mode: String = "SMART", vocabulary: [String] = []) -> Packet {
    let normalizedMode =
      mode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "STANDARD"
      ? "STANDARD" : "SMART"
    var seen = Set<String>()
    var cleanVocab: [String] = []
    for raw in vocabulary {
      let item = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !item.isEmpty, KeyOwner.of(item) == nil, !KeyOwner.appears(in: item) else { continue }
      let short = String(item.prefix(48))
      let folded = short.lowercased()
      if seen.insert(folded).inserted {
        cleanVocab.append(short)
        if cleanVocab.count >= 40 { break }
      }
    }
    var transcription: Packet = [
      "languageCodes": [String](),
      "mode": normalizedMode,
    ]
    if !cleanVocab.isEmpty {
      transcription["customVocabulary"] = cleanVocab
    }
    return [
      "setup": [
        "model": "models/" + transcribeModel,
        "generationConfig": ["responseModalities": ["TEXT"]],
        "inputAudioTranscription": transcription,
      ] as Packet
    ]
  }

  static func ttsRequest(
    text: String, voice: String = "Kore", style: String? = nil, key: String, streaming: Bool = true
  ) throws -> URLRequest {
    let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard KeyOwner.of(secret) != .fireworks else { throw Failure.fireworks }
    guard !secret.isEmpty,
      secret.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) })
    else { throw Failure.rejected }
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw Failure.other("Nothing to speak.")
    }
    let suffix = streaming ? ":streamGenerateContent?alt=sse" : ":generateContent"
    guard
      let url = URL(
        string: "https://generativelanguage.googleapis.com/v1beta/models/" + ttsModel + suffix)
    else { throw Failure.unavailable }

    var part: Packet = ["text": text]
    if let cleanStyle = style?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanStyle.isEmpty
    {
      part["speechMetadata"] = ["style": cleanStyle]
    }
    let body: Packet = [
      "contents": [
        ["role": "user", "parts": [part]] as Packet
      ],
      "generationConfig": [
        "responseModalities": ["AUDIO"],
        "speechConfig": [
          "voiceConfig": [
            "prebuiltVoiceConfig": ["voiceName": validVoice(voice)]
          ] as Packet
        ] as Packet,
      ] as Packet,
    ]
    var request = URLRequest(url: url, timeoutInterval: 20)
    request.httpMethod = "POST"
    // In a header, so the key never becomes part of an address or body.
    request.setValue(secret, forHTTPHeaderField: "x-goog-api-key")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if streaming {
      request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    return request
  }

  static func streamTTS(
    text: String, voice: String = "Kore", style: String? = nil, key: String,
    onPCM: @escaping @Sendable (Data) -> Void
  ) async throws {
    try Task.checkCancellation()
    let request = try ttsRequest(text: text, voice: voice, style: style, key: key, streaming: true)
    let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
    let (bytes, response): (URLSession.AsyncBytes, URLResponse)
    do {
      (bytes, response) = try await ttsSession.bytes(for: request)
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      if (error as? URLError)?.code == .cancelled { throw CancellationError() }
      throw (error as? URLError)?.code == .timedOut ? Failure.silent : Failure.offline
    }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200 else {
      var errData = Data()
      do {
        for try await byte in bytes {
          errData.append(byte)
          if errData.count >= 4096 { break }
        }
      } catch {}
      let rawText: String
      if let obj = try? JSONSerialization.jsonObject(with: errData) as? Packet,
        let err = obj["error"] as? Packet,
        let msg = err["message"] as? String
      {
        rawText = msg
      } else {
        rawText = String(decoding: errData, as: UTF8.self)
      }
      let safeReason = rawText.replacingOccurrences(of: secret, with: "…")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if !safeReason.isEmpty { throw failure(safeReason) }
      switch status {
      case 401: throw Failure.rejected
      case 403: throw Failure.blocked
      case 404: throw Failure.unavailable
      case 429: throw Failure.limited
      default: throw Failure.other("HTTP \(status)")
      }
    }

    var receivedAudio = false
    var pendingPayload = ""
    func consumeJSON(_ payload: String) throws -> Bool {
      guard let data = payload.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? Packet
      else { return false }
      if let err = obj["error"] as? Packet {
        let msg = (err["message"] as? String ?? "").replacingOccurrences(of: secret, with: "…")
        throw failure(msg)
      }
      if let candidates = obj["candidates"] as? [Packet] {
        for candidate in candidates {
          guard let content = candidate["content"] as? Packet,
            let parts = content["parts"] as? [Packet]
          else { continue }
          for part in parts {
            guard let inline = part["inlineData"] as? Packet,
              let b64 = inline["data"] as? String,
              let raw = Data(base64Encoded: b64),
              !raw.isEmpty
            else { continue }
            let pcm = stripWAVHeaderIfPresent(raw)
            if !pcm.isEmpty {
              receivedAudio = true
              onPCM(pcm)
            }
          }
        }
      }
      return true
    }

    do {
      for try await line in bytes.lines {
        try Task.checkCancellation()
        guard line.hasPrefix("data:") else { continue }
        let chunk = line.dropFirst(5).trimmingCharacters(in: .whitespacesAndNewlines)
        if chunk.isEmpty || chunk == "[DONE]" { continue }
        if pendingPayload.isEmpty {
          if !(try consumeJSON(chunk)) {
            pendingPayload = chunk
          }
        } else {
          pendingPayload += "\n" + chunk
          if try consumeJSON(pendingPayload) {
            pendingPayload = ""
          }
        }
      }
    } catch let problem as Failure {
      throw problem
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      if (error as? URLError)?.code == .cancelled { throw CancellationError() }
      try Task.checkCancellation()
      if !receivedAudio {
        throw (error as? URLError)?.code == .timedOut ? Failure.silent : Failure.offline
      }
    }
    try Task.checkCancellation()
    if !pendingPayload.isEmpty {
      _ = try? consumeJSON(pendingPayload)
    }
    if !receivedAudio {
      throw Failure.silent
    }
  }

  private static func stripWAVHeaderIfPresent(_ data: Data) -> Data {
    guard data.count >= 44 else { return data }
    let bytes = [UInt8](data.prefix(12))
    // Check "RIFF" ... "WAVE"
    guard bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
      bytes[8] == 0x57, bytes[9] == 0x41, bytes[10] == 0x56, bytes[11] == 0x45
    else { return data }
    var offset = 12
    while offset + 8 <= data.count {
      let id = data.subdata(in: offset..<(offset + 4))
      let size = data.withUnsafeBytes { raw -> Int in
        Int(UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: offset + 4, as: UInt32.self)))
      }
      if id == Data([0x64, 0x61, 0x74, 0x61]) {  // "data"
        let start = offset + 8
        return start < data.count ? data.subdata(in: start..<data.count) : Data()
      }
      offset += 8 + size + (size % 2)
    }
    return data.subdata(in: 44..<data.count)
  }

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
