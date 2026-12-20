import SwiftUI

@main struct ZipApp: App {
  @StateObject var session = Session()
  var body: some Scene {
    Window("Zip", id: "main") {
      WorkspaceView(session)
        .onAppear {
          NSApplication.shared.activate(ignoringOtherApps: true)
          if session.verifyConnection { session.prefs = true }
        }
    }.windowStyle(.hiddenTitleBar).defaultSize(width: 756, height: 536)
      .commands {
        CommandGroup(replacing: .newItem) {
          Button("New conversation") { session.clear() }.keyboardShortcut("n")
          Button("Connect Fireworks…") {
            session.stop()
            session.prefs = true
          }.keyboardShortcut(",")
          Button("Choose Window…") { session.chooseWindow() }.keyboardShortcut(
            "o", modifiers: [.command, .shift])
          Button("Attach Image…") { session.chooseFile() }.keyboardShortcut("o")
        }
      }
  }
}
