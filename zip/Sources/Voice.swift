import AVFoundation
import AppKit
import Carbon
import Speech

enum DictationEngine: String, CaseIterable, Identifiable {
  case auto
  case gemini
  case onDevice
  var id: String { rawValue }
  var label: String {
    switch self {
    case .auto: return "Auto (Gemini + Apple)"
    case .gemini: return "Gemini Live STT"
    case .onDevice: return "On-Device"
    }
  }
}

enum SoundCue {
  private static let isTestBundle = Bundle.main.bundleIdentifier == "dev.zip.test"
  @MainActor private static var startSound: NSSound?
  @MainActor private static var stopSound: NSSound?

  @MainActor static func playStart() {
    guard !isTestBundle else { return }
    if startSound == nil {
      startSound =
        NSSound(named: NSSound.Name("Tink"))
        ?? NSSound(named: NSSound.Name("Glass"))
        ?? NSSound(named: NSSound.Name("Pop"))
      startSound?.volume = 0.25
    }
    startSound?.stop()
    startSound?.play()
  }

  @MainActor static func playStop() {
    guard !isTestBundle else { return }
    if stopSound == nil {
      stopSound =
        NSSound(named: NSSound.Name("Pop"))
        ?? NSSound(named: NSSound.Name("Bottle"))
        ?? NSSound(named: NSSound.Name("Tink"))
      stopSound?.volume = 0.25
    }
    stopSound?.stop()
    stopSound?.play()
  }
}

private final class LevelMeter: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Float = 0
  private var lastReported: Float = -1
  func add(_ sample: Float) -> Float? {
    lock.lock()
    value = value * 0.58 + sample * 0.42
    let out = value
    let emit = abs(out - lastReported) > 0.015 || (out < 0.005 && lastReported > 0)
    if emit { lastReported = out }
    lock.unlock()
    return emit ? out : nil
  }
}

/// Thread-safe bridge carrying 16kHz PCM16 chunks from CoreAudio's tap thread to Gemini's WS.
/// Buffers up to ~1.6s of initial audio while the WebSocket completes its setup handshake so the
/// first syllable of speech is never clipped.
private final class VoicePCMOutlet: @unchecked Sendable {
  private let lock = NSLock()
  private var socket: URLSessionWebSocketTask?
  private var stash = Data()
  private var pendingChunks: [Data] = []
  private var waiting = 0
  private var closed = false
  private static let chunkBytes = 1280  // 40 ms @ 16 kHz Int16 mono
  private static let maxPrebufferChunks = 40  // 1.6 s

  func attach(_ next: URLSessionWebSocketTask?) {
    lock.lock()
    socket = next
    waiting = 0
    if next == nil {
      closed = true
      pendingChunks.removeAll()
      stash.removeAll()
      lock.unlock()
      return
    }
    closed = false
    let queued = pendingChunks
    pendingChunks.removeAll()
    lock.unlock()
    for part in queued {
      transmit(part)
    }
  }

  func resetForPrebuffer() {
    lock.lock()
    socket = nil
    waiting = 0
    closed = false
    stash.removeAll()
    pendingChunks.removeAll()
    lock.unlock()
  }

  func appendPCM(_ bytes: UnsafeRawPointer, count: Int) {
    guard count > 0 else { return }
    lock.lock()
    guard !closed else {
      lock.unlock()
      return
    }
    stash.append(Data(bytes: bytes, count: count))
    var ready: [Data] = []
    while stash.count >= Self.chunkBytes {
      ready.append(Data(stash.prefix(Self.chunkBytes)))
      stash.removeFirst(Self.chunkBytes)
    }
    let hasSocket = socket != nil
    if !hasSocket {
      for part in ready {
        if pendingChunks.count >= Self.maxPrebufferChunks {
          pendingChunks.removeFirst()
        }
        pendingChunks.append(part)
      }
      lock.unlock()
      return
    }
    lock.unlock()
    for part in ready {
      transmit(part)
    }
  }

  func flushRemainder() {
    lock.lock()
    let tail = stash
    stash.removeAll()
    let target = socket
    lock.unlock()
    guard target != nil, !tail.isEmpty else { return }
    // Pad to an even byte count for Int16 alignment.
    let even = tail.count % 2 == 0 ? tail : tail + Data([0])
    transmit(even)
  }

  private func transmit(_ audio: Data) {
    lock.lock()
    let target = waiting < 50 ? socket : nil
    if target != nil { waiting += 1 }
    lock.unlock()
    guard let target else { return }
    let text =
      #"{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":""#
      + audio.base64EncodedString() + #""}}}"#
    target.send(.string(text)) { [weak self] _ in
      guard let self else { return }
      self.lock.lock()
      self.waiting = max(0, self.waiting - 1)
      self.lock.unlock()
    }
  }
}

