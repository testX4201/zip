import AppKit
import SwiftUI

struct ZipSurface: View {
  @ObservedObject var s: Session
  let resize: (CGSize) -> Void
  init(_ session: Session, resize: @escaping (CGSize) -> Void) {
    self.s = session
    self.resize = resize
  }
  var body: some View {
    Group {
      if let request = s.approval {
        ReviewPanel(approval: request, decide: s.approve).id(request.id).fixedSize()
      } else if s.prefs {
        Connect(
          model: s.model, testEngine: s.verifyConnection ? s.engine : nil, onUse: s.connect,
          back: { s.prefs = false })
      } else if s.expanded {
        WorkspaceView(s).frame(width: 756, height: 536)
      } else {
        QuickPrompt(s: s, live: s.live)
      }
    }
    .fixedSize()
    .background(Color(red: 0.036, green: 0.060, blue: 0.108).opacity(0.47))
    .glassEffect(.regular, in: .rect(cornerRadius: 25))
    .clipShape(.rect(cornerRadius: 25))
    .overlay(
      RoundedRectangle(cornerRadius: 25).strokeBorder(.white.opacity(0.16), lineWidth: 0.7)
        .allowsHitTesting(false)
    )
    .preferredColorScheme(.dark)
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
        .foregroundStyle(.white.opacity(hovered ? 1 : 0.76)).frame(width: 27, height: 27)
        .background(.white.opacity(hovered ? 0.12 : 0), in: Circle())
        .contentShape(Circle())
    }.buttonStyle(.plain).onHover { hovered = $0 }.help(help).accessibilityLabel(help)
  }
}

private struct ReplyText: View {
  let text: String
  @State private var measured: CGFloat = 24
  var body: some View {
    ScrollView {
      Text(text).font(.system(size: 14)).lineSpacing(3).textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) {
          $0.size.height
        } action: {
          measured = $0
        }
    }.frame(height: min(184, max(19, ceil(measured) + 1))).scrollBounceBehavior(.basedOnSize)
  }
}

