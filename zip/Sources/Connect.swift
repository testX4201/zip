import SwiftUI

struct Wing: Shape {
  func path(in r: CGRect) -> Path {
    var p = Path()
    p.move(to: .init(x: 1, y: 29))
    p.addCurve(
      to: .init(x: 124, y: 0), control1: .init(x: 44, y: 24), control2: .init(x: 83, y: 16))
    p.addCurve(
      to: .init(x: 69, y: 42), control1: .init(x: 112, y: 27), control2: .init(x: 93, y: 40))
    p.addLine(to: .init(x: 29, y: 46))
    p.addCurve(to: .init(x: 1, y: 29), control1: .init(x: 13, y: 47), control2: .init(x: 5, y: 42))
    p.closeSubpath()
    p.move(to: .init(x: 15, y: 55))
    p.addLine(to: .init(x: 89, y: 47))
    p.addCurve(
      to: .init(x: 46, y: 73), control1: .init(x: 80, y: 66), control2: .init(x: 65, y: 73))
    p.addLine(to: .init(x: 40, y: 73))
    p.addCurve(
      to: .init(x: 15, y: 55), control1: .init(x: 27, y: 73), control2: .init(x: 19, y: 66))
    p.closeSubpath()
    p.move(to: .init(x: 30, y: 82))
    p.addLine(to: .init(x: 66, y: 81))
    p.addCurve(
      to: .init(x: 47, y: 100), control1: .init(x: 62, y: 89), control2: .init(x: 56, y: 96))
    p.addCurve(
      to: .init(x: 30, y: 82), control1: .init(x: 38, y: 97), control2: .init(x: 33, y: 91))
    p.closeSubpath()
    return p.applying(.init(scaleX: r.width / 124, y: r.height / 100))
  }
}
struct Badge: View {
  var size: CGFloat = 44
  var body: some View {
    Wing().fill(.white).frame(width: size * 0.62, height: size * 0.50)
      .frame(width: size, height: size)
      .background(
        LinearGradient(
          colors: [
            Color(red: 0.32, green: 0.71, blue: 1), Color(red: 0.075, green: 0.25, blue: 0.99),
          ], startPoint: .topLeading, endPoint: .bottomTrailing), in: Circle()
      )
      .overlay(Circle().strokeBorder(.white.opacity(0.52), lineWidth: 1.3))
      .shadow(color: .blue.opacity(0.2), radius: 8, y: 4)
  }
}
/// A masked field for one key. There is no way to show what is in it.
private struct KeyField: View {
  let title: String
  let prompt: String
  let link: String
  @Binding var key: String
  let focused: Bool
  let submit: () -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(title).fontWeight(.semibold)
        Spacer()
        Link("Get a key ↗", destination: URL(string: link)!)
      }
      SecureField(prompt, text: $key)
        .textFieldStyle(.plain).font(.system(size: 16)).accessibilityLabel(title)
        .padding(.horizontal, 15).frame(height: 46)
        .background(.background.opacity(0.55), in: RoundedRectangle(cornerRadius: 14))
        .overlay(
          RoundedRectangle(cornerRadius: 14).stroke(
            focused ? Color.accentColor.opacity(0.78) : Color.secondary.opacity(0.3),
            lineWidth: 1.5)
        )
        .onSubmit(submit)
    }
  }
}

private struct SavedKey<Actions: View>: View {
  let title: String
  let state: String
  @ViewBuilder let actions: Actions
  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 3) {
        Text(title).fontWeight(.semibold)
        Label(state, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          .font(.system(size: 13, weight: .medium))
      }.accessibilityElement(children: .combine)
      Spacer()
      actions.buttonStyle(.glass).controlSize(.large)
    }
  }
}