private final class AtomicFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var state = false
  var value: Bool {
    lock.lock()
    let v = state
    lock.unlock()
    return v
  }
  func mark() {
    lock.lock()
    state = true
    lock.unlock()
  }
}

@MainActor final class Voice {
  private enum ActiveBackend { case none, gemini, apple }

  private var audioEngine: AVAudioEngine?
  private var recognition: SFSpeechRecognitionTask?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var wsTask: URLSessionWebSocketTask?
  private var wsReceiveTask: Task<Void, Never>?
  private var restartTask: Task<Void, Never>?
  private var finishWaitTask: Task<Void, Never>?
  private var configObserver: NSObjectProtocol?
  private var hasTap = false
  private var token = UUID()
  private var timer: Task<Void, Never>?
  private var activeBackend = ActiveBackend.none
  private var geminiReady = false
  private var finishing = false

  private let pcmOutlet = VoicePCMOutlet()
  private let wireFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

  // Active session state (used by silence monitor, flushAndFinish, and route-change recovery)
  private var finalizedText = ""
  private var interimText = ""
  private var lastCombinedText = ""
  private var heardSpeech = false
  private var lastSpeechAt = 0.0
  private var activeOnChange: ((String) -> Void)?
  private var activeOnLevel: ((Float) -> Void)?
  private var finishCallback: ((String?) -> Void)?

  private static let trailingConnectors: Set<String> = [
    "and", "but", "or", "so", "to", "with", "for", "that", "because",
    "if", "when", "while", "about", "into", "from", "of", "in", "on", "at",
    "the", "a", "an", "my", "your", "our", "their",
  ]

