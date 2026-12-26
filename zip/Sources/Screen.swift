import AppKit
import SwiftUI

private let zipAccent = Color(red: 0.14, green: 0.49, blue: 1.0)

struct WorkspacePillStyle: ButtonStyle {
  var prominent: Bool = false
  var compact: Bool = false
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: compact ? 12 : 13.5, weight: prominent ? .semibold : .medium))
      .foregroundStyle(prominent ? Color.white : Color.primary)
      .padding(.horizontal, compact ? 11 : 15)
      .padding(.vertical, compact ? 5.5 : 8)
      .background(
        prominent ? AnyShapeStyle(zipAccent) : AnyShapeStyle(.primary.opacity(0.07)),
        in: Capsule()
      )
      .overlay(
        Capsule()
          .strokeBorder(
            prominent ? Color.white.opacity(0.18) : .primary.opacity(0.12),
            lineWidth: 1
          )
      )
      .opacity(configuration.isPressed ? 0.82 : 1)
      .scaleEffect(configuration.isPressed ? 0.97 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct WorkspaceIconButton: View {
  let icon: String
  let name: String
  var active: Bool = false
  var tint: Color = zipAccent
  let action: () -> Void
  @State private var hovered = false
  init(
    _ icon: String, _ name: String, active: Bool = false, tint: Color = zipAccent,
    _ action: @escaping () -> Void
  ) {
    self.icon = icon
    self.name = name
    self.active = active
    self.tint = tint
    self.action = action
  }
  var body: some View {
    Button(action: action) {
      Image(systemName: icon)
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(active ? tint : .primary.opacity(hovered ? 0.96 : 0.72))
        .frame(width: 28, height: 28)
        .background(
          active
            ? tint.opacity(0.15)
            : .primary.opacity(hovered ? 0.10 : 0.045),
          in: Circle()
        )
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .onHover { hovered = $0 }
    .help(name)
    .accessibilityLabel(name)
  }
}

struct PermissionBanner: View {
  let issue: PermissionIssue
  let message: String
  var compact: Bool = false
  let onResetAndOpen: () -> Void
  let onReopen: () -> Void
  let onDismiss: () -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 7 : 8) {
      HStack(alignment: .top, spacing: 7) {
        Image(systemName: "lock.shield.fill")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.orange)
          .padding(.top, 1)
        VStack(alignment: .leading, spacing: 2) {
          Text(issue.title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(.primary)
          Text(message)
            .font(.system(size: compact ? 12 : 12.5))
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 4)
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(.secondary)
            .frame(width: 20, height: 20)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help("Dismiss")
        .accessibilityLabel("Dismiss")
      }
      HStack(spacing: 8) {
        Button(action: onResetAndOpen) {
          Label("Reset & Open Settings", systemImage: "gearshape")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(zipAccent, in: Capsule())
        }
        .buttonStyle(.plain)
        Button(action: onReopen) {
          Label("Reopen Zip", systemImage: "arrow.clockwise")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(.primary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(.primary.opacity(0.08), in: Capsule())
        }
        .buttonStyle(.plain)
        Spacer(minLength: 0)
      }
    }
    .padding(.horizontal, compact ? 10 : 12)
    .padding(.vertical, compact ? 9 : 10)
    .background(.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .strokeBorder(.orange.opacity(0.28), lineWidth: 1)
    )
  }
}

struct Attachment: View {
  @ObservedObject var s: Session
  var shot: Snapshot
  @State private var picture: NSImage
  init(_ s: Session, _ shot: Snapshot) {
    self.s = s
    self.shot = shot
    _picture = State(initialValue: shot.preview)
  }
  var body: some View {
    let size = picture.size
    VStack(spacing: 10) {
      HStack(spacing: 6) {
        Image(systemName: shot.source == nil ? "photo" : "macwindow")
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(.secondary)
        Text(shot.name)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.primary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        if let src = shot.source {
          WorkspaceIconButton("arrow.clockwise", "Refresh snapshot") {
            if let filter = src.filter {
              s.capture(filter)
            } else {
              s.captureWholeScreen()
            }
          }
        }
        WorkspaceIconButton("xmark", "Remove and clear conversation") { s.setPhoto(nil) }
      }
      GeometryReader { proxy in
        let safeW = max(1, size.width)
        let safeH = max(1, size.height)
        let scale = min(proxy.size.width / safeW, proxy.size.height / safeH)
        let w = safeW * scale
        let h = safeH * scale
        ZStack(alignment: .topLeading) {
          Image(nsImage: picture)
            .resizable()
            .frame(width: w, height: h)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(.primary.opacity(0.10), lineWidth: 0.5)
            )
          if let r = s.point?.rect {
            RoundedRectangle(cornerRadius: 6)
              .fill(zipAccent.opacity(0.16))
              .overlay(RoundedRectangle(cornerRadius: 6).stroke(zipAccent, lineWidth: 2.5))
              .frame(width: r.width * w + 12, height: r.height * h + 8)
              .offset(x: r.minX * w - 6, y: r.minY * h - 4)
              .animation(.smooth(duration: 0.2), value: r)
          }
        }
        .frame(width: proxy.size.width, height: proxy.size.height)
      }
      if s.point != nil, shot.source != nil {
        HStack(spacing: 8) {
          Button("Show", systemImage: "scope") { s.highlight() }
            .buttonStyle(WorkspacePillStyle(prominent: false, compact: true))
          Button("Click…", systemImage: "hand.tap") { s.press() }
            .buttonStyle(WorkspacePillStyle(prominent: true, compact: true))
        }
        .disabled(s.working)
      } else {
        Text(shot.source == nil ? "Attached image" : "Window · Updates during tasks")
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    }
    .padding(12)
    .frame(width: 248)
    .frame(maxHeight: .infinity)
    .background(.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .strokeBorder(.primary.opacity(0.09), lineWidth: 1)
    )
  }
}

struct Dialogue: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  func ask(_ t: String) -> some View {
    HStack {
      Spacer(minLength: 88)
      Text(t)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(.white)
        .textSelection(.enabled)
        .padding(.vertical, 8)
        .padding(.horizontal, 13)
        .background(zipAccent, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .fixedSize(horizontal: false, vertical: true)
    }
  }
  func text(_ t: String) -> some View {
    MarkdownInline(t)
      .font(.system(size: 14.5))
      .foregroundStyle(.primary)
      .lineSpacing(4)
      .textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
  func stamp(_ title: String, _ ms: Int? = nil, copyText: String? = nil) -> some View {
    HStack(spacing: 7) {
      Wing().fill(zipAccent).frame(width: 15, height: 12.5)
      Text(title)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(.primary)
      if let ms {
        Text("·  \(ms) ms")
          .font(.caption.monospacedDigit())
          .foregroundStyle(.secondary)
      }
      Spacer(minLength: 8)
      if let copyText, !copyText.isEmpty {
        Button {
          s.copy(copyText)
        } label: {
          Label("Copy", systemImage: "doc.on.doc")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .help("Copy reply")
      }
    }
  }
  @ViewBuilder var empty: some View {
    if s.photo != nil {
      VStack(alignment: .leading, spacing: 12) {
        Text("What do you need?")
          .font(.system(size: 21, weight: .bold))
          .foregroundStyle(.primary)
        Text(
          s.isConnected
            ? "Zip will include this snapshot with your prompts."
            : "Point finds exact words on this Mac. Connect Fireworks for visual questions and drafts."
        )
        .font(.system(size: 14))
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        if s.photo?.name == "Sample invoices" {
          HStack(spacing: 8) {
            Button("Find 14 Jan", systemImage: "scope") {
              s.mode = .point
              s.input = "14 Jan"
              s.liveEdit()
            }
            .buttonStyle(WorkspacePillStyle(prominent: false, compact: true))
            if s.isConnected {
              Button("Draft a reminder", systemImage: "envelope") {
                s.mode = .draft
                s.input = "Remind the client with the earliest unpaid invoice."
              }
              .buttonStyle(WorkspacePillStyle(prominent: false, compact: true))
            }
          }
        }
      }
      .padding(.top, 8)
    }
  }
  var body: some View {
    ScrollViewReader { scroller in
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          ForEach(s.turns) { turn in
            VStack(alignment: .leading, spacing: 8) {
              ask(turn.question)
              stamp(
                turn.local ? "On this Mac" : "Zip",
                turn.timing,
                copyText: turn.mode == .point ? nil : turn.answer
              )
              if turn.mode == .draft && s.turns.last?.id == turn.id && !s.editing.isEmpty {
                TextField("Draft", text: $s.editing, axis: .vertical)
                  .lineLimit(3...12)
                  .textFieldStyle(.plain)
                  .font(.system(size: 14.5))
                  .foregroundStyle(.primary)
                  .padding(12)
                  .background(
                    .primary.opacity(0.05),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                  )
                  .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                      .strokeBorder(.primary.opacity(0.12), lineWidth: 1)
                  )
                HStack(spacing: 8) {
                  Button("Copy") { s.copy(s.editing) }
                    .buttonStyle(WorkspacePillStyle(prominent: false, compact: true))
                  Button("Open in Mail", systemImage: "envelope") { s.handoff() }
                    .buttonStyle(WorkspacePillStyle(prominent: true, compact: true))
                }
                Text("Review and send in your mail app.")
                  .font(.caption)
                  .foregroundStyle(.secondary)
              } else {
                text(turn.answer)
              }
            }
          }
          if s.working && !s.current.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              ask(s.current)
              if s.stream.isEmpty {
                HStack(spacing: 7) {
                  ProgressView().controlSize(.small)
                  Text("Working…").font(.caption).foregroundStyle(.secondary)
                }
              } else {
                stamp("Zip")
                text(s.stream)
              }
            }
          } else if live.active {
            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 7) {
                stamp(
                  live.waiting
                    && live.prompt != s.input.trimmingCharacters(in: .whitespacesAndNewlines)
                    ? "Updating" : "Zip", live.first)
                if live.waiting { ProgressView().controlSize(.small) }
              }
              if !live.preview.isEmpty {
                text(live.preview)
                if !live.waiting {
                  HStack(spacing: 8) {
                    Button("Copy", systemImage: "doc.on.doc") { s.copy(live.preview) }
                      .buttonStyle(WorkspacePillStyle(prominent: false, compact: true))
                    Button(s.intent == .draft ? "Review draft" : "Keep reply", systemImage: "return")
                    { s.run() }
                      .buttonStyle(WorkspacePillStyle(prominent: true, compact: true))
                  }
                }
              }
            }
          } else if s.turns.isEmpty {
            empty
          }
          Color.clear.frame(height: 1).id("tail")
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize)
      .onChange(of: s.turns.count) { scroller.scrollTo("tail", anchor: .bottom) }
      .onChange(of: live.active) { scroller.scrollTo("tail", anchor: .bottom) }
      .onChange(of: s.working) { scroller.scrollTo("tail", anchor: .bottom) }
      .onChange(of: live.preview.count / 64) { _, _ in
        if !s.turns.isEmpty { scroller.scrollTo("tail", anchor: .bottom) }
      }
    }
  }
}

