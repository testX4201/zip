import AVFoundation
import AppKit
import Carbon
import Speech

private final class LevelMeter: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Float = 0
  func add(_ sample: Float) -> Float {
    lock.lock()
    value = value * 0.58 + sample * 0.42
    let out = value
    lock.unlock()
    return out
  }
}

@MainActor final class Voice {
  private let engine = AVAudioEngine()
  private var recognition: SFSpeechRecognitionTask?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var hasTap = false
  private var token = UUID()
  private var timer: Task<Void, Never>?
  func stop() {
    token = UUID()
    timer?.cancel()
    if hasTap {
      engine.inputNode.removeTap(onBus: 0)
      hasTap = false
    }
    engine.stop()
    request?.endAudio()
    recognition?.cancel()
    request = nil
    recognition = nil
  }
  func listen(
    onChange: @escaping (String) -> Void,
    onLevel: @escaping (Float) -> Void = { _ in },
    finish: @escaping (String?) -> Void
  ) async throws {
    stop()
    let current = token
    guard let recognizer = SFSpeechRecognizer(locale: .current),
      recognizer.supportsOnDeviceRecognition
    else { throw SightError.unavailable }
    let ok = await AVCaptureDevice.requestAccess(for: .audio)
    guard current == token else { return }
    guard ok else { throw SightError.activation }
    let speech = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    guard current == token else { return }
    guard speech == .authorized else { throw SightError.activation }
    guard recognizer.isAvailable else { throw SightError.unavailable }
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.requiresOnDeviceRecognition = true
    req.shouldReportPartialResults = true
    request = req
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else { throw SightError.unavailable }
    let meter = LevelMeter()
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buf, _ in
      req.append(buf)
      guard let channel = buf.floatChannelData?[0], buf.frameLength > 0 else { return }
      var total: Float = 0
      for index in 0..<Int(buf.frameLength) {
        let sample = channel[index]
        total += sample * sample
      }
      let rms = sqrt(total / Float(buf.frameLength))
      let level = meter.add(min(1, max(0, rms * 7)))
      Task { @MainActor in onLevel(level) }
    }
    hasTap = true
    var heardSpeech = false
    var lastTranscript = ""
    var lastSpeechAt = ProcessInfo.processInfo.systemUptime
    recognition = recognizer.recognitionTask(with: req) { [weak self] result, error in
      Task { @MainActor in
        guard let self, self.token == current else { return }
        if let result {
          let text = result.bestTranscription.formattedString
          if text != lastTranscript {
            if text.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2 {
              heardSpeech = true
            }
            if heardSpeech { lastSpeechAt = ProcessInfo.processInfo.systemUptime }
            lastTranscript = text
          }
          onChange(text)
        }
        if result?.isFinal == true || error != nil {
          self.stop()
          finish(error == nil ? nil : "Dictation stopped. You can still edit the text.")
        }
      }
    }
    engine.prepare()
    try engine.start()
    timer = Task { @MainActor in
      for _ in 0..<300 {
        try? await Task.sleep(for: .milliseconds(150))
        guard current == self.token, !Task.isCancelled else { return }
        if heardSpeech && ProcessInfo.processInfo.systemUptime - lastSpeechAt >= 1.35 {
          self.stop()
          finish(nil)
          return
        }
      }
      if current == self.token {
        self.stop()
        finish(nil)
      }
    }
  }
}
extension Notification.Name {
  static let zipShortcut = Notification.Name("dev.zip.openbar")
  static let zipEmergencyStop = Notification.Name("dev.zip.emergencystop")
}
@MainActor final class Speaker: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  override init() {
    super.init()
    synthesizer.delegate = self
  }
  func speak(_ text: String) {
    if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    let concise =
      text
      .replacingOccurrences(of: "**", with: "")
      .replacingOccurrences(of: "`", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !concise.isEmpty else { return }
    let utterance = AVSpeechUtterance(string: String(concise.prefix(900)))
    utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.06
    synthesizer.speak(utterance)
  }
  func stop() {
    if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
  }
}
final class Hotkey {
  private var ref: EventHotKeyRef?
  private var handler: EventHandlerRef?
  private var localEscape: Any?
  private var globalEscape: Any?
  private var lastEscape = 0.0
  init() {
    var spec = EventTypeSpec(
      eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, _, _ in
        DispatchQueue.main.async {
          NotificationCenter.default.post(name: .zipShortcut, object: nil)
        }
        return noErr
      }, 1, &spec, nil, &handler)
    let key = EventHotKeyID(signature: 0x5A49_7050, id: 1)
    RegisterEventHotKey(
      UInt32(kVK_Space), UInt32(optionKey | shiftKey), key, GetApplicationEventTarget(), 0, &ref)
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
    if let handler { RemoveEventHandler(handler) }
  }
}
