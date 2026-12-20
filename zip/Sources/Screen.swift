import AppKit
import SwiftUI

struct HostWindow: NSViewRepresentable {
  let attach: (NSWindow) -> Void
  func makeNSView(context: Context) -> NSView {
    let v = NSView()
    DispatchQueue.main.async { if let window = v.window { attach(window) } }
    return v
  }
  func updateNSView(_ view: NSView, context: Context) {}
}
struct LaunchAction: ButtonStyle {
  var main: Bool
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
      .padding(.horizontal, 18).frame(height: 41)
      .background(
        LinearGradient(
          colors: main
            ? [Color(red: 0.23, green: 0.57, blue: 1), Color(red: 0.07, green: 0.27, blue: 0.99)]
            : [Color.white.opacity(0.19), Color.white.opacity(0.08)], startPoint: .top,
          endPoint: .bottom), in: Capsule()
      )
      .overlay(Capsule().strokeBorder(.white.opacity(0.31)))
      .shadow(color: main ? .blue.opacity(0.28) : .black.opacity(0.09), radius: 9, y: 4)
      .scaleEffect(configuration.isPressed ? 0.95 : 1)
      .animation(.snappy(duration: 0.14), value: configuration.isPressed)
  }
}
struct HeaderButton: View {
  let icon: String
  let name: String
  let action: () -> Void
  init(_ icon: String, _ name: String, _ action: @escaping () -> Void) {
    self.icon = icon
    self.name = name
    self.action = action
  }
  var body: some View {
    Button(action: action) {
      Image(systemName: icon).frame(width: 22, height: 22).font(.system(size: 14, weight: .medium))
    }
    .buttonStyle(.glass).buttonBorderShape(.circle).help(name).accessibilityLabel(name)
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
    VStack(spacing: 12) {
      HStack {
        Image(systemName: shot.source == nil ? "photo" : "macwindow")
        Text(shot.name).lineLimit(1).truncationMode(.middle).fontWeight(.medium)
        Spacer()
        if let src = shot.source {
          HeaderButton("arrow.clockwise", "Refresh snapshot") { s.capture(src.filter) }
        }
        HeaderButton("xmark", "Remove and clear conversation") { s.setPhoto(nil) }
      }
      GeometryReader { proxy in
        let scale = min(proxy.size.width / size.width, proxy.size.height / size.height)
        let w = size.width * scale
        let h = size.height * scale
        ZStack(alignment: .topLeading) {
          Image(nsImage: picture).resizable().frame(width: w, height: h).clipShape(
            RoundedRectangle(cornerRadius: 10))
          if let r = s.point?.rect {
            RoundedRectangle(cornerRadius: 6).fill(Color.blue.opacity(0.15))
              .overlay(RoundedRectangle(cornerRadius: 6).stroke(.blue, lineWidth: 2.5))
              .frame(width: r.width * w + 12, height: r.height * h + 8)
              .offset(x: r.minX * w - 6, y: r.minY * h - 4)
              .animation(.smooth(duration: 0.2), value: r)
          }
        }.frame(width: proxy.size.width, height: proxy.size.height)
      }
      if s.point != nil, shot.source != nil {
        HStack {
          Button("Show on Mac", systemImage: "scope") { s.highlight() }.buttonStyle(.glass)
            .foregroundStyle(.white)
          Button("Click…", systemImage: "hand.tap") { s.press() }.buttonStyle(.glassProminent)
        }.disabled(s.working)
      } else {
        Text(shot.source == nil ? "Attached image" : "Window · Updates during tasks").font(.caption)
          .foregroundStyle(.secondary)
      }
    }.padding(14).frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 21))
      .overlay(RoundedRectangle(cornerRadius: 21).strokeBorder(.white.opacity(0.10)))
  }
}
struct Dialogue: View {
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  func ask(_ t: String) -> some View {
    HStack {
      Spacer(minLength: 16)
      Text(t).font(.system(size: 14, weight: .medium)).textSelection(.enabled).padding(.vertical, 9)
        .padding(.horizontal, 14).background(
          Color.blue.opacity(0.25), in: RoundedRectangle(cornerRadius: 18)
        ).fixedSize(horizontal: false, vertical: true)
    }
  }
  func text(_ t: String) -> some View {
    Text(t).font(.system(size: 16)).lineSpacing(4).textSelection(.enabled).fixedSize(
      horizontal: false, vertical: true
    ).frame(maxWidth: .infinity, alignment: .leading)
  }
  func stamp(_ title: String, _ ms: Int? = nil) -> some View {
    HStack(spacing: 7) {
      Wing().fill(.cyan).frame(width: 18, height: 15)
      Text(title).font(.system(size: 13, weight: .semibold))
      if let ms { Text("·  \(ms) ms").font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
    }
  }
  @ViewBuilder var empty: some View {
    if s.photo != nil {
      VStack(alignment: .leading, spacing: 14) {
        Text("What do you need?").font(.title2.bold())
        Text(
          s.isConnected
            ? "Zip will include this image with your prompts."
            : "Point finds exact words on this Mac. Connect for visual questions and drafts."
        ).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if s.photo?.name == "Sample invoices" {
          Button("Find 14 Jan", systemImage: "scope") {
            s.mode = .point
            s.input = "14 Jan"
            s.liveEdit()
          }.buttonStyle(.glass).foregroundStyle(.white)
          if s.isConnected {
            Button("Draft a reminder", systemImage: "envelope") {
              s.mode = .draft
              s.input = "Remind the client with the earliest unpaid invoice."
            }.buttonStyle(.glass).foregroundStyle(.white)
          }
        }
      }
    }
  }
  var body: some View {
    ScrollViewReader { scroller in
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          ForEach(s.turns) { turn in
            ask(turn.question)
            stamp(turn.local ? "On this Mac" : "Zip", turn.timing)
            if turn.mode == .draft && s.turns.last?.id == turn.id && !s.editing.isEmpty {
              TextField("Draft", text: $s.editing, axis: .vertical).lineLimit(3...12)
                .textFieldStyle(.plain).font(.system(size: 15)).padding(13).background(
                  .white.opacity(0.065), in: RoundedRectangle(cornerRadius: 12))
              HStack {
                Button("Copy") { s.copy(s.editing) }
                Button("Open in Mail", systemImage: "envelope") { s.handoff() }.buttonStyle(
                  .glassProminent
                ).foregroundStyle(.white)
              }.buttonStyle(.glass).foregroundStyle(.white)
              Text("Review and send in your mail app.").font(.caption).foregroundStyle(.secondary)
            } else {
              text(turn.answer)
              if turn.mode != .point {
                Button("Copy", systemImage: "doc.on.doc") { s.copy(turn.answer) }.buttonStyle(
                  .plain
                ).font(.caption).foregroundStyle(.secondary)
              }
            }
          }
          if s.working && !s.current.isEmpty {
            ask(s.current)
            if s.stream.isEmpty {
              ProgressView().controlSize(.small)
            } else {
              stamp("Zip")
              text(s.stream)
            }
          } else if live.active {
            HStack {
              stamp(
                live.waiting
                  && live.prompt != s.input.trimmingCharacters(in: .whitespacesAndNewlines)
                  ? "Updating" : "Zip", live.first)
              if live.waiting { ProgressView().controlSize(.small) }
            }
            if !live.preview.isEmpty {
              text(live.preview)
              if !live.waiting {
                HStack {
                  Button("Copy", systemImage: "doc.on.doc") { s.copy(live.preview) }.buttonStyle(
                    .glass
                  ).foregroundStyle(.white)
                  Button(s.intent == .draft ? "Review draft" : "Keep reply", systemImage: "return")
                  { s.run() }.buttonStyle(.glass).foregroundStyle(.white)
                }
              }
            }
          } else if s.turns.isEmpty {
            empty
          }
          Color.clear.frame(height: 1).id("tail")
        }.padding(.horizontal, 8).padding(.vertical, 10).frame(
          maxWidth: .infinity, alignment: .leading)
      }.onChange(of: s.turns.count) { scroller.scrollTo("tail", anchor: .bottom) }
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
  @FocusState private var focused: Bool
  var status: String {
    if s.listening { return "Listening on this Mac" }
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
    VStack(spacing: 10) {
      HStack(spacing: 9) {
        Picker("Request", selection: $s.mode) {
          ForEach(Mode.allCases) { m in Text(m.rawValue).tag(m) }
        }.labelsHidden().pickerStyle(.segmented).frame(width: 215)
          .disabled(s.working || live.committed || s.choosing)
        Spacer()
        Circle().fill(s.listening ? Color.orange : s.isConnected ? .mint : .gray).frame(
          width: 7, height: 7)
        Text(status).font(.callout).lineLimit(1).foregroundStyle(.secondary)
      }.padding(.horizontal, 7)
      HStack(spacing: 11) {
        Menu {
          Button("Choose window…", systemImage: "macwindow") { s.chooseWindow() }
          Button("Attach image…", systemImage: "photo") { s.chooseFile() }
          Button("Try sample invoices", systemImage: "doc.text") { s.sample() }
        } label: {
          Image(systemName: "plus").frame(width: 26, height: 26)
        }
        .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize().padding(4).glassEffect(
          .regular.interactive(), in: .circle
        )
        .help("Attach a snapshot or image").disabled(s.working || live.committed || s.choosing)
        TextField(s.mode.hint, text: $s.input, axis: .vertical).textFieldStyle(.plain).font(
          .system(size: 17)
        )
        .focused($focused).lineLimit(1...4)
        .onSubmit { s.run() }
        .onKeyPress(keys: [.return]) { press in
          if press.modifiers.contains(.shift) { return .ignored }
          s.run()
          return .handled
        }
        .disabled(s.working || live.committed || s.choosing)
        if live.active && !live.committed {
          HeaderButton("stop.fill", "Stop reply (Esc)") { s.stop() }
        }
        if !s.working && !live.committed && !s.choosing {
          HeaderButton(
            s.listening ? "waveform.circle.fill" : "mic.fill",
            s.listening ? "Stop dictating" : "Dictate on this Mac"
          ) { s.dictate() }
          .foregroundStyle(s.listening ? .orange : .primary)
        }
        if s.working || live.committed || s.choosing {
          Button {
            s.stop()
          } label: {
            Image(systemName: "stop.fill").frame(width: 30, height: 30)
          }.buttonStyle(.glassProminent).foregroundStyle(.white).buttonBorderShape(.circle).help(
            "Stop")
        } else {
          Button {
            s.run()
          } label: {
            Image(systemName: "arrow.up").font(.system(size: 19, weight: .semibold)).frame(
              width: 30, height: 30)
          }
          .buttonStyle(.glassProminent).foregroundStyle(.white).buttonBorderShape(.circle).disabled(
            s.input.isEmpty
          ).help("Finish prompt")
        }
      }.padding(.horizontal, 13).padding(.vertical, 12)
        .background(
          Color(red: 0.11, green: 0.14, blue: 0.22).opacity(0.61),
          in: RoundedRectangle(cornerRadius: 32)
        )
        .glassEffect(.regular, in: .rect(cornerRadius: 32))
        .overlay(
          RoundedRectangle(cornerRadius: 32).strokeBorder(.white.opacity(0.16)).allowsHitTesting(
            false))
    }.onAppear { focused = true }
      .onChange(of: s.focusTick) { focused = true }
      .onChange(of: s.input) { s.liveEdit() }
      .onChange(of: s.mode) {
        s.switchMode()
        focused = true
      }
  }
}
struct WorkspaceView: View {
  static let orbit = Bundle.main.url(forResource: "Orbit", withExtension: "jpg").flatMap {
    NSImage(contentsOf: $0)
  }
  @ObservedObject var s: Session
  @ObservedObject var live: Live
  init(_ s: Session) {
    self.s = s
    self.live = s.live
  }
  var empty: Bool { s.turns.isEmpty && !live.active && s.photo == nil && !s.working }
  var body: some View {
    VStack(spacing: 14) {
      HStack(spacing: 10) {
        Badge(size: 29)
        Text("Zip").font(.system(size: 21, weight: .bold))
        Spacer()
        if s.isConnected {
          Menu {
            Text(s.timing)
            Button("Change connection…") {
              s.stop()
              s.prefs = true
            }
            Button("Disconnect") { s.disconnect() }
            Button("Forget saved key", role: .destructive) { s.disconnect(true) }
          } label: {
            Label(s.model.label, systemImage: "bolt.fill")
          }
          .fixedSize().menuStyle(.borderlessButton).padding(.vertical, 7).padding(.horizontal, 12)
          .glassEffect()
        } else if !empty {
          Button("Connect") {
            s.stop()
            s.prefs = true
          }.buttonStyle(.glassProminent).foregroundStyle(.white)
        }
        HeaderButton(s.pinned ? "pin.fill" : "pin", "Keep on top") {
          s.pinned.toggle()
          s.window?.level = s.pinned ? .floating : .normal
        }
        HeaderButton("square.and.pencil", "Clear and start over") {
          s.clear()
          s.focusTick += 1
        }
      }.padding(.top, 6)
      if empty {
        VStack(alignment: .leading, spacing: 14) {
          Spacer()
          Text(s.isConnected ? "Start anywhere." : "Ask. Then act.").font(
            .system(size: 39, weight: .bold)
          ).tracking(-1.35)
          Text(
            s.isConnected
              ? "Start typing or speaking. Zip answers before you finish."
              : "Open apps and run local commands. Connect Fireworks for live help in a window."
          ).font(.system(size: 16)).foregroundStyle(.white.opacity(0.8)).lineSpacing(3).frame(
            width: 302, alignment: .leading
          ).fixedSize(horizontal: false, vertical: true)
          HStack(spacing: 10) {
            if !s.isConnected {
              Button("Connect Fireworks") {
                s.stop()
                s.prefs = true
              }.buttonStyle(LaunchAction(main: true))
            } else {
              Button("Choose window", systemImage: "macwindow") { s.chooseWindow() }.buttonStyle(
                LaunchAction(main: true))
            }
            Button("Try a command") {
              s.input = "label Hello from Zip"
              s.focusTick += 1
            }.buttonStyle(LaunchAction(main: false))
          }.controlSize(.large).foregroundStyle(.white)
          if s.hotkey.enabled {
            Text("⌥ ⇧ Space   ·   Show or stop Zip").font(.caption).foregroundStyle(.secondary)
              .padding(.top, 4)
          }
          Spacer()
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 10)
      } else {
        HStack(spacing: 15) {
          if let shot = s.photo { Attachment(s, shot).id(shot.id) }
          Dialogue(s: s, live: live)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if !s.route.isEmpty && !s.working {
        HStack(spacing: 8) {
          Image(systemName: "macwindow").foregroundStyle(.cyan)
          Text(s.route).lineLimit(1)
          Spacer()
          Text("Opensky").foregroundStyle(.secondary).font(.caption)
        }.padding(.horizontal, 8)
      }
      if !s.failure.isEmpty || !live.message.isEmpty || !s.info.isEmpty {
        HStack {
          Text(!s.failure.isEmpty ? s.failure : (!live.message.isEmpty ? live.message : s.info))
            .font(.callout).foregroundStyle(
              s.failure.isEmpty && live.message.isEmpty ? Color.secondary : .orange
            ).fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button {
            s.failure = ""
            s.info = ""
            live.message = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
          }.buttonStyle(.plain)
        }
      }
      Composer(s: s, live: live)
    }.padding(.horizontal, 23).padding(.bottom, 23).padding(.top, 18)
      .frame(minWidth: 650, minHeight: 490)
      .background {
        GeometryReader { proxy in
          ZStack {
            Color(red: 0.022, green: 0.039, blue: 0.08)
            if let img = Self.orbit {
              Image(nsImage: img).resizable().scaledToFill()
                .frame(width: proxy.size.width, height: proxy.size.height)
                .offset(x: proxy.size.width * 0.24)
                .opacity(empty ? 0.92 : 0.17).blur(radius: empty ? 0 : 20)
            }
            LinearGradient(
              colors: [
                Color(red: 0.022, green: 0.039, blue: 0.08),
                Color(red: 0.022, green: 0.039, blue: 0.08).opacity(0.92), .clear,
              ], startPoint: .init(x: 0.24, y: 0.5), endPoint: .init(x: 0.71, y: 0.5))
            LinearGradient(
              colors: [
                .black.opacity(0.39), .clear, .clear,
                Color(red: 0.02, green: 0.041, blue: 0.086).opacity(0.99),
              ], startPoint: .top, endPoint: .bottom)
          }.frame(width: proxy.size.width, height: proxy.size.height).clipped()
        }.ignoresSafeArea()
      }.background(
        HostWindow(attach: { w in
          s.window = w
          w.titlebarAppearsTransparent = true
          w.isMovableByWindowBackground = true
          w.collectionBehavior.insert(.fullScreenAuxiliary)
        })
      )
      .preferredColorScheme(.dark)
      .sheet(item: $s.approval, onDismiss: { if s.approvalWait != nil { s.approve(false) } }) {
        item in
        ReviewPanel(approval: item, decide: s.approve).preferredColorScheme(.dark)
      }
      .sheet(isPresented: $s.prefs) {
        Connect(
          model: s.model, testEngine: s.verifyConnection ? s.engine : nil, onUse: s.connect,
          back: { s.prefs = false }
        ).preferredColorScheme(
          .dark)
      }
      .onReceive(NotificationCenter.default.publisher(for: .zipShortcut)) { _ in
        if !s.prefs { s.visibility() }
      }
      .onReceive(NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)) { n in
        if (n.object as? NSWindow) == s.window { s.clear() }
      }
      .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) {
        n in if (n.object as? NSWindow) == s.window { s.stop() }
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification))
    { _ in s.stop() }
      .onExitCommand { s.stop() }
  }
}