struct Composer: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  @ObservedObject var talk: Talk
  @FocusState private var focused: Bool
  private var busy: Bool { s.working || live.committed || s.choosing }
  private var hasInput: Bool { !s.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  var status: String {
    if s.listening { return "Dictating…" }
    if s.talk.active { return s.talk.speaking ? "Zip is talking" : "Live Talk active" }
    if s.choosing { return "Choose a window" }
    if s.working || live.committed { return "Working" }
    if !s.route.isEmpty { return "Return to continue" }
    if s.intent == .point && s.point != nil { return "Found “" + (s.point?.text ?? "") + "”" }
    if live.active {
      return live.waiting ? "Responding as you type" : "Return to keep · Esc to stop"
    }
    if s.isConnected { return "Live · Fireworks" }
    return "Local only"
  }
  var body: some View {
    VStack(spacing: 8) {
      HStack(spacing: 9) {
        Picker("Request", selection: $s.mode) {
          ForEach(Mode.allCases) { m in Text(m.rawValue).tag(m) }
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .fixedSize()
        .disabled(busy)
        Spacer()
        HStack(spacing: 6) {
          Circle()
            .fill(
              s.listening
                ? Color.red
                : s.talk.active ? Color.orange : s.isConnected ? Color.green : Color.secondary
            )
            .frame(width: 7, height: 7)
          Text(status)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
      }
      .padding(.horizontal, 4)
      HStack(spacing: 8) {
        Menu {
          Button("Active window", systemImage: "macwindow.onmacwindow") {
            s.captureActiveWindowNow()
          }
          Button("Whole screen", systemImage: "rectangle.inset.filled") { s.captureWholeScreen() }
          Button("Choose window…", systemImage: "macwindow") { s.chooseWindow() }
          Button("Attach image…", systemImage: "photo") { s.chooseFile() }
          Button("Paste image", systemImage: "doc.on.clipboard") {
            if !s.pasteImage() { s.info = "There’s no picture on the clipboard." }
          }
          Divider()
          Button("Try sample invoices", systemImage: "doc.text") { s.sample() }
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(.primary.opacity(0.75))
            .frame(width: 28, height: 28)
            .background(.primary.opacity(0.06), in: Circle())
        }
        .menuIndicator(.hidden)
        .menuStyle(.borderlessButton)
        .fixedSize()
        .help("Attach a snapshot or image")
        .disabled(busy)
        TextField(
          "", text: $s.input, prompt: Text(s.canSteer ? "What should change?" : s.mode.hint).foregroundStyle(.secondary),
          axis: .vertical
        )
        .textFieldStyle(.plain)
        .font(.system(size: 14.5))
        .foregroundStyle(.primary)
        .focused($focused)
        .lineLimit(1...4)
        .onSubmit { s.run() }
        .onKeyPress(keys: [.return]) { press in
          if press.modifiers.contains(.shift) { return .ignored }
          s.run()
          return .handled
        }
        .onKeyPress(.upArrow) {
          guard s.input.isEmpty || s.cyclingHistory, !s.promptHistory.isEmpty else {
            return .ignored
          }
          s.historyUp()
          return .handled
        }
        .onKeyPress(.downArrow) {
          guard s.cyclingHistory else { return .ignored }
          s.historyDown()
          return .handled
        }
        .disabled(busy && !s.canSteer)
        if live.active && !live.committed {
          WorkspaceIconButton("stop.fill", "Stop reply (Esc)") { s.stop() }
        }
        if !busy {
          WorkspaceIconButton(
            "mic.fill",
            s.listening ? "Finish dictation (⌥⇧D)" : "Dictate (⌥⇧D)",
            active: s.listening,
            tint: .red
          ) { s.dictate() }
        }
        if s.hasGemini && (!busy || s.talk.active) {
          WorkspaceIconButton(
            "waveform",
            s.talk.active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)",
            active: s.talk.active,
            tint: .orange
          ) { s.toggleTalk() }
        }
        if busy {
          Button {
            s.stop()
          } label: {
            Image(systemName: "stop.fill")
              .font(.system(size: 12, weight: .bold))
              .foregroundStyle(.white)
              .frame(width: 30, height: 30)
              .background(Color.red.opacity(0.86), in: Circle())
          }
          .buttonStyle(.plain)
          .help("Stop")
          .accessibilityLabel("Stop")
        } else {
          Button {
            s.run()
          } label: {
            Image(systemName: "arrow.up")
              .font(.system(size: 14, weight: .bold))
              .foregroundStyle(.white)
              .frame(width: 30, height: 30)
              .background(
                hasInput ? zipAccent : zipAccent.opacity(0.35),
                in: Circle()
              )
          }
          .buttonStyle(.plain)
          .disabled(!hasInput)
          .help("Send prompt")
          .accessibilityLabel("Send prompt")
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .background(
        .primary.opacity(0.055),
        in: RoundedRectangle(cornerRadius: 22, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 22, style: .continuous)
          .strokeBorder(
            focused ? zipAccent.opacity(0.45) : .primary.opacity(0.12),
            lineWidth: 1
          )
          .allowsHitTesting(false)
      )
      TalkStrip(talk: s.talk) { s.talk.end() }
    }
    .task {
      try? await Task.sleep(for: .milliseconds(45))
      if !Task.isCancelled { focused = true }
    }
    .onChange(of: s.focusTick) { focused = true }
    .onChange(of: s.mode) { focused = true }
  }
}

struct WorkspaceView: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  @ObservedObject private var access = Access.shared
  init(_ s: Session) {
    self.s = s
    self.live = s.live
  }
  var empty: Bool { s.turns.isEmpty && !live.active && s.photo == nil && !s.working }
  private var noticeText: String {
    if !s.failure.isEmpty { return s.failure }
    if !live.message.isEmpty { return live.message }
    if !s.info.isEmpty { return s.info }
    return ""
  }
  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 9) {
        Badge(size: 26)
        Text("Zip")
          .font(.system(size: 17, weight: .bold))
          .foregroundStyle(.primary)
        Spacer()
        if s.isConnected {
          Menu {
            ForEach(Model.allCases) { item in
              Button {
                s.model = item
              } label: {
                Label(item.label, systemImage: item == s.model ? "checkmark" : "circle")
              }
            }
            Divider()
            Picker("Thinking", selection: $s.thinking) {
              ForEach(ThinkingMode.allCases) { t in Text(t.label).tag(t) }
            }
            Picker("Autonomy", selection: $s.trust) {
              ForEach(TrustMode.allCases) { m in Text(m.label).tag(m) }
            }
            Divider()
            Button(
              s.listening ? "Finish dictation (⌥⇧D)" : "Dictate (⌥⇧D)", systemImage: "mic.fill"
            ) { s.dictate() }
            if s.hasGemini {
              Button(
                s.talk.active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)", systemImage: "waveform"
              ) { s.toggleTalk() }
            }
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
            Divider()
            Menu("Permissions") {
              Text("Screen Recording: " + (access.screen ? "On" : "Off"))
              Text("Accessibility: " + (access.control ? "On" : "Off"))
              Divider()
              Button("Reset & Open Screen Recording…") { s.fixPermission(.screenRecording) }
              Button("Reset & Open Accessibility…") { s.fixPermission(.accessibility) }
              Button("Reopen Zip") { s.reopenApp() }
            }
            Divider()
            if !s.timing.isEmpty { Text(s.timing) }
            Button("Change connection…") {
              s.stop()
              s.prefs = true
            }
            Button("Disconnect") { s.disconnect() }
            Button("Forget saved key", role: .destructive) { s.disconnect(true) }
          } label: {
            Label(s.model.label, systemImage: "bolt.fill")
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(.primary)
          }
          .fixedSize()
          .menuStyle(.borderlessButton)
          .padding(.vertical, 5)
          .padding(.horizontal, 11)
          .background(.primary.opacity(0.06), in: Capsule())
          .overlay(Capsule().strokeBorder(.primary.opacity(0.10), lineWidth: 1))
        } else {
          Button("Connect Fireworks") {
            s.stop()
            s.prefs = true
          }
          .buttonStyle(WorkspacePillStyle(prominent: true, compact: true))
        }
        if let missing = access.missing {
          Button {
            s.fixPermission(missing)
          } label: {
            Image(systemName: "lock.shield.fill")
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(.orange)
              .frame(width: 28, height: 28)
              .background(.orange.opacity(0.14), in: Circle())
              .contentShape(Circle())
          }
          .buttonStyle(.plain)
          .help("\(missing.title) — Reset & Open Settings")
          .accessibilityLabel("\(missing.title) — Reset & Open Settings")
        }
        if s.hasGemini {
          WorkspaceIconButton(
            "waveform",
            s.talk.active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)",
            active: s.talk.active,
            tint: .orange
          ) {
            s.toggleTalk()
          }
        }
        Menu {
          Button(
            s.listening ? "Finish dictation (⌥⇧D)" : "Dictate (⌥⇧D)", systemImage: "mic.fill"
          ) { s.dictate() }
          if s.hasGemini {
            Button(
              s.talk.active ? "End Talk (⌥⇧T)" : "Talk to Zip (⌥⇧T)", systemImage: "waveform"
            ) { s.toggleTalk() }
          }
          Divider()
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
        } label: {
          Image(systemName: s.speakReplies ? "speaker.wave.2.fill" : "speaker.wave.1")
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(s.speakReplies ? zipAccent : .primary.opacity(0.72))
            .frame(width: 28, height: 28)
            .background(
              s.speakReplies ? zipAccent.opacity(0.15) : .primary.opacity(0.045),
              in: Circle()
            )
            .contentShape(Circle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Voice & spoken replies")
        .accessibilityLabel("Voice & spoken replies")
        WorkspaceIconButton(
          s.pinned ? "pin.fill" : "pin",
          "Keep open when switching apps",
          active: s.pinned
        ) {
          s.pinned.toggle()
        }
        WorkspaceIconButton("arrow.down.right.and.arrow.up.left", "Compact view") {
          s.expanded = false
        }
        WorkspaceIconButton("square.and.pencil", "New conversation") {
          s.clear()
          s.focusTick += 1
        }
      }
      .padding(.horizontal, 18)
      .padding(.top, 14)
      .padding(.bottom, 12)

      Rectangle()
        .fill(.primary.opacity(0.08))
        .frame(height: 1)

      Group {
        if empty {
          VStack(spacing: 14) {
            Spacer()
            Badge(size: 46)
            Text(s.isConnected ? "Start anywhere." : "Ask. Then act.")
              .font(.system(size: 30, weight: .bold))
              .tracking(-0.8)
              .foregroundStyle(.primary)
            Text(
              s.isConnected
                ? "Control Chrome, run commands, or ask anything on your Mac."
                : "Run local commands right away, or connect Fireworks for autonomous desktop help."
            )
            .font(.system(size: 14.5))
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 400)
            HStack(spacing: 10) {
              if !s.isConnected {
                Button("Connect Fireworks") {
                  s.stop()
                  s.prefs = true
                }
                .buttonStyle(WorkspacePillStyle(prominent: true))
              } else {
                Button("Choose window", systemImage: "macwindow") { s.chooseWindow() }
                  .buttonStyle(WorkspacePillStyle(prominent: true))
              }
              Button("Try a command") {
                s.input = "label Hello from Zip"
                s.focusTick += 1
              }
              .buttonStyle(WorkspacePillStyle(prominent: false))
            }
            .padding(.top, 4)
            if s.hotkey.enabled {
              Text("⌥⇧Space Show Zip   ·   ⌥⇧D Dictate anywhere   ·   ⌥⇧T Live Talk")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.top, 4)
            }
            Spacer()
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .padding(.horizontal, 24)
        } else {
          HStack(spacing: 14) {
            if let shot = s.photo { Attachment(s, shot).id(shot.id) }
            Dialogue(s: s, live: live)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .padding(.horizontal, 18)
          .padding(.vertical, 10)
        }
      }

      if !s.route.isEmpty && !s.working {
        HStack(spacing: 8) {
          Image(systemName: "macwindow").foregroundStyle(zipAccent)
          Text(s.route).font(.system(size: 13, weight: .medium)).foregroundStyle(.primary).lineLimit(1)
          Spacer()
          Text("Opensky").foregroundStyle(.secondary).font(.caption)
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 8)
      }

      if let issue = s.permissionIssue {
        PermissionBanner(
          issue: issue,
          message: noticeText.isEmpty ? (SightError.screenRecording.localizedDescription) : noticeText,
          compact: false,
          onResetAndOpen: { s.fixPermission(issue) },
          onReopen: { s.reopenApp() },
          onDismiss: { s.dismissNotices() }
        )
        .padding(.horizontal, 18)
        .padding(.bottom, 10)
      } else if !noticeText.isEmpty {
        HStack(spacing: 8) {
          Image(
            systemName: s.failure.isEmpty && live.message.isEmpty
              ? "info.circle.fill" : "exclamationmark.triangle.fill"
          )
          .font(.system(size: 13))
          .foregroundStyle(s.failure.isEmpty && live.message.isEmpty ? Color.secondary : .orange)
          Text(noticeText)
            .font(.system(size: 12.5))
            .foregroundStyle(.primary)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 4)
          Button {
            s.dismissNotices()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(.secondary)
          }
          .buttonStyle(.plain)
          .help("Dismiss")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(.primary.opacity(0.10), lineWidth: 1)
        )
        .padding(.horizontal, 18)
        .padding(.bottom, 10)
      }

      Rectangle()
        .fill(.primary.opacity(0.08))
        .frame(height: 1)

      Composer(s: s, live: live, talk: s.talk)
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 14)
    }
    .frame(minWidth: 650, minHeight: 490)
  }
}