struct QuickPrompt: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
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
    if busy { return s.choosing ? "Choose a window…" : "Working…" }
    if s.mode == .point { return "What should I highlight?" }
    if s.mode == .draft { return "Describe your draft…" }
    return s.turns.isEmpty ? "Ask Zip anything…" : "Ask a follow-up…"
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
      Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
        .frame(width: 32, height: 32).foregroundStyle(.white)
        .contentTransition(.symbolEffect(.replace))
    }.buttonStyle(.plain)
      .glassEffect(.regular.tint(color).interactive(), in: .circle)
      .accessibilityLabel(label).help(label)
  }
  private var inputRow: some View {
    HStack(spacing: 10) {
      Badge(size: 28)
      TextField(
        "", text: $s.input, prompt: Text(hint).foregroundColor(.white.opacity(0.64)),
        axis: .vertical
      )
      .accessibilityLabel("Ask Zip").textFieldStyle(.plain).font(.system(size: 16))
      .lineLimit(1...3).focused($focused).disabled(busy)
      .onSubmit { s.run() }
      .onKeyPress(keys: [.return]) { press in
        guard !press.modifiers.contains(.shift) else { return .ignored }
        s.run()
        return .handled
      }
      if busy {
        primary("stop.fill", "Stop", color: tone) { s.stop() }
      } else if s.listening {
        primary("waveform", "Finish dictation", color: .orange) { s.endDictation() }
      } else if hasInput {
        if live.waiting {
          MiniIcon("stop.fill", "Stop reply") { s.stop() }
        } else {
          MiniIcon("mic.fill", "Dictate") { s.dictate() }
        }
        primary("arrow.up", live.active ? "Keep reply" : "Run", color: tone) { s.run() }
      } else {
        primary("mic.fill", "Dictate", color: tone) { s.dictate() }
      }
    }.padding(.horizontal, 3).frame(minHeight: 36)
  }
  private var tools: some View {
    HStack(spacing: 4) {
      Menu {
        Button("Choose window…", systemImage: "macwindow") { s.chooseWindow() }
        Button("Attach image…", systemImage: "photo") { s.chooseFile() }
        Button("Try sample invoices", systemImage: "doc.text") { s.sample() }
        Button("Try a command", systemImage: "text.bubble") {
          s.mode = .ask
          s.input = "label Hello from Zip"
          s.focusTick += 1
        }
      } label: {
        Image(systemName: "plus").font(.system(size: 14, weight: .medium)).frame(
          width: 27, height: 27
        ).contentShape(Circle())
      }.menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize().help(
        "Add a window or image"
      ).accessibilityLabel("Add").disabled(busy)
      if s.isConnected {
        Button {
          openSettings()
        } label: {
          HStack(spacing: 6) {
            Circle().fill(.mint).frame(width: 6, height: 6)
            Text(s.model.label).lineLimit(1)
          }
        }.buttonStyle(.plain).help("Fireworks settings").disabled(busy)
      } else {
        Button(action: openSettings) {
          Label("Connect Fireworks", systemImage: "bolt.fill").labelStyle(.titleAndIcon)
        }.buttonStyle(.plain).disabled(busy)
      }
      if s.mode != .ask {
        Button {
          s.mode = .ask
        } label: {
          HStack(spacing: 4) {
            Text(s.mode.rawValue)
            Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
          }
          .padding(.horizontal, 7).padding(.vertical, 3)
          .background(.white.opacity(0.11), in: Capsule())
        }
        .buttonStyle(.plain)
        .help("Switch back to Ask")
        .accessibilityLabel("Mode \(s.mode.rawValue), switch to Ask")
        .disabled(busy)
      }
      Spacer(minLength: 4)
      if !s.turns.isEmpty || s.photo != nil || hasInput {
        MiniIcon("square.and.pencil", "New conversation") {
          s.clear()
          s.focusTick += 1
        }
      }
      if s.pinned { MiniIcon("pin.fill", "Unpin") { s.pinned = false } }
      MiniIcon("arrow.up.left.and.arrow.down.right", "Open workspace") { s.expanded = true }
      Menu {
        if busy || s.listening || live.waiting { Button("Stop") { s.stop() } }
        Button("New conversation") {
          s.clear()
          s.focusTick += 1
        }
        Toggle("Keep open", isOn: $s.pinned)
        Picker("Mode", selection: $s.mode) {
          ForEach(Mode.allCases) { m in Text(m.rawValue).tag(m) }
        }.disabled(busy)
        Divider()
        if s.isConnected {
          Text(s.timing)
          Button("Change connection…") { openSettings() }
          Button("Disconnect") { s.disconnect() }
          Button("Forget saved key", role: .destructive) { s.disconnect(true) }
        } else {
          Button("Connect Fireworks…") { openSettings() }
        }
        Divider()
        if s.hotkey.enabled { Text("Show or stop Zip     ⌥⇧Space") }
        Button("Quit Zip") { NSApp.terminate(nil) }
      } label: {
        Image(systemName: "ellipsis").font(.system(size: 15, weight: .bold)).frame(
          width: 27, height: 27
        ).contentShape(Circle())
      }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().accessibilityLabel("More")
        .help("More")
    }.font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.76))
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
              Text(shot.name).fontWeight(.medium).lineLimit(1)
              Text(s.point?.text ?? (shot.source == nil ? "Image" : "Selected window")).lineLimit(1)
                .foregroundStyle(.secondary)
            }
          }
        }.buttonStyle(.plain).help("Inspect in workspace")
        Spacer(minLength: 2)
        if let target = shot.source {
          if s.point != nil {
            MiniIcon("scope", "Show on Mac") { s.highlight() }
            MiniIcon("hand.tap", "Review click") { s.press() }
          }
          MiniIcon("arrow.clockwise", "Refresh") { s.capture(target.filter) }
        }
        MiniIcon("xmark", "Detach and clear") { s.setPhoto(nil) }
      }.font(.system(size: 12)).disabled(busy).padding(8).background(
        .white.opacity(0.07), in: .rect(cornerRadius: 13))
    }
  }
  @ViewBuilder private var details: some View {
    if !status.isEmpty {
      HStack(spacing: 6) {
        Text(status).font(.callout).foregroundStyle(
          s.failure.isEmpty && live.message.isEmpty ? Color.secondary : .orange
        )
        .fixedSize(horizontal: false, vertical: true).frame(
          maxWidth: .infinity, alignment: .leading)
        MiniIcon("xmark.circle", "Dismiss message") {
          s.failure = ""
          live.message = ""
          s.info = ""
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
    VStack(alignment: .leading, spacing: 9) {
      inputRow
      attachment
      details
      Rectangle().fill(.white.opacity(0.13)).frame(height: 0.6).padding(.horizontal, 3)
      tools
    }.padding(.horizontal, 13).padding(.top, 12).padding(.bottom, 9)
      .frame(width: 390).fixedSize(horizontal: false, vertical: true)
      .background(
        LinearGradient(
          colors: [Color.blue.opacity(0.105), .clear], startPoint: .topLeading,
          endPoint: .bottomTrailing)
      )
      .task {
        try? await Task.sleep(for: .milliseconds(45))
        if !Task.isCancelled { focused = true }
      }
      .onChange(of: s.focusTick) { focused = true }
      .onChange(of: s.mode) { focused = true }
  }
}
