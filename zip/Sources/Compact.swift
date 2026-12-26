import AppKit
import SwiftUI

func MarkdownInline(_ text: String) -> Text {
  if let rich = try? AttributedString(
    markdown: text,
    options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
  {
    return Text(rich)
  }
  return Text(text)
}

struct ZipSurface: View {
  @ObservedObject var s: Session
  let resize: (CGSize) -> Void
  init(_ session: Session, resize: @escaping (CGSize) -> Void) {
    self.s = session
    self.resize = resize
  }
  var body: some View {
    GlassEffectContainer {
      Group {
        if let request = s.approval {
          ReviewPanel(approval: request, decide: s.approve).id(request.id).fixedSize()
        } else if s.hudActive && s.working {
          ActionHUD(s: s)
        } else if s.prefs {
          Connect(
            session: s, model: s.model, testEngine: s.verifyConnection ? s.engine : nil,
            connected: s.isConnected, pasted: s.pastedKey, onGemini: { s.hasGemini = $0 },
            onUse: s.connect,
            back: { s.prefs = false })
        } else if s.expanded {
          WorkspaceView(s).frame(width: 756, height: 536)
        } else {
          QuickPrompt(s: s, live: s.live, talk: s.talk)
        }
      }
      .fixedSize()
      .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }
    .onGeometryChange(for: CGSize.self) {
      $0.size
    } action: { size in
      resize(size)
    }
    .onChange(of: s.input) { s.liveEdit() }
    .onChange(of: s.mode) { s.switchMode() }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .onExitCommand { (s.window as? ZipPanel)?.escape?() }
  }
}

private struct MiniIcon: View {
  let symbol: String
  let help: String
  let action: () -> Void
  @State private var hovered = false
  init(_ symbol: String, _ help: String, _ action: @escaping () -> Void) {
    self.symbol = symbol
    self.help = help
    self.action = action
  }
  var body: some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 14, weight: .medium))
        .foregroundStyle(.primary.opacity(hovered ? 0.96 : 0.68)).frame(width: 27, height: 27)
        .background(.primary.opacity(hovered ? 0.10 : 0), in: Circle())
        .contentShape(Circle())
    }.buttonStyle(.plain).onHover { hovered = $0 }.help(help).accessibilityLabel(help)
  }
}

