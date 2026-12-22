import AppKit
import SwiftUI

extension Checks {
  @MainActor static func checkMenu(_ s: Session) async throws {
    let controller = ZipController(session: s)
    let screen = CGRect(x: -1500, y: -100, width: 1440, height: 820)
    let rect = ZipController.placement(
      size: CGSize(width: 390, height: 101), below: CGRect(x: -95, y: 720, width: 23, height: 24),
      in: screen)
    precondition(rect.maxX <= screen.maxX - 9 && rect.maxY == 713)
    let panel = controller.panel
    controller.install()
    // These checks model a person continuing to use the focused panel. The
    // desktop running the harness can otherwise reactivate its host during
    // asynchronous OCR or network-fixture waits and trip intentional
    // click-away dismissal before the next simulated user action.
    let focusKeeper = Task { @MainActor in
      while !Task.isCancelled {
        if panel.isVisible && !panel.isKeyWindow {
          NSApp.activate(ignoringOtherApps: true)
          panel.makeKeyAndOrderFront(nil)
        }
        try? await Task.sleep(for: .milliseconds(90))
      }
    }
    defer {
      focusKeeper.cancel()
      controller.uninstall()
    }
    let button = controller.item!.button!
    precondition(button.image?.isTemplate == true && NSApp.activationPolicy() == .accessory)
    precondition(controller.contextMenu().items.map { $0.title }.contains("Quit Zip"))
    func wait(_ ms: Int = 300) async throws { try await Task.sleep(for: .milliseconds(ms)) }
    func capture(_ name: String) async throws {
      try await wait()
      print(
        "PANEL", name, panel.frame, "visible", panel.isVisible, "key", panel.isKeyWindow,
        "responder", String(describing: panel.firstResponder.map { type(of: $0) }), "route",
        s.route, "active", NSApp.isActive, "front",
        NSWorkspace.shared.frontmostApplication?.localizedName ?? "none", "button",
        button.window?.frame ?? .zero, "window", panel.windowNumber)
      if CommandLine.arguments.contains("--render") {
        let view = panel.contentView!
        view.layoutSubtreeIfNeeded()
        let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
        view.cacheDisplay(in: view.bounds, to: rep)
        let dir = Bundle.main.bundleURL.deletingLastPathComponent()
        try rep.representation(using: .png, properties: [:])!.write(
          to: dir.appendingPathComponent("mini-" + name + ".png"))
        // Window-only capture is needed to include composited Liquid Glass.
        if CommandLine.arguments.contains("--own-window"), CGPreflightScreenCaptureAccess() {
          let proc = Process()
          proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
          proc.arguments = [
            "-l", String(panel.windowNumber), "-o", "-x",
            dir.appendingPathComponent("window-" + name + ".png").path,
          ]
          try proc.run()
          proc.waitUntilExit()
        }
      }
    }
    try await wait(430)
    button.performClick(nil)
    try await capture("home")
    let base = panel.frame
    precondition(panel.isVisible && base.width == 330 && base.height <= 64)
    // With Fireworks connected and Gemini Live active, the compact prompt bar must keep its
    // placeholder on a single vertically centred line (48pt height, never wrapped to 2 lines).
    let prevConnected = s.isConnected
    let prevGemini = s.hasGemini
    s.isConnected = true
    s.hasGemini = true
    try await wait(200)
    try await capture("home-gemini")
    precondition(panel.isVisible && panel.frame.width == 330 && panel.frame.height <= 52)
    s.isConnected = prevConnected
    s.hasGemini = prevGemini
    try await wait(160)
    guard let editor = panel.firstResponder as? NSTextView else { fatalError("No prompt focus") }
    for _ in 0..<20 {
      if s.input == "label Hello from Zip" { break }
      panel.makeFirstResponder(editor)
      if editor.string != "label Hello from Zip" {
        editor.insertText(
          "label Hello from Zip",
          replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
      }
      try await wait(60)
    }
    precondition(s.input == "label Hello from Zip")
    for _ in 0..<80 {
      if !s.route.isEmpty { break }
      try await wait(60)
    }
    try await capture("command")
    precondition(s.route == "Show a label" && panel.frame.maxY == base.maxY)
    for _ in 0..<5 {
      button.performClick(nil)
      try await wait(100)
      if !panel.isVisible { break }
    }
    precondition(!panel.isVisible && s.input == "label Hello from Zip")
    NotificationCenter.default.post(name: .zipShortcut, object: nil)
    try await wait()
    precondition(panel.isVisible && s.input == "label Hello from Zip")
    s.clear()
    s.prefs = true
    try await capture("connect")
    precondition(panel.frame.width >= 456 && panel.frame.height > 280)
    controller.escape()
    try await wait()
    precondition(panel.frame == base && !s.prefs)
    guard let next = panel.firstResponder as? NSTextView else {
      fatalError("No prompt after settings")
    }
    for _ in 0..<20 {
      if s.input == "open calculator" { break }
      panel.makeFirstResponder(next)
      if next.string != "open calculator" {
        next.insertText(
          "open calculator",
          replacementRange: NSRange(location: 0, length: next.string.utf16.count))
      }
      try await wait(60)
    }
    precondition(s.input == "open calculator")
    let enter = NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
      context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false,
      keyCode: 36)!
    panel.sendEvent(enter)
    for _ in 0..<60 {
      if s.approval != nil { break }
      try await wait(65)
    }
    try await capture("review")
    precondition(
      s.approval != nil && panel.frame.width >= 480
        && controller.contextMenu().items.first?.title == "Stop")
    controller.escape()
    try await wait()
    precondition(s.approval == nil && !s.working && s.info == "Cancelled.")
    s.clear()
    // Attaching a window is a user action in the focused panel. Restore that
    // precondition before the attachment's asynchronous OCR scan and resize.
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    try await wait(50)
    s.sample()
    precondition(s.mode == .point)
    try await wait(520)
    try await capture("attachment")
    precondition(panel.isVisible && s.point != nil && base.maxY == panel.frame.maxY)
    // The workspace control can only be clicked while Zip is the focused app;
    // restore that user precondition before synchronously changing the state.
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    try await wait(50)
    s.expanded = true
    for _ in 0..<20 {
      if panel.frame.width == 756 { break }
      try await wait(60)
    }
    try await capture("expanded")
    precondition(
      panel.isVisible && panel.frame.width == 756 && panel.frame.height == 536 && s.photo != nil)
    controller.escape()
    try await wait()
    precondition(panel.frame.width == 330 && s.photo != nil && !s.expanded)
    s.clear()
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [FixtureServer.self]
    s.transport = URLSession(configuration: config)
    // Live completion is asynchronous; start it from the same focused state a
    // person is in after pressing Return.
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    try await wait(50)
    s.connect("synthetic_secret_98765432", .flash, "Test")
    s.liveTypingEnabled = true
    s.input = "write a sentence"
    try await wait(580)
    try await capture("live")
    precondition(panel.isVisible && s.live.preview == "Hello Leto." && s.live.sent == 1)
    s.run()
    try await wait()
    precondition(s.turns.count == 1 && s.input == "")
    s.liveTypingEnabled = false
    s.turns = [
      Turn(
        mode: .ask, question: "Which invoice is due first?",
        answer: "**Leto & Co.** is due first, on 14 January. The outstanding amount is `$2,180`.",
        timing: 184)
    ]
    try await capture("reply")
    precondition(
      panel.isVisible && panel.frame.height > base.height && panel.frame.maxY == base.maxY)
    precondition(s.trust == .auto && s.thinking == .auto && s.captionsEnabled && s.speculativeEnabled && s.autoVision && !s.speakReplies)
    precondition(SpeculativePlanner.analyze("Check my discord tab") == .switchChromeTab(query: "discord"))
    precondition(SpeculativePlanner.analyze("go to humanbenchmark.com") == .openURL(url: "https://humanbenchmark.com"))
    precondition(SpeculativePlanner.analyze("send email to boss") == nil)
    precondition(SpeculativePlanner.analyze("check my") == nil)
    s.trust = .strict
    precondition(s.trust == .strict && TrustMode.strict.label == "Ask every step")
    s.trust = .smart
    precondition(s.trust == .smart && TrustMode.smart.label == "Smart")
    s.trust = .auto
    s.speakReplies = true
    s.autoVision = false
    precondition(s.speakReplies && !s.autoVision)
    s.speakReplies = false
    s.autoVision = true
    s.promptHistory = []
    s.recordPrompt("first invoice question")
    s.recordPrompt("second invoice question")
    s.recordPrompt("second invoice question")
    precondition(s.promptHistory.count == 2)
    s.input = "draft in progress"
    s.historyUp()
    precondition(s.input == "second invoice question")
    s.historyUp()
    precondition(s.input == "first invoice question")
    s.historyDown()
    precondition(s.input == "second invoice question")
    s.historyDown()
    precondition(s.input == "draft in progress")
    s.input = ""
    s.clear()
    NSApp.activate(ignoringOtherApps: true)
    panel.makeKeyAndOrderFront(nil)
    try await wait(50)
    s.working = true
    s.hudActive = true
    s.hudText = "Checking Discord…"
    s.stepCount = 2
    try await capture("hud")
    precondition(
      panel.isVisible && panel.frame.width == 268 && panel.frame.height <= 46
        && panel.frame.maxY == base.maxY)
    // Changing a task while it runs, without stopping it.
    s.agentTask = true
    s.engineTurn = UUID()
    controller.shortcut()
    try await wait()
    precondition(s.steering && s.working && s.hudActive && InputGate.closed)
    precondition(panel.isKeyWindow && panel.firstResponder is NSTextView)
    s.steerText = "use the second one"
    try await capture("hud-steer")
    s.sendSteering()
    try await wait()
    precondition(s.working && !s.steering && !InputGate.closed && s.steerText.isEmpty)
    precondition(s.unheard == ["use the second one"])
    controller.shortcut()
    try await wait()
    s.steerText = "no, use AIza" + String(repeating: "x", count: 35)
    s.sendSteering()
    precondition(s.steering && !s.steerNote.isEmpty && s.unheard.count == 1)
    controller.escape()
    try await wait()
    precondition(s.working && !s.steering && !InputGate.closed)
    controller.shortcut()
    s.steerText = "half a thought"
    s.stop()
    try await wait()
    precondition(!s.working && !s.steering && !InputGate.closed && s.input == "half a thought")
    s.clear()
    s.working = true
    NotificationCenter.default.post(name: .zipEmergencyStop, object: nil)
    try await wait(120)
    precondition(!s.working && s.info == "Stopped (Esc × 2)." && panel.isVisible)
    s.clear()
    s.turns = [
      Turn(
        mode: .ask, question: "Which invoice is due first?",
        answer: "Leto & Co. is due first, on 14 January.")
    ]
    controller.dismiss()
    try await wait(160)
    controller.show()
    try await wait()
    precondition(s.turns.count == 1 && s.isConnected && panel.isVisible)
    s.turns = [
      Turn(
        mode: .ask, question: "Long reply",
        answer: String(repeating: "A long answer with text. ", count: 120))
    ]
    try await wait()
    precondition(
      panel.frame.height > base.height && panel.frame.height < 370 && panel.frame.maxY == base.maxY)
    s.disconnect()
    controller.escape()
    try await wait()
    precondition(!panel.isVisible)
    print(
      "PASS  Menu wing, placement, shortcut, connection, refusal, attachment, expansion, live reply, action HUD, steering, emergency stop and session restoration"
    )
  }
}
