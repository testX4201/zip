import AppKit

@main struct ZipApp {
  @MainActor static func main() {
    let app = NSApplication.shared
    let controller = ZipController(session: Session())
    app.setActivationPolicy(.accessory)
    app.delegate = controller
    withExtendedLifetime(controller) { app.run() }
  }
}