private struct DictateIcon: View {
  let listening: Bool
  let action: () -> Void
  @State private var hovered = false
  @State private var pulse = false
  var body: some View {
    Button(action: action) {
      Image(systemName: "mic.fill")
        .font(.system(size: 13.5, weight: listening ? .semibold : .medium))
        .foregroundStyle(listening ? Color.white : .primary.opacity(hovered ? 0.96 : 0.68))
        .frame(width: 25, height: 25)
        .background(
          listening
            ? Color.red.opacity(pulse ? 0.95 : 0.68)
            : .primary.opacity(hovered ? 0.10 : 0),
          in: Circle()
        )
        .scaleEffect(listening && pulse ? 1.07 : 1.0)
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .onHover { hovered = $0 }
    .onChange(of: listening) { _, active in
      if active {
        withAnimation(.easeInOut(duration: 0.65).repeatForever(autoreverses: true)) {
          pulse = true
        }
      } else {
        withAnimation(.easeOut(duration: 0.15)) { pulse = false }
      }
    }
    .onAppear {
      if listening {
        withAnimation(.easeInOut(duration: 0.65).repeatForever(autoreverses: true)) {
          pulse = true
        }
      }
    }
    .help(listening ? "Finish dictation (⌥⇧D)" : "Dictate (⌥⇧D)")
    .accessibilityLabel(listening ? "Finish dictation" : "Dictate")
  }
}

private struct TalkIcon: View {
  let active: Bool
  let action: () -> Void
  @State private var hovered = false
  var body: some View {
    Button(action: action) {
      Image(systemName: "waveform")
        .font(.system(size: 13, weight: active ? .semibold : .medium))
        .foregroundStyle(active ? Color.orange : .primary.opacity(hovered ? 0.96 : 0.68))
        .frame(width: 25, height: 25)
        .background(
          active
            ? Color.orange.opacity(0.16)
            : .primary.opacity(hovered ? 0.10 : 0),
          in: Circle()
        )
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .onHover { hovered = $0 }
    .help(active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)")
    .accessibilityLabel(active ? "End Talk" : "Talk to Zip")
  }
}

private struct ReplyText: View {
  let text: String
  @State private var measured: CGFloat = 24
  var body: some View {
    ScrollView {
      MarkdownInline(text).font(.system(size: 14)).lineSpacing(3).textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) {
          $0.size.height
        } action: {
          measured = $0
        }
    }
    .scrollIndicators(.hidden)
    .frame(height: min(184, max(19, ceil(measured) + 1)))
    .scrollBounceBehavior(.basedOnSize)
  }
}

private struct MicWaveform: View {
  let level: Float
  var body: some View {
    HStack(spacing: 2.5) {
      ForEach(0..<5, id: \.self) { index in
        let weight = [0.48, 0.78, 1.0, 0.72, 0.42][index]
        RoundedRectangle(cornerRadius: 1.3)
          .fill(Color.orange.opacity(0.94))
          .frame(width: 2.7, height: max(4, CGFloat(5 + level * 18 * Float(weight))))
      }
    }.frame(width: 24, height: 21).animation(.easeOut(duration: 0.08), value: level)
      .accessibilityLabel("Microphone level")
  }
}

/// The small bar while a task runs. A click or the shortcut turns it into a box for changing the task.
struct ActionHUD: View {
  @ObservedObject var s: Session
  @State private var pulse = false
  @FocusState private var typing: Bool
  private var hasText: Bool { !s.steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 8) {
        Badge(size: 20).scaleEffect(s.steering ? 1 : pulse ? 1.07 : 0.93)
          .animation(
            s.steering ? nil : .easeInOut(duration: 0.75).repeatForever(autoreverses: true),
            value: pulse
          )
          .onAppear { pulse = true }
        if s.steering { box } else { progress }
        Button {
          s.stop()
        } label: {
          Image(systemName: "stop.fill").font(.system(size: 9.5, weight: .bold))
            .foregroundStyle(.white).frame(width: 22, height: 22)
            .background(Color.red.opacity(0.82), in: Circle())
        }.buttonStyle(.plain).help("Stop (Esc × 2)").accessibilityLabel("Stop")
      }
      if s.steering {
        Text(
          !s.steerNote.isEmpty
            ? s.steerNote : s.listening ? "Listening on this Mac…" : "Zip is waiting. Esc to carry on."
        )
        .font(.system(size: 13)).foregroundStyle(s.steerNote.isEmpty ? Color.secondary : .orange)
        .fixedSize(horizontal: false, vertical: true).padding(.leading, 28)
      }
    }.padding(.horizontal, 9).padding(.vertical, 7).frame(width: s.steering ? 372 : 268)
      .fixedSize(horizontal: false, vertical: true)
  }
  private var progress: some View {
    Button {
      s.beginSteering()
    } label: {
      HStack(spacing: 6) {
        Text(s.hudText.isEmpty ? "Working…" : s.hudText)
          .font(.system(size: 12.5, weight: .medium)).foregroundStyle(.primary).lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: .infinity, alignment: .leading)
          .transaction { $0.animation = nil }
        if s.stepCount > 0 {
          Text("\(s.stepCount)").font(.caption2.weight(.semibold)).monospacedDigit()
            .contentTransition(.numericText())
            .foregroundStyle(.primary.opacity(0.85))
            .padding(.horizontal, 5).padding(.vertical, 2)
            .background(.primary.opacity(0.12), in: Capsule())
            .animation(.easeInOut(duration: 0.14), value: s.stepCount)
        }
        TalkLevel(talk: s.talk)
        if s.canSteer {
          Image(systemName: "text.cursor").font(.system(size: 12, weight: .medium))
            .foregroundStyle(.secondary)
        }
      }.contentShape(Rectangle())
    }.buttonStyle(.plain).disabled(!s.canSteer)
      .help("Tell Zip what to change" + (s.hotkey.enabled ? "  ⌥⇧Space" : ""))
      .accessibilityLabel("Tell Zip what to change")
  }
  private var box: some View {
    HStack(spacing: 6) {
      TextField(
        "", text: $s.steerText, prompt: Text("What should change?").foregroundStyle(.secondary),
        axis: .vertical
      )
      .accessibilityLabel("Tell Zip what to change").textFieldStyle(.plain)
      .font(.system(size: 14)).lineLimit(1...4).focused($typing)
      .onKeyPress(keys: [.return]) { press in
        guard !press.modifiers.contains(.shift) else { return .ignored }
        s.sendSteering()
        return .handled
      }
      .onSubmit { s.sendSteering() }
      .task {
        typing = true
        try? await Task.sleep(for: .milliseconds(40))
        if !Task.isCancelled { typing = true }
      }
      if s.listening { MicWaveform(level: s.voiceLevel) }
      Button {
        if hasText && !s.listening { s.sendSteering() } else { s.steerByVoice() }
      } label: {
        Image(systemName: s.listening ? "waveform" : hasText ? "arrow.up" : "mic.fill")
          .font(.system(size: 11, weight: .bold)).foregroundStyle(.white)
          .frame(width: 22, height: 22)
          .background(
            s.listening ? Color.orange : Color(red: 0.23, green: 0.54, blue: 1), in: Circle())
      }.buttonStyle(.plain)
        .help(s.listening ? "Stop listening" : hasText ? "Send" : "Say it instead")
        .accessibilityLabel(s.listening ? "Stop listening" : hasText ? "Send" : "Say it instead")
    }
  }
}