  static func effectiveSilenceTimeout(base: Double, transcript: String) -> Double {
    let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return base }
    if trimmed.hasSuffix(",") || trimmed.hasSuffix("—") || trimmed.hasSuffix("-") {
      return base + 0.75
    }
    let lastWord =
      trimmed
      .split(whereSeparator: \.isWhitespace)
      .last
      .map { String($0).lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ",;:")) }
      ?? ""
    return trailingConnectors.contains(lastWord) ? base + 0.75 : base
  }

  private static func joinTranscript(_ base: String, _ piece: String) -> String {
    let left = base.trimmingCharacters(in: .whitespacesAndNewlines)
    let right = piece.trimmingCharacters(in: .whitespacesAndNewlines)
    if left.isEmpty { return right }
    if right.isEmpty { return left }
    if let first = right.first, ",.!?;:)]}'’".contains(first) {
      return left + right
    }
    return left + " " + right
  }

  private static func isMeaningfulTranscript(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count >= 2 { return true }
    return trimmed.unicodeScalars.contains { $0.value >= 0x3000 }
  }

  private static func cleanVocabulary(_ vocabulary: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for raw in vocabulary {
      let item = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !item.isEmpty, KeyOwner.of(item) == nil, !KeyOwner.appears(in: item) else { continue }
      let short = String(item.prefix(48))
      if seen.insert(short.lowercased()).inserted {
        out.append(short)
        if out.count >= 40 { break }
      }
    }
    return out
  }

  private func tearDownAudioEngine() {
    if let engine = audioEngine {
      if hasTap {
        engine.inputNode.removeTap(onBus: 0)
        hasTap = false
      }
      engine.stop()
      engine.reset()
    }
    audioEngine = nil
    hasTap = false
  }

  private func removeConfigObserver() {
    if let observer = configObserver {
      NotificationCenter.default.removeObserver(observer)
      configObserver = nil
    }
  }

  func stop() {
    token = UUID()
    finishing = false
    geminiReady = false
    activeBackend = .none
    timer?.cancel()
    timer = nil
    wsReceiveTask?.cancel()
    wsReceiveTask = nil
    restartTask?.cancel()
    restartTask = nil
    finishWaitTask?.cancel()
    finishWaitTask = nil
    removeConfigObserver()
    pcmOutlet.attach(nil)
    wsTask?.cancel(with: .normalClosure, reason: nil)
    wsTask = nil
    tearDownAudioEngine()
    request?.endAudio()
    recognition?.cancel()
    request = nil
    recognition = nil
    finalizedText = ""
    interimText = ""
    lastCombinedText = ""
    heardSpeech = false
    activeOnChange = nil
    activeOnLevel = nil
    finishCallback = nil
  }

  private func complete(with message: String?) {
    let cb = finishCallback
    stop()
    cb?(message)
  }

  /// Gracefully ends microphone capture, flushes any pending audio to Gemini or Apple Speech, and
  /// waits briefly (<= 1.8s) for the final polished transcript before invoking `finish(nil)`.
  func flushAndFinish() {
    guard finishCallback != nil else {
      stop()
      return
    }
    if finishing || activeBackend == .none {
      // Second press while already flushing, or stopped before audio started: finish immediately.
      complete(with: nil)
      return
    }
    finishing = true
    let current = token
    timer?.cancel()
    timer = nil
    restartTask?.cancel()
    restartTask = nil
    removeConfigObserver()
    activeOnLevel?(0)

    switch activeBackend {
    case .gemini:
      if geminiReady, let link = wsTask {
        pcmOutlet.flushRemainder()
        pcmOutlet.attach(nil)
        tearDownAudioEngine()
        link.send(.string(#"{"realtimeInput":{"audioStreamEnd":true}}"#)) { _ in }
        finishWaitTask = Task { @MainActor [weak self] in
          try? await Task.sleep(for: .milliseconds(1800))
          guard let self, self.token == current, self.finishing else { return }
          self.complete(with: nil)
        }
      } else {
        complete(with: nil)
      }
    case .apple:
      tearDownAudioEngine()
      if let req = request, recognition != nil {
        req.endAudio()
        finishWaitTask = Task { @MainActor [weak self] in
          try? await Task.sleep(for: .milliseconds(1800))
          guard let self, self.token == current, self.finishing else { return }
          self.complete(with: nil)
        }
      } else {
        complete(with: nil)
      }
    case .none:
      complete(with: nil)
    }
  }

  func listen(
    geminiKey: String? = nil,
    engine: DictationEngine = .auto,
    smartMode: Bool = true,
    vocabulary: [String] = [],
    silenceTimeout: Double = 1.35,
    autoStopOnSilence: Bool = true,
    onChange: @escaping (String) -> Void,
    onLevel: @escaping (Float) -> Void = { _ in },
    finish: @escaping (String?) -> Void
  ) async throws {
    stop()
    let current = token
    activeOnChange = onChange
    activeOnLevel = onLevel
    finishCallback = finish
    finalizedText = ""
    interimText = ""
    lastCombinedText = ""
    heardSpeech = false
    lastSpeechAt = ProcessInfo.processInfo.systemUptime

    let micOK = await AVCaptureDevice.requestAccess(for: .audio)
    guard current == token, !finishing else { return }
    guard micOK else {
      stop()
      throw SightError.activation
    }

    let cleanKey = geminiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let hasValidGoogleKey = !cleanKey.isEmpty && KeyOwner.of(cleanKey) != .fireworks
    let cleanVocab = Self.cleanVocabulary(vocabulary)

    if engine != .onDevice, hasValidGoogleKey {
      do {
        try await startGemini(
          key: cleanKey,
          allowFallback: engine == .auto,
          smartMode: smartMode,
          vocabulary: cleanVocab,
          silenceTimeout: silenceTimeout,
          autoStopOnSilence: autoStopOnSilence,
          mine: current
        )
        return
      } catch {
        guard current == token else { return }
        if engine == .gemini {
          stop()
          throw error
        }
        // Seamless fallback to Apple Speech when engine == .auto and Gemini failed before speech.
        tearDownAudioEngine()
        removeConfigObserver()
        pcmOutlet.attach(nil)
        wsTask?.cancel(with: .normalClosure, reason: nil)
        wsTask = nil
        wsReceiveTask?.cancel()
        wsReceiveTask = nil
      }
    } else if engine == .gemini {
      stop()
      throw Gemini.Failure.rejected
    }

    guard current == token else { return }
    try await startApple(
      smartMode: smartMode,
      vocabulary: cleanVocab,
      silenceTimeout: silenceTimeout,
      autoStopOnSilence: autoStopOnSilence,
      mine: current
    )
  }

  private func startGemini(
    key: String,
    allowFallback: Bool,
    smartMode: Bool,
    vocabulary: [String],
    silenceTimeout: Double,
    autoStopOnSilence: Bool,
    mine: UUID
  ) async throws {
    activeBackend = .gemini
    geminiReady = false
    pcmOutlet.resetForPrebuffer()
    try startGeminiAudioTap(mine: mine)

    let link = Gemini.connect(key)
    wsTask = link
    let setupPacket = Gemini.transcribeSetup(
      mode: smartMode ? "SMART" : "STANDARD", vocabulary: vocabulary)
    let setupBody = try JSONSerialization.data(withJSONObject: setupPacket)
    let setupString = String(decoding: setupBody, as: UTF8.self)

    let setupTimeout = Task {
      try? await Task.sleep(for: .milliseconds(3500))
      if !Task.isCancelled {
        link.cancel(with: .goingAway, reason: nil)
      }
    }
    defer { setupTimeout.cancel() }

    do {
      try await link.send(.string(setupString))
      var ready = false
      while !ready {
        guard token == mine else {
          link.cancel(with: .normalClosure, reason: nil)
          return
        }
        let msg = try await Self.nextSocketMessage(link)
        if msg["setupComplete"] != nil {
          ready = true
        } else if let err = msg["error"] as? Packet {
          let raw = (err["message"] as? String ?? "").replacingOccurrences(of: key, with: "…")
          throw Gemini.failure(raw)
        }
      }
    } catch let problem as Gemini.Failure {
      link.cancel(with: .normalClosure, reason: nil)
      wsTask = nil
      throw problem
    } catch {
      link.cancel(with: .normalClosure, reason: nil)
      wsTask = nil
      let reason = link.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? ""
      if !reason.isEmpty {
        throw Gemini.failure(reason.replacingOccurrences(of: key, with: "…"))
      }
      throw Gemini.Failure.offline
    }

    setupTimeout.cancel()
    guard token == mine, !finishing else {
      link.cancel(with: .normalClosure, reason: nil)
      return
    }
    geminiReady = true

    // Flush any audio captured during the setup handshake and stream live.
    pcmOutlet.attach(link)
    startSilenceMonitor(
      silenceTimeout: silenceTimeout, autoStopOnSilence: autoStopOnSilence, mine: mine)

    wsReceiveTask = Task { @MainActor [weak self] in
      guard let self else { return }
      var shortFinishTask: Task<Void, Never>?
      defer { shortFinishTask?.cancel() }
      do {
        while self.token == mine {
          let msg = try await Self.nextSocketMessage(link)
          guard self.token == mine else { return }
          if let err = msg["error"] as? Packet {
            let raw = (err["message"] as? String ?? "").replacingOccurrences(of: key, with: "…")
            throw Gemini.failure(raw)
          }
          guard let content = msg["serverContent"] as? Packet else { continue }
          var updated = false
          var gotFinalChunk = false

          if let finalPiece = (content["inputTranscription"] as? Packet)?["text"] as? String,
            !finalPiece.isEmpty
          {
            self.finalizedText = Self.joinTranscript(self.finalizedText, finalPiece)
            self.interimText = ""
            updated = true
            gotFinalChunk = true
          }
          if let interimPiece = (content["interimInputTranscription"] as? Packet)?["text"] as? String
          {
            self.interimText = interimPiece
            updated = true
          }
          if updated {
            let combined = Self.joinTranscript(self.finalizedText, self.interimText)
            if combined != self.lastCombinedText {
              if Self.isMeaningfulTranscript(combined) {
                self.heardSpeech = true
              }
              if self.heardSpeech {
                self.lastSpeechAt = ProcessInfo.processInfo.systemUptime
              }
              self.lastCombinedText = combined
              self.activeOnChange?(combined)
            }
          }

          if self.finishing {
            if content["turnComplete"] as? Bool == true {
              self.complete(with: nil)
              return
            }
            if gotFinalChunk {
              shortFinishTask?.cancel()
              shortFinishTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(320))
                guard let self, self.token == mine, self.finishing else { return }
                self.complete(with: nil)
              }
            }
          }
        }
      } catch {
        guard self.token == mine else { return }
        if self.finishing {
          self.complete(with: nil)
          return
        }
        if allowFallback && !self.heardSpeech && self.lastCombinedText.isEmpty {
          // Dropped before any speech was heard: fall back cleanly to Apple Speech.
          self.pcmOutlet.attach(nil)
          self.wsTask?.cancel(with: .normalClosure, reason: nil)
          self.wsTask = nil
          self.tearDownAudioEngine()
          self.removeConfigObserver()
          self.timer?.cancel()
          self.timer = nil
          do {
            try await self.startApple(
              smartMode: smartMode,
              vocabulary: vocabulary,
              silenceTimeout: silenceTimeout,
              autoStopOnSilence: autoStopOnSilence,
              mine: mine
            )
            return
          } catch {
            self.complete(with: "Dictation couldn’t start. Try again.")
            return
          }
        }
        self.complete(with: "Dictation stopped. You can still edit the text.")
      }
    }
  }

  private func startGeminiAudioTap(mine: UUID) throws {
    tearDownAudioEngine()
    removeConfigObserver()
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0,
      let mono = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: format.sampleRate, channels: 1,
        interleaved: false),
      let converter = AVAudioConverter(from: mono, to: wireFormat)
    else { throw SightError.unavailable }

    let meter = LevelMeter()
    let outlet = pcmOutlet
    let wire = wireFormat
    let onLevel = activeOnLevel

    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buf, _ in
      let frames = buf.frameLength
      guard frames > 0, let source = buf.floatChannelData?[0],
        let single = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: frames),
        let target = single.floatChannelData?[0]
      else { return }
      single.frameLength = frames
      let step = buf.stride
      var power: Float = 0
      for i in 0..<Int(frames) {
        let sample = source[i * step]
        target[i] = sample
        power += sample * sample
      }
      let rms = sqrt(power / Float(frames))
      if let level = meter.add(min(1, max(0, rms * 7))), let onLevel {
        Task { @MainActor in onLevel(level) }
      }
      let room = AVAudioFrameCount(Double(frames) * 16000 / mono.sampleRate) + 32
      guard let out = AVAudioPCMBuffer(pcmFormat: wire, frameCapacity: room) else { return }
      var given = false
      converter.convert(to: out, error: nil) { _, status in
        status.pointee = given ? .noDataNow : .haveData
        defer { given = true }
        return given ? nil : single
      }
      if out.frameLength > 0, let samples = out.int16ChannelData?[0] {
        outlet.appendPCM(samples, count: Int(out.frameLength) * 2)
      }
    }
    hasTap = true
    audioEngine = engine
    engine.prepare()
    try engine.start()
    observeRouteChanges(for: engine, mine: mine) { [weak self] in
      try self?.startGeminiAudioTap(mine: mine)
    }
  }

  private func startApple(
    smartMode: Bool,
    vocabulary: [String],
    silenceTimeout: Double,
    autoStopOnSilence: Bool,
    mine: UUID
  ) async throws {
    activeBackend = .apple
    guard
      let recognizer = SFSpeechRecognizer(locale: .current)
        ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    else {
      stop()
      throw SightError.unavailable
    }
    let speech = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    guard token == mine, !finishing else { return }
    guard speech == .authorized else {
      stop()
      throw SightError.activation
    }
    guard recognizer.isAvailable else {
      stop()
      throw SightError.unavailable
    }

    let req = SFSpeechAudioBufferRecognitionRequest()
    // Prefer on-device recognition when installed; fall back gracefully to Apple server-assisted
    // recognition rather than failing with SightError.unavailable.
    req.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
    req.shouldReportPartialResults = true
    req.addsPunctuation = smartMode
    if !vocabulary.isEmpty {
      req.contextualStrings = vocabulary
    }
    request = req

    try startAppleAudioTap(req: req, mine: mine)

    recognition = recognizer.recognitionTask(with: req) { [weak self] result, error in
      Task { @MainActor in
        guard let self, self.token == mine else { return }
        if let result {
          let text = result.bestTranscription.formattedString
          if text != self.lastCombinedText {
            if Self.isMeaningfulTranscript(text) {
              self.heardSpeech = true
            }
            if self.heardSpeech {
              self.lastSpeechAt = ProcessInfo.processInfo.systemUptime
            }
            self.lastCombinedText = text
            self.activeOnChange?(text)
          }
        }
        if result?.isFinal == true || error != nil {
          let msg: String? =
            (error == nil || self.finishing)
            ? nil : "Dictation stopped. You can still edit the text."
          self.complete(with: msg)
        }
      }
    }

    startSilenceMonitor(
      silenceTimeout: silenceTimeout, autoStopOnSilence: autoStopOnSilence, mine: mine)
  }

  private func startAppleAudioTap(req: SFSpeechAudioBufferRecognitionRequest, mine: UUID) throws {
    tearDownAudioEngine()
    removeConfigObserver()
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else { throw SightError.unavailable }
    let meter = LevelMeter()
    let onLevel = activeOnLevel
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buf, _ in
      req.append(buf)
      guard let channel = buf.floatChannelData?[0], buf.frameLength > 0 else { return }
      let step = buf.stride
      var total: Float = 0
      for index in 0..<Int(buf.frameLength) {
        let sample = channel[index * step]
        total += sample * sample
      }
      let rms = sqrt(total / Float(buf.frameLength))
      if let level = meter.add(min(1, max(0, rms * 7))), let onLevel {
        Task { @MainActor in onLevel(level) }
      }
    }
    hasTap = true
    audioEngine = engine
    engine.prepare()
    try engine.start()
    observeRouteChanges(for: engine, mine: mine) { [weak self] in
      guard let self, let activeReq = self.request else { return }
      try self.startAppleAudioTap(req: activeReq, mine: mine)
    }
  }

  private func observeRouteChanges(
    for engine: AVAudioEngine, mine: UUID, restart: @escaping @MainActor () throws -> Void
  ) {
    removeConfigObserver()
    configObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.token == mine, !self.finishing else { return }
        self.restartTask?.cancel()
        self.restartTask = Task { @MainActor [weak self] in
          for delayMs in [150, 300, 600] {
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard let self, !Task.isCancelled, self.token == mine, !self.finishing else { return }
            if self.audioEngine?.isRunning == true { return }
            do {
              try restart()
              return
            } catch {
              continue
            }
          }
          guard let self, !Task.isCancelled, self.token == mine, !self.finishing else { return }
          if self.audioEngine?.isRunning != true {
            self.complete(with: "Microphone changed and stopped. You can still edit the text.")
          }
        }
      }
    }
  }

  private func startSilenceMonitor(
    silenceTimeout: Double, autoStopOnSilence: Bool, mine: UUID
  ) {
    timer?.cancel()
    let maxTicks = autoStopOnSilence ? 400 : 1200  // 60s auto-stop cap, 180s manual cap
    timer = Task { @MainActor [weak self] in
      for _ in 0..<maxTicks {
        try? await Task.sleep(for: .milliseconds(150))
        guard let self, self.token == mine, !Task.isCancelled, !self.finishing else { return }
        if autoStopOnSilence && self.heardSpeech {
          let wait = Self.effectiveSilenceTimeout(
            base: silenceTimeout, transcript: self.lastCombinedText)
          if ProcessInfo.processInfo.systemUptime - self.lastSpeechAt >= wait {
            self.flushAndFinish()
            return
          }
        }
      }
      if let self, self.token == mine, !self.finishing {
        self.flushAndFinish()
      }
    }
  }

  private static func nextSocketMessage(_ link: URLSessionWebSocketTask) async throws -> Packet {
    let bytes: Data
    switch try await link.receive() {
    case .data(let d): bytes = d
    case .string(let s): bytes = Data(s.utf8)
    @unknown default: return [:]
    }
    return (try? JSONSerialization.jsonObject(with: bytes)) as? Packet ?? [:]
  }
}