/// The key for Gemini Live. Zip checks it with Google before it keeps it.
struct GeminiKey: View {
  let main: Bool
  var changed: (Bool) -> Void = { _ in }
  @State var key: String
  @State private var saved: Bool
  @State private var busy = false
  @State private var note = ""
  @State private var good = false
  @State private var action: Task<Void, Never>?
  @FocusState private var focused: Bool
  init(
    main: Bool, saved: Bool = Vault.gemini.isSaved, changed: @escaping (Bool) -> Void = { _ in },
    key: String = ""
  ) {
    self.main = main
    self.changed = changed
    _key = State(initialValue: key)
    _saved = State(initialValue: saved)
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if saved {
        SavedKey(title: "Gemini Live", state: "Key saved") {
          Button("Change key") {
            note = ""
            saved = false
            focused = true
          }
          Button("Remove key", role: .destructive) {
            good = Vault.gemini.forget()
            saved = !good
            changed(saved)
            note = good ? "Key removed from your Keychain." : "Keychain couldn’t remove the key."
          }
        }
      } else {
        KeyField(
          title: "Gemini Live API key", prompt: "Paste your Google key here",
          link: "https://aistudio.google.com/apikey", key: $key, focused: focused, submit: check
        ).focused($focused).disabled(busy)
      }
      Text(
        "For talking to Zip out loud. While you do, Google hears you and gets a picture of your screen when you ask about it. The key stays in your Keychain and only goes to Google."
      ).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      if !note.isEmpty {
        HStack {
          if busy { ProgressView().controlSize(.small) }
          Text(note).font(.callout).foregroundStyle(good ? Color.green : Color.primary)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
      }
      if !saved {
        HStack {
          Spacer()
          let button = Button("Check and save", action: check).disabled(busy || key.isEmpty)
          if main {
            button.buttonStyle(.glassProminent).keyboardShortcut(.defaultAction)
          } else {
            button.buttonStyle(.glass)
          }
        }.controlSize(.large)
      }
    }
    .task {
      if !key.isEmpty { note = "Zip hasn’t sent this key anywhere. Check it to save it." }
      try? await Task.sleep(for: .milliseconds(65))
      if !Task.isCancelled, main || !key.isEmpty { focused = true }
    }
    .onDisappear {
      action?.cancel()
      key = ""
    }
  }
  private func check() {
    let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !busy, !secret.isEmpty else { return }
    busy = true
    good = false
    note = "Checking with Google…"
    action = Task { @MainActor in
      defer { busy = false }
      var warning = ""
      do {
        try await Gemini.check(secret)
      } catch Gemini.Failure.limited {
        // The key itself is right, so keep it and say what is in the way.
        warning = " " + Gemini.Failure.limited.localizedDescription
      } catch is CancellationError {
        return
      } catch {
        note = error.localizedDescription
        focused = true
        return
      }
      guard Vault.gemini.store(secret) else {
        note = "Google accepted the key, but Keychain couldn’t save it. Try again."
        return
      }
      key = ""
      saved = true
      changed(true)
      good = warning.isEmpty
      note =
        warning.isEmpty
        ? "Google accepted your key. Press ⌥⇧T to talk, or ⌥⇧D to dictate anywhere."
        : "Saved." + warning
    }
  }
}