struct QuickPrompt: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  @ObservedObject var talk: Talk
  @ObservedObject private var access = Access.shared
  @FocusState private var focused: Bool
  private var busy: Bool { s.working || live.committed || s.choosing }
  private var hasInput: Bool { !s.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  private var status: String {
    if !s.failure.isEmpty { return s.failure }
    if !live.message.isEmpty { return live.message }
    if !s.info.isEmpty && !s.info.hasPrefix("Connected · ") { return s.info }
    return ""
  }
  private var hint: String {
    if s.listening { return "Listening…" }
    if s.canSteer { return "What should change?" }
    if busy { return s.choosing ? "Choose a window…" : "Working…" }
    if s.mode == .point { return "What should I highlight?" }
    if s.mode == .draft { return "Describe your draft…" }
    return s.turns.isEmpty ? "Control computer or ask…" : "Follow up…"
  }
  private var answer: String {
    if s.working { return s.stream }
    if live.active { return live.preview }
    if !s.route.isEmpty || hasInput { return "" }
    return s.turns.last?.answer ?? ""
  }
  private var tone: Color { .init(red: 0.23, green: 0.54, blue: 1) }
  private func openSettings() {
    s.stop()
    s.prefs = true
  }
  private func primary(
    _ symbol: String, _ label: String, color: Color, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 13, weight: .semibold))
        .frame(width: 28, height: 28).foregroundStyle(.white)
        .contentTransition(.symbolEffect(.replace))
    }.buttonStyle(.plain)
      .glassEffect(.regular.tint(color).interactive(), in: .circle)
      .accessibilityLabel(label).help(label)
  }
  private var overflowMenu: some View {
    Menu {
      if busy || s.listening || live.waiting { Button("Stop") { s.stop() } }
      Button(
        s.listening ? "Finish dictation (⌥⇧D)" : "Dictate here (⌥⇧D)", systemImage: "mic.fill"
      ) {
        s.dictate()
      }
      if s.hasGemini {
        Button(
          s.talk.active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)", systemImage: "waveform"
        ) {
          s.toggleTalk()
        }
      }
      Divider()
      Menu("Context") {
        Button("Whole screen", systemImage: "rectangle.inset.filled") { s.captureWholeScreen() }
        Button("Active window", systemImage: "macwindow.onmacwindow") {
          s.captureActiveWindowNow()
        }
        Button("Choose window…", systemImage: "macwindow") { s.chooseWindow() }
        Button("Attach image…", systemImage: "photo") { s.chooseFile() }
        Button("Paste image", systemImage: "doc.on.clipboard") {
          if !s.pasteImage() { s.info = "There’s no picture on the clipboard." }
        }
        Divider()
        Button("Try sample invoices", systemImage: "doc.text") { s.sample() }
      }
      if s.isConnected {
        Menu("Model · \(s.model.label)") {
          ForEach(Model.allCases) { item in
            Button {
              s.model = item
            } label: {
              Label(item.label, systemImage: item == s.model ? "checkmark" : "circle")
            }
          }
        }
      }
      Picker("Thinking", selection: $s.thinking) {
        ForEach(ThinkingMode.allCases) { t in Text(t.label).tag(t) }
      }
      Picker("Autonomy", selection: $s.trust) {
        ForEach(TrustMode.allCases) { mode in Text(mode.label).tag(mode) }
      }
      Picker("Mode", selection: $s.mode) {
        ForEach(Mode.allCases) { m in Text(m.rawValue).tag(m) }
      }.disabled(busy)
      Divider()
      Toggle("On-screen captions", isOn: $s.captionsEnabled)
      Toggle("Act ahead while typing", isOn: $s.speculativeEnabled)
      Toggle("Live answers while typing", isOn: $s.liveTypingEnabled)
      Toggle("Auto-see active window", isOn: $s.autoVision)
      Toggle("Speak replies", isOn: $s.speakReplies)
      Menu("Voice · \(s.geminiVoice)") {
        ForEach(Gemini.voices, id: \.self) { voice in
          Button {
            s.geminiVoice = voice
          } label: {
            Label(voice, systemImage: voice == s.geminiVoice ? "checkmark" : "circle")
          }
        }
      }
      Toggle("Keep open", isOn: $s.pinned)
      Divider()
      Menu("Permissions") {
        Text("Screen Recording: " + (access.screen ? "On" : "Off"))
        Text("Accessibility: " + (access.control ? "On" : "Off"))
        Divider()
        Button("Reset & Open Screen Recording…") { s.fixPermission(.screenRecording) }
        Button("Reset & Open Accessibility…") { s.fixPermission(.accessibility) }
        Button("Reopen Zip") { s.reopenApp() }
      }
      Button("Open workspace", systemImage: "arrow.up.left.and.arrow.down.right") {
        s.expanded = true
      }
      Button("New conversation", systemImage: "square.and.pencil") {
        s.clear()
        s.focusTick += 1
      }
      if s.isConnected {
        if !s.timing.isEmpty { Text(s.timing) }
        Button("Settings…") { openSettings() }
        Button("Disconnect") { s.disconnect() }
        Button("Forget saved key", role: .destructive) { s.disconnect(true) }
      } else {
        Button("Connect Fireworks…") { openSettings() }
      }
      Divider()
      if s.hotkey.enabled {
        Text("Toggle / stop     ⌥⇧Space")
        Text("Dictate anywhere  ⌥⇧D")
        Text("Live Talk         ⌥⇧T")
      }
      Text("Emergency stop   Esc × 2")
      Button("Quit Zip") { NSApp.terminate(nil) }
    } label: {
      Image(systemName: "ellipsis").font(.system(size: 13.5, weight: .bold))
        .foregroundStyle(.primary.opacity(0.72)).frame(width: 24, height: 24)
        .contentShape(Circle())
    }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("More")
      .help("More · Model, Thinking, Autonomy, Workspace")
  }
  private var inputRow: some View {
    HStack(spacing: 6) {
      Badge(size: 24)
      TextField(
        "", text: $s.input, prompt: Text(hint).foregroundStyle(.secondary),
        axis: .vertical
      )
      .accessibilityLabel("Ask Zip").textFieldStyle(.plain).font(.system(size: 14.5))
      .lineLimit(1...3).focused($focused).disabled(busy && !s.canSteer)
      .onSubmit { s.run() }
      .onKeyPress(keys: [.return]) { press in
        guard !press.modifiers.contains(.shift) else { return .ignored }
        s.run()
        return .handled
      }
      .onKeyPress(.upArrow) {
        guard s.input.isEmpty || s.cyclingHistory, !s.promptHistory.isEmpty else { return .ignored }
        s.historyUp()
        return .handled
      }
      .onKeyPress(.downArrow) {
        guard s.cyclingHistory else { return .ignored }
        s.historyDown()
        return .handled
      }
      if s.listening { MicWaveform(level: s.voiceLevel) }
      if !s.isConnected && !hasInput && !busy && !s.listening {
        Button(action: openSettings) {
          Image(systemName: "bolt.fill").font(.system(size: 12, weight: .semibold))
            .foregroundStyle(.cyan).frame(width: 24, height: 24)
        }.buttonStyle(.plain).help("Connect Fireworks")
      }
      if s.canSteer && hasInput { primary("arrow.up", "Send", color: tone) { s.run() } }
      if busy {
        primary("stop.fill", "Stop", color: tone) { s.stop() }
      } else if s.listening {
        DictateIcon(listening: true) { s.dictate() }
      } else if !hasInput {
        HStack(spacing: 2) {
          DictateIcon(listening: false) { s.dictate() }
          if s.hasGemini && (s.isConnected || s.talk.active) {
            TalkIcon(active: s.talk.active) { s.toggleTalk() }
          }
        }
      } else {
        primary("arrow.up", live.active ? "Keep reply" : "Run", color: tone) { s.run() }
      }
      overflowMenu
    }.padding(.horizontal, 2).frame(minHeight: 32)
  }
  @ViewBuilder private var speculativeStrip: some View {
    if !s.speculativeStatus.isEmpty {
      HStack(spacing: 6) {
        Image(systemName: "bolt.fill").font(.system(size: 10)).foregroundStyle(.cyan)
        Text(s.speculativeStatus).font(.caption.weight(.medium)).lineLimit(1)
        Spacer(minLength: 4)
        Button("Undo") { s.undoSpeculative() }
          .font(.caption2.weight(.semibold)).buttonStyle(.plain).foregroundStyle(.cyan)
      }.padding(.horizontal, 8).padding(.vertical, 4)
        .background(.cyan.opacity(0.12), in: Capsule())
    }
  }
  @ViewBuilder private var attachment: some View {
    if let shot = s.photo {
      HStack(spacing: 9) {
        Button {
          s.expanded = true
        } label: {
          HStack(spacing: 9) {
            Image(nsImage: shot.preview).resizable().scaledToFill().frame(width: 46, height: 32)
              .clipShape(.rect(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 5) {
                Text(shot.name).fontWeight(.medium).lineLimit(1)
                Text(
                  shot.source?.isDisplay == true
                    ? "Screen" : shot.autoCaptured ? "Auto" : "Pinned"
                )
                .font(.system(size: 8.5, weight: .bold)).padding(.horizontal, 4)
                .padding(.vertical, 1.5).background(.cyan.opacity(0.18), in: Capsule())
              }
              Text(s.point?.text ?? (shot.source == nil ? "Image" : "Selected window")).lineLimit(1)
                .foregroundStyle(.secondary)
            }
          }
        }.buttonStyle(.plain).help("Inspect in workspace")
        Spacer(minLength: 2)
        if shot.autoCaptured {
          MiniIcon(
            s.contextLocked ? "lock.fill" : "lock",
            s.contextLocked ? "Unlock context" : "Pin context"
          ) {
            s.contextLocked.toggle()
          }
        }
        if let target = shot.source {
          if s.point != nil {
            MiniIcon("scope", "Show on Mac") { s.highlight() }
            MiniIcon("hand.tap", "Review click") { s.press() }
          }
          MiniIcon("arrow.clockwise", "Refresh") {
            if let filter = target.filter {
              s.capture(filter)
            } else {
              s.captureWholeScreen()
            }
          }
        }
        MiniIcon("xmark", "Detach and clear") { s.setPhoto(nil) }
      }.font(.system(size: 12)).disabled(busy).padding(8).background(
        .primary.opacity(0.06), in: .rect(cornerRadius: 13))
    }
  }
  @ViewBuilder private var details: some View {
    if let issue = s.permissionIssue {
      PermissionBanner(
        issue: issue,
        message: status.isEmpty
          ? (issue == .screenRecording
            ? SightError.screenRecording.localizedDescription
            : SightError.denied.localizedDescription)
          : status,
        compact: true,
        onResetAndOpen: { s.fixPermission(issue) },
        onReopen: { s.reopenApp() },
        onDismiss: { s.dismissNotices() }
      )
    } else if !status.isEmpty {
      HStack(spacing: 6) {
        Text(status).font(.callout).foregroundStyle(
          s.failure.isEmpty && live.message.isEmpty ? Color.secondary : .orange
        )
        .fixedSize(horizontal: false, vertical: true).frame(
          maxWidth: .infinity, alignment: .leading)
        MiniIcon("xmark.circle", "Dismiss message") {
          s.dismissNotices()
        }
      }.padding(.leading, 4)
    }
    if !s.route.isEmpty && !s.working {
      HStack(spacing: 7) {
        Image(systemName: "macwindow").foregroundStyle(.cyan)
        Text(s.route).lineLimit(1)
        Spacer()
        Image(systemName: "return").foregroundStyle(.secondary)
      }.font(.callout).padding(.horizontal, 7)
    } else if !answer.isEmpty || s.working || live.waiting {
      VStack(alignment: .leading, spacing: 8) {
        if !answer.isEmpty { ReplyText(text: answer) }
        if s.working || live.waiting {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(s.working ? "Working" : answer.isEmpty ? "Thinking…" : "Updating…").font(.caption)
              .foregroundStyle(.secondary)
          }
        } else if !answer.isEmpty {
          HStack {
            if let ms = live.active ? live.first : s.turns.last?.timing {
              Text("· \(ms) ms").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
            }
            Button("Copy", systemImage: "doc.on.doc") { s.copy(answer) }
            if s.intent == .draft || (!live.active && s.turns.last?.mode == .draft) {
              Button("Review draft", systemImage: "square.and.pencil") {
                if live.active { s.run() }
                s.expanded = true
              }
            }
            Spacer()
            if live.active { Button("Keep reply", systemImage: "return") { s.run() } }
          }.font(.caption).foregroundStyle(.secondary).buttonStyle(.plain)
        }
      }.padding(.horizontal, 7).padding(.vertical, 4)
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      inputRow
      speculativeStrip
      TalkStrip(talk: s.talk) { s.talk.end() }
      attachment
      details
    }.padding(.horizontal, 10).padding(.vertical, 8)
      .frame(width: 330).fixedSize(horizontal: false, vertical: true)
      .task {
        try? await Task.sleep(for: .milliseconds(45))
        if !Task.isCancelled { focused = true }
      }
      .onChange(of: s.focusTick) { focused = true }
      .onChange(of: s.mode) { focused = true }
  }
}