extension Notification.Name {
  static let zipShortcut = Notification.Name("dev.zip.openbar")
  static let zipEmergencyStop = Notification.Name("dev.zip.emergencystop")
  static let zipDictate = Notification.Name("dev.zip.dictate")
  static let zipTalk = Notification.Name("dev.zip.talk")
}

/// Lightweight dedicated 24kHz PCM16 player for streaming Gemini TTS replies.
private final class TTSAudioPlayer: @unchecked Sendable {
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let speech = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
  private let lock = NSLock()
  private var started = false
  private var stopped = false
  private var streamEnded = false
  private var queued = 0
  private var round = 0
  private var oddByte: UInt8?
  private var onDrain: (@Sendable () -> Void)?

  private func ensureStartedLocked() throws {
    guard !started, !stopped else { return }
    let outFormat = engine.outputNode.outputFormat(forBus: 0)
    let outChannels = max(1, min(2, Int(outFormat.channelCount)))
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: speech)
    if outFormat.sampleRate > 0 && outFormat.channelCount > 0,
      let mixerOut = AVAudioFormat(
        standardFormatWithSampleRate: outFormat.sampleRate,
        channels: AVAudioChannelCount(outChannels))
    {
      engine.connect(engine.mainMixerNode, to: engine.outputNode, format: mixerOut)
    } else {
      engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)
    }
    engine.prepare()
    try engine.start()
    player.play()
    started = true
  }

  func enqueue(_ pcm: Data) throws {
    lock.lock()
    if stopped {
      lock.unlock()
      return
    }
    var bytes = Data()
    if let carry = oddByte {
      bytes.append(carry)
      oddByte = nil
    }
    bytes.append(pcm)
    if bytes.count % 2 == 1 {
      oddByte = bytes.removeLast()
    }
    let count = bytes.count / 2
    guard count > 0 else {
      lock.unlock()
      return
    }
    do {
      try ensureStartedLocked()
    } catch {
      lock.unlock()
      throw error
    }
    guard engine.isRunning,
      let buffer = AVAudioPCMBuffer(pcmFormat: speech, frameCapacity: AVAudioFrameCount(count)),
      let out = buffer.floatChannelData?[0]
    else {
      lock.unlock()
      return
    }
    buffer.frameLength = AVAudioFrameCount(count)
    bytes.withUnsafeBytes { raw in
      for i in 0..<count {
        out[i] =
          Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
          / 32768
      }
    }
    queued += 1
    let mine = round
    lock.unlock()

    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      self.lock.lock()
      if self.round == mine { self.queued = max(0, self.queued - 1) }
      let drain = (self.round == mine && self.streamEnded && self.queued == 0) ? self.onDrain : nil
      if drain != nil { self.onDrain = nil }
      self.lock.unlock()
      drain?()
    }
  }

  func markFinished(_ onComplete: @escaping @Sendable () -> Void) {
    lock.lock()
    streamEnded = true
    let doneNow = stopped || queued == 0
    if !doneNow {
      onDrain = onComplete
    }
    lock.unlock()
    if doneNow { onComplete() }
  }

  func stop() {
    lock.lock()
    stopped = true
    round += 1
    queued = 0
    oddByte = nil
    onDrain = nil
    let wasStarted = started
    started = false
    lock.unlock()
    if wasStarted {
      player.stop()
      engine.stop()
      engine.reset()
    }
  }
}

