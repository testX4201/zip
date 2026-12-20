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
    defer { controller.uninstall() }
    let button = controller.item!.button!
    precondition(button.image?.isTemplate == true && NSApp.activationPolicy() == .accessory)
    precondition(controller.contextMenu().items.map { $0.title }.contains("Quit Zip"))
    func wait(_ ms: Int = 300) async throws { try await Task.sleep(for: .milliseconds(ms)) }
    func capture(_ name: String) async throws {
      try await wait()
      print(
        "PANEL", name, panel.frame, "visible", panel.isVisible, "key", panel.isKeyWindow,
        "responder", String(describing: panel.firstResponder.map { type(of: $0) }), "route",
        s.route, "button", button.window?.frame ?? .zero, "window", panel.windowNumber)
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
    precondition(panel.isVisible && base.width == 390 && base.height < 130)
    guard let editor = panel.firstResponder as? NSTextView else { fatalError("No prompt focus") }
    editor.insertText("label Hello from Zip", replacementRange: editor.selectedRange())
    try await wait(120)
    precondition(s.input == "label Hello from Zip")
    for _ in 0..<40 {
      if !s.route.isEmpty { break }
      try await wait(60)
    }
    try await capture("command")
    precondition(s.route == "Show a label" && panel.frame.maxY == base.maxY)
    button.performClick(nil)
    try await wait(100)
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
    next.insertText("open calculator", replacementRange: next.selectedRange())
    try await wait(150)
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
    s.sample()
    precondition(s.mode == .point)
    try await wait(520)
    try await capture("attachment")
    precondition(panel.isVisible && s.point != nil && base.maxY == panel.frame.maxY)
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
    precondition(panel.frame.width == 390 && s.photo != nil && !s.expanded)
    s.clear()
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [FixtureServer.self]
    s.transport = URLSession(configuration: config)
    s.connect("synthetic_secret_98765432", .flash, "Test")
    s.input = "write a sentence"
    try await wait(580)
    try await capture("live")
    precondition(panel.isVisible && s.live.preview == "Hello Leto." && s.live.sent == 1)
    s.run()
    try await wait()
    precondition(s.turns.count == 1 && s.input == "")
    s.turns = [
      Turn(
        mode: .ask, question: "Which invoice is due first?",
        answer: "Leto & Co. is due first, on 14 January. The outstanding amount is $2,180.")
    ]
    try await capture("reply")
    precondition(
      panel.isVisible && panel.frame.height > base.height && panel.frame.maxY == base.maxY)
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
      "PASS  Menu wing, placement, shortcut, connection, refusal, attachment, expansion, live reply and session restoration"
    )
  }
}