struct GlobalDictationPill: View {
  @ObservedObject var s: Session
  var resize: ((CGSize) -> Void)? = nil
  @State private var pulse = false
  private var preview: String {
    s.globalDictationText.trimmingCharacters(in: .whitespacesAndNewlines)
  }
  private var backendTag: String {
    switch s.dictationEngine {
    case .onDevice: return "On-Device"
    case .gemini: return "Gemini STT"
    case .auto: return s.hasGemini ? "Gemini STT" : "Apple STT"
    }
  }
  var body: some View {
    GlassEffectContainer {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 8) {
          Circle()
            .fill(Color.red)
            .frame(width: 8, height: 8)
            .scaleEffect(pulse ? 1.2 : 0.85)
            .opacity(pulse ? 1 : 0.65)
            .animation(.easeInOut(duration: 0.65).repeatForever(autoreverses: true), value: pulse)
            .onAppear { pulse = true }
          MicWaveform(level: s.voiceLevel)
          Text(preview.isEmpty ? "Listening…" : preview)
            .font(.system(size: 13.5, weight: preview.isEmpty ? .medium : .regular))
            .foregroundStyle(preview.isEmpty ? .secondary : .primary)
            .lineLimit(2)
            .truncationMode(.head)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        HStack(spacing: 6) {
          Text("⌥⇧D to paste · Esc to cancel")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.secondary)
          Spacer(minLength: 4)
          Text(backendTag)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(.primary.opacity(0.08), in: Capsule())
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .frame(width: 344)
      .fixedSize(horizontal: false, vertical: true)
      .glassEffect(.regular, in: .rect(cornerRadius: 20))
    }
    .onGeometryChange(for: CGSize.self) {
      $0.size
    } action: { size in
      resize?(size)
    }
  }
}