struct Connect: View {
  @ObservedObject var session: Session
  @State private var key = ""
  @State private var save = false
  @State private var busy = false
  @State private var success = false
  @State private var changing = false
  @State private var note = ""
  @State private var action: Task<Void, Never>?
  @State var model: Model = .flash
  var testEngine: Engine?
  var connected = false
  var pasted: String?
  var onGemini: (Bool) -> Void = { _ in }
  var onUse: ((String, Model, String) -> Void)?
  var back: (() -> Void)?
  @MainActor private func report(_ message: String) {
    if testEngine != nil {
      print("[ZipCheck] " + message)
      fflush(stdout)
    }
  }
  @FocusState private var focused: Bool
  private var settled: Bool { connected && !changing && testEngine == nil }
  private var googleKey: String { pasted.flatMap { KeyOwner.of($0) == .google ? $0 : nil } ?? "" }
  private func dictationLabel(_ engine: DictationEngine) -> String {
    switch engine {
    case .auto: return "Auto (Gemini + Apple)"
    case .gemini: return "Gemini Live STT"
    case .onDevice: return "On-Device"
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 12) {
        Badge(size: 46)
        VStack(alignment: .leading, spacing: 2) {
          Text(connected ? "Settings" : "Connect Zip").font(.system(size: 24, weight: .bold))
          Text(connected ? "API keys & voice" : "Fireworks AI").foregroundStyle(.secondary)
            .font(.system(size: 13.5, weight: .medium))
        }
        Spacer()
        if let back {
          Button("Back", systemImage: "xmark", action: back).labelStyle(.iconOnly).buttonStyle(
            .glass
          ).disabled(busy)
        }
      }
      if settled {
        SavedKey(title: "Fireworks", state: "Connected") {
          Button("Change key") {
            changing = true
            focused = true
          }
        }
      } else {
        fireworks
      }
      if testEngine == nil {
        Divider()
        GeminiKey(
          main: settled,
          saved: Bundle.main.bundleIdentifier == "dev.zip.test"
            ? session.hasGemini : Vault.gemini.isSaved,
          changed: onGemini, key: googleKey)
        Divider()
        voiceSettings
      }
    }.padding(20).frame(width: 456).fixedSize(horizontal: true, vertical: true)
      .task {
        if let pasted, KeyOwner.of(pasted) == .fireworks {
          key = pasted
          changing = connected
        }
        // Let the field editor from the prompt resign before claiming focus.
        try? await Task.sleep(for: .milliseconds(65))
        if !Task.isCancelled, !settled, googleKey.isEmpty { focused = true }
      }.onDisappear {
        action?.cancel()
        key = ""
      }
  }
  private var voiceSettings: some View {
    VStack(alignment: .leading, spacing: 7) {
      Text("Voice & Dictation").fontWeight(.semibold)
      Picker("Voice", selection: $session.geminiVoice) {
        ForEach(Gemini.voices, id: \.self) { voice in
          Text(voice).tag(voice)
        }
      }
      Picker("Dictation", selection: $session.dictationEngine) {
        ForEach(DictationEngine.allCases) { engine in
          Text(dictationLabel(engine)).tag(engine)
        }
      }
      Toggle("Smart punctuation & filler cleanup", isOn: $session.dictationSmartMode)
      Toggle("Speak replies", isOn: $session.speakReplies)
      Text("⌥⇧D Dictate anywhere · ⌥⇧T Live Talk · ⌥⇧Space Open Zip")
        .font(.caption)
        .foregroundStyle(.secondary)
    }
    .controlSize(.small)
  }
  @ViewBuilder private var fireworks: some View {
    Picker("Model", selection: $model) {
      ForEach(Model.allCases) { m in Text(m.label).tag(m) }
    }.disabled(busy || success)
    KeyField(
      title: "Fireworks API key", prompt: "Paste your key here",
      link: "https://app.fireworks.ai/settings/users/api-keys", key: $key, focused: focused,
      submit: connect
    ).focused($focused).disabled(busy || success)
    Toggle("Remember in macOS Keychain", isOn: $save).disabled(busy || success)
    Text(
      testEngine != nil
        ? "Test text, vision and a simulated click on fictional invoices using Fireworks credits. Only test results and timing go to the developer. Once connected, partial prompts, transcripts and included images go to Fireworks. Audio stays on your Mac."
        : "Fireworks receives partial prompts, transcripts and attached images. During a desktop task, Zip also sends updated views of the selected window and tool results. Requests use API credits. Audio stays on this Mac."
    ).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    if !note.isEmpty {
      HStack {
        if busy { ProgressView().controlSize(.small) }
        Text(note).font(.callout).foregroundStyle(success ? Color.green : Color.primary)
          .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
    }
    HStack(spacing: 12) {
      if !success {
        Button("Use saved key") {
          if let k = Vault.fireworks.read() {
            key = k
            connect()
          } else {
            note = "No saved key available."
          }
        }.disabled(busy).buttonStyle(.glass)
      }
      Spacer()
      if busy {
        Button("Cancel") { action?.cancel() }.buttonStyle(.glass)
      } else {
        Button(testEngine != nil ? "Test & connect" : "Connect") { connect() }.buttonStyle(
          .glassProminent
        )
        .keyboardShortcut(key.isEmpty ? nil : .defaultAction).disabled(key.isEmpty)
      }
    }.controlSize(.large)
  }
  func connect() {
    guard !busy && !success && !key.isEmpty else { return }
    let secret = key.trimmingCharacters(in: .whitespacesAndNewlines)
    key = ""
    busy = true
    action = Task { @MainActor in
      defer { busy = false }
      do {
        var result = try await probe(secret, model) { s in
          note = s
          report(s)
        }
        try Task.checkCancellation()
        if let testEngine {
          report("Streaming checks passed · " + result)
          note = "Checking Opensky with a simulated invoice…"
          do {
            let elapsed = try await testInvoiceLoop(
              testEngine, secret, model, session: Provider.remote, progress: report)
            report(
              "PASS · Opened invoice and verified the hidden code in " + String(elapsed) + " ms")
            result += "  ·  Tools passed"
          } catch {
            try Task.checkCancellation()
            report("Tools incomplete · " + ((error as? JobError)?.detail ?? messageFor(error)))
            result += "  ·  Tool check incomplete"
          }
        }
        try Task.checkCancellation()
        if save && !Vault.fireworks.store(secret) {
          note = "Passed, but Keychain couldn’t save the key. Retry or turn off Remember."
          report(note)
          return
        }
        ZipPreferences.store.set(save, forKey: "dev.zip.remembered")
        if save { ZipPreferences.store.set(model.rawValue, forKey: "dev.zip.model") }
        note = "Passed · " + result
        report(note + " · " + model.label + (save ? " · remembered" : " · session only"))
        success = true
        onUse?(secret, model, result)
      } catch {
        note = messageFor(error)
        report(note)
        focused = true
      }
    }
  }
}