@MainActor final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private var ttsTask: Task<Void, Never>?
  private var audioPlayer: TTSAudioPlayer?
  private var speakToken = UUID()

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  static func sanitizeForSpeech(_ text: String) -> String {
    var s = text.replacingOccurrences(of: "\r\n", with: "\n")
    // 1. Strip fenced code blocks (```...``` and ~~~...~~~).
    s = s.replacingOccurrences(of: #"(?s)```.*?```"#, with: " ", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(?s)~~~.*?~~~"#, with: " ", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(?s)```.*$"#, with: " ", options: .regularExpression)
    // 2. Markdown images ![alt](url) -> alt, then links [label](url) -> label.
    s = s.replacingOccurrences(
      of: #"!\[([^\]]*)\]\([^)\s]+(?:\s+"[^"]*")?\)"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(
      of: #"\[([^\]]+)\]\([^)\s]+(?:\s+"[^"]*")?\)"#, with: "$1", options: .regularExpression)
    // 3. Shorten raw http(s)://domain.com/long/path -> domain.com (preserving trailing punctuation).
    if let urlRegex = try? NSRegularExpression(pattern: #"https?://[^\s<>)\]]+"#) {
      let ns = s as NSString
      let matches = urlRegex.matches(in: s, range: NSRange(location: 0, length: ns.length))
      for match in matches.reversed() {
        let token = ns.substring(with: match.range)
        var core = token
        var trailing = ""
        while let last = core.last, ".,;:!?".contains(last) {
          trailing.insert(core.removeLast(), at: trailing.startIndex)
        }
        let host: String
        if let parsedHost = URL(string: core)?.host, !parsedHost.isEmpty {
          host = parsedHost.hasPrefix("www.") ? String(parsedHost.dropFirst(4)) : parsedHost
        } else {
          let stripped = core.replacingOccurrences(
            of: #"^https?://(www\.)?"#, with: "", options: .regularExpression)
          host = stripped.split(separator: "/").first.map(String.init) ?? stripped
        }
        let replacement = host + trailing
        if let range = Range(match.range, in: s) {
          s.replaceSubrange(range, with: replacement)
        }
      }
    }
    // 4. Strip markdown headings, blockquotes, horizontal rules, and list bullets.
    s = s.replacingOccurrences(of: #"(?m)^\s{0,3}#{1,6}\s+"#, with: "", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(?m)^\s{0,3}>\s?"#, with: "", options: .regularExpression)
    s = s.replacingOccurrences(
      of: #"(?m)^\s*([-*_])\s*\1\s*\1[\s\1]*$"#, with: " ", options: .regularExpression)
    s = s.replacingOccurrences(of: #"(?m)^\s*[-*+•]\s+"#, with: "", options: .regularExpression)
    // 5. Strip inline backticks, bold, italic, and strikethrough (preserving snake_case identifiers).
    s = s.replacingOccurrences(of: "`", with: "")
    s = s.replacingOccurrences(of: #"\*\*([^*\n]+)\*\*"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"__([^_\n]+)__"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: #"~~([^~\n]+)~~"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(
      of: #"(?<!\*)\*([^*\n]+)\*(?!\*)"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(
      of: #"(?<!\w)_([^_\n]+)_(?!\w)"#, with: "$1", options: .regularExpression)
    s = s.replacingOccurrences(of: "**", with: "")
    s = s.replacingOccurrences(of: "__", with: "")
    // 6. Collapse whitespace and cap at 1400 chars.
    s = s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if s.count > 1400 {
      let head = String(s.prefix(1400))
      if let space = head.lastIndex(of: " "), head.distance(from: head.startIndex, to: space) > 1100
      {
        s = String(head[..<space]).trimmingCharacters(in: .whitespacesAndNewlines)
      } else {
        s = head.trimmingCharacters(in: .whitespacesAndNewlines)
      }
    }
    return s
  }

  private static func bestOfflineVoice() -> AVSpeechSynthesisVoice? {
    let all = AVSpeechSynthesisVoice.speechVoices()
    let nonNovelty = all.filter { !$0.voiceTraits.contains(.isNoveltyVoice) }
    let available = nonNovelty.isEmpty ? all : nonNovelty
    let currentLang = Locale.current.identifier.replacingOccurrences(of: "_", with: "-")
      .lowercased()
    let langPrefix = (Locale.current.language.languageCode?.identifier ?? "en").lowercased()
    let exact = available.filter { $0.language.lowercased() == currentLang }
    let family = available.filter {
      let l = $0.language.lowercased()
      return l == langPrefix || l.hasPrefix(langPrefix + "-")
    }
    let pool = !exact.isEmpty ? exact : (!family.isEmpty ? family : available)
    func rank(_ quality: AVSpeechSynthesisVoiceQuality) -> Int {
      switch quality {
      case .premium: return 3
      case .enhanced: return 2
      default: return 1
      }
    }
    return pool.sorted { rank($0.quality) > rank($1.quality) }.first
      ?? AVSpeechSynthesisVoice(language: Locale.current.identifier)
  }

  private func speakOffline(_ clean: String) {
    let utterance = AVSpeechUtterance(string: clean)
    utterance.voice = Self.bestOfflineVoice()
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.04
    synthesizer.speak(utterance)
  }

  func speak(_ text: String, geminiKey: String? = nil, voice: String = "Kore") {
    stop()
    let clean = Self.sanitizeForSpeech(text)
    guard !clean.isEmpty else { return }

    let key = geminiKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !key.isEmpty, KeyOwner.of(key) != .fireworks else {
      speakOffline(clean)
      return
    }

    let mine = UUID()
    speakToken = mine
    let player = TTSAudioPlayer()
    audioPlayer = player
    let playedAudio = AtomicFlag()
    let chosenVoice = Gemini.validVoice(voice)

    ttsTask = Task { [weak self] in
      do {
        try await Gemini.streamTTS(text: clean, voice: chosenVoice, key: key) { pcm in
          do {
            try player.enqueue(pcm)
            playedAudio.mark()
          } catch {
            // Playback hardware failure will be detected via playedAudio.
          }
        }
        try Task.checkCancellation()
        if playedAudio.value {
          player.markFinished { [weak self] in
            Task { @MainActor in
              guard let self, self.speakToken == mine else { return }
              self.audioPlayer?.stop()
              self.audioPlayer = nil
            }
          }
        } else {
          await MainActor.run {
            guard let self, self.speakToken == mine else { return }
            self.audioPlayer?.stop()
            self.audioPlayer = nil
            self.speakOffline(clean)
          }
        }
      } catch is CancellationError {
        return
      } catch {
        await MainActor.run {
          guard let self, self.speakToken == mine else { return }
          self.audioPlayer?.stop()
          self.audioPlayer = nil
          if !playedAudio.value {
            self.speakOffline(clean)
          }
        }
      }
    }
  }

  func stop() {
    speakToken = UUID()
    ttsTask?.cancel()
    ttsTask = nil
    audioPlayer?.stop()
    audioPlayer = nil
    if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
  }
}

final class Hotkey {
  private static let signature: OSType = 0x5A49_7050
  private var ref: EventHotKeyRef?
  private var dictateRef: EventHotKeyRef?
  private var talkRef: EventHotKeyRef?
  private var handler: EventHandlerRef?
  private var localEscape: Any?
  private var globalEscape: Any?
  private var lastEscape = 0.0
  init() {
    var spec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, event, _ in
        guard let event else { return noErr }
        var hotKeyID = EventHotKeyID()
        let status = GetEventParameter(
          event,
          EventParamName(kEventParamDirectObject),
          EventParamType(typeEventHotKeyID),
          nil,
          MemoryLayout<EventHotKeyID>.size,
          nil,
          &hotKeyID
        )
        guard status == noErr, hotKeyID.signature == Hotkey.signature else { return noErr }
        let name: Notification.Name?
        switch hotKeyID.id {
        case 1: name = .zipShortcut
        case 2: name = .zipDictate
        case 3: name = .zipTalk
        default: name = nil
        }
        if let name {
          DispatchQueue.main.async {
            NotificationCenter.default.post(name: name, object: nil)
          }
        }
        return noErr
      }, 1, &spec, nil, &handler)
    let modifiers = UInt32(optionKey | shiftKey)
    let shortcutID = EventHotKeyID(signature: Self.signature, id: 1)
    RegisterEventHotKey(
      UInt32(kVK_Space), modifiers, shortcutID, GetApplicationEventTarget(), 0, &ref)
    let dictateID = EventHotKeyID(signature: Self.signature, id: 2)
    RegisterEventHotKey(
      UInt32(kVK_ANSI_D), modifiers, dictateID, GetApplicationEventTarget(), 0, &dictateRef)
    let talkID = EventHotKeyID(signature: Self.signature, id: 3)
    RegisterEventHotKey(
      UInt32(kVK_ANSI_T), modifiers, talkID, GetApplicationEventTarget(), 0, &talkRef)
    let notice: (NSEvent) -> Void = { event in
      guard event.keyCode == 53,
        event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty
      else { return }
      let now = ProcessInfo.processInfo.systemUptime
      if now - self.lastEscape <= 0.75 {
        self.lastEscape = 0
        DispatchQueue.main.async {
          NotificationCenter.default.post(name: .zipEmergencyStop, object: nil)
        }
      } else {
        self.lastEscape = now
      }
    }
    localEscape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
      notice(event)
      return event
    }
    globalEscape = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { notice($0) }
  }
  var enabled: Bool { ref != nil }
  deinit {
    if let localEscape { NSEvent.removeMonitor(localEscape) }
    if let globalEscape { NSEvent.removeMonitor(globalEscape) }
    if let ref { UnregisterEventHotKey(ref) }
    if let dictateRef { UnregisterEventHotKey(dictateRef) }
    if let talkRef { UnregisterEventHotKey(talkRef) }
    if let handler { RemoveEventHandler(handler) }
  }
}
