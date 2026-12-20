import AVFoundation
import AppKit
import Carbon
import Speech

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
  func listen(onChange: @escaping (String) -> Void, finish: @escaping (String?) -> Void)
    async throws
  {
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
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buf, _ in req.append(buf) }
    hasTap = true
    recognition = recognizer.recognitionTask(with: req) { [weak self] result, error in
      Task { @MainActor in
        guard let self, self.token == current else { return }
        if let result { onChange(result.bestTranscription.formattedString) }
        if result?.isFinal == true || error != nil {
          self.stop()
          finish(error == nil ? nil : "Dictation stopped. You can still edit the text.")
        }
      }
    }
    engine.prepare()
    try engine.start()
    timer = Task { @MainActor in
      try? await Task.sleep(for: .seconds(45))
      if current == self.token {
        self.stop()
        finish(nil)
      }
    }
  }
}
extension Notification.Name { static let zipShortcut = Notification.Name("dev.zip.openbar") }
final class Hotkey {
  private var ref: EventHotKeyRef?
  private var handler: EventHandlerRef?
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
  }
  var enabled: Bool { ref != nil }
  deinit {
    if let ref { UnregisterEventHotKey(ref) }
    if let handler { RemoveEventHandler(handler) }
  }
}
