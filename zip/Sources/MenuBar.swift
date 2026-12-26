import AppKit
import Combine
import SwiftUI

// Keep a single session and one keyboard-capable surface. The status item,
// shortcut, approval view and expanded workspace all use that same surface.
@MainActor final class ZipPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
  var escape: (() -> Void)?
  override func cancelOperation(_ sender: Any?) { escape?() }
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if event.keyCode == 53 && event.modifierFlags.intersection(.deviceIndependentFlagsMask).isEmpty
    {
      escape?()
      return true
    }
    return super.performKeyEquivalent(with: event)
  }
}

@MainActor final class ZipController: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let session: Session
  let panel = ZipPanel(
    contentRect: CGRect(x: 0, y: 0, width: 330, height: 48),
    styleMask: [.borderless, .fullSizeContentView, .nonactivatingPanel], backing: .buffered, defer: false)
  private(set) var item: NSStatusItem?
  private var observers = Set<AnyCancellable>()
  private var layoutSize = CGSize(width: 330, height: 48)
  private var anchor: CGRect?
  private var menuOpen = false
  private var pendingDismiss: Task<Void, Never>?
  private var anchoring: Task<Void, Never>?
  private var focusGuard: Task<Void, Never>?
  private var lastReturnedApp: (pid: pid_t, at: Double)?
  private var showingFirstTime = true
  private var focusedApp: NSRunningApplication?
  private var hudOffsetSide: Int = 0
  private var lastHUDScreenID: CGDirectDisplayID?
  private var tookKeysAt = -Double.infinity
  private var resignedAt = -Double.infinity
  private var clickAway: Any?
  private var dictationPanel: NSPanel?
  private var dictationSize = CGSize(width: 344, height: 68)
  private var dictationEscapeMonitor: Any?
  init(session: Session) {
    self.session = session
    super.init()
  }
  func applicationDidFinishLaunching(_ note: Notification) {
    install()
    if session.verifyConnection { session.prefs = true }
    if Bundle.main.bundleIdentifier != "dev.zip.test" { session.restoreSavedConnection() }
    // The status item lives in a temporary window until macOS has placed it.
    // Wait briefly for valid screen coordinates on a cold launch.
    Task { @MainActor [weak self] in
      guard let self else { return }
      for _ in 0..<12 {
        if self.buttonRect() != nil { break }
        try? await Task.sleep(for: .milliseconds(25))
      }
      if self.showingFirstTime { self.show() }
    }
  }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    show()
    return false
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func applicationWillTerminate(_ notification: Notification) { uninstall() }
  func install() {
    guard item == nil else { return }
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item = status
    if let button = status.button {
      button.target = self
      button.action = #selector(pressed(_:))
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
      button.setAccessibilityLabel("Zip")
      button.imagePosition = .imageOnly
    }
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.animationBehavior = .none
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.title = "Zip"
    panel.delegate = self
    panel.escape = { [weak self] in self?.escape() }
    session.window = panel
    session.presentPanel = { [weak self] activate in
      self?.show(activate: activate, keepAnchor: true)
    }
    session.showGlobalDictationHUD = { [weak self] visible in
      self?.updateGlobalDictationHUD(visible)
    }
    session.enterHUD = { [weak self] target in
      guard let self else { return }
      let wasHUD = self.session.hudActive
      if !wasHUD { self.handBack() }
      if self.session.steering { return }
      self.panel.becomesKeyOnlyIfNeeded = true
      self.session.hudActive = true
      let oldSide = self.hudOffsetSide
      var nextSide = 0
      var shouldFade = false
      if let target {
        let screen = self.hudScreen()
        if let screen {
          let area = screen.visibleFrame
          let hudSize = CGSize(width: max(268, self.layoutSize.width), height: max(38, self.layoutSize.height))
          let candidates: [Int] = [0, 1, -1]
          var foundSide: Int?
          for side in candidates {
            let rect = Self.placement(
              size: hudSize, below: self.hudAnchor(side: side, in: area, width: hudSize.width),
              in: area)
            if !rect.insetBy(dx: -16, dy: -16).intersects(target) {
              foundSide = side
              break
            }
          }
          if let foundSide {
            nextSide = foundSide
          } else {
            shouldFade = true
          }
        }
      }
      self.hudOffsetSide = nextSide
      if shouldFade {
        self.panel.ignoresMouseEvents = true
        self.panel.alphaValue = 0
        return
      }
      self.panel.ignoresMouseEvents = false
      if self.panel.alphaValue < 0.99 { self.panel.alphaValue = 1 }
      let nextScreenID = self.hudScreen()?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
      let screenMoved = nextScreenID != self.lastHUDScreenID
      self.lastHUDScreenID = nextScreenID
      if !wasHUD || nextSide != oldSide || screenMoved || !self.panel.isVisible {
        self.layout()
        self.panel.orderFrontRegardless()
      }
    }
    session.leaveHUD = { [weak self] in
      guard let self else { return }
      let wasHUD = self.session.hudActive
      self.hudOffsetSide = 0
      self.lastHUDScreenID = nil
      self.panel.becomesKeyOnlyIfNeeded = false
      self.panel.ignoresMouseEvents = false
      self.panel.alphaValue = 1
      self.session.hudActive = false
      if wasHUD { self.layout() }
    }
    session.takeKeys = { [weak self] on in
      guard let self else { return }
      self.panel.becomesKeyOnlyIfNeeded = !on
      if on {
        self.tookKeysAt = ProcessInfo.processInfo.systemUptime
        self.panel.ignoresMouseEvents = false
        self.panel.alphaValue = 1
        self.panel.makeKeyAndOrderFront(nil)
      } else if self.panel.isKeyWindow {
        // A panel only lets go of the keyboard when it leaves the screen, so take it off and put
        // it straight back. The app underneath gets its own window and field back.
        self.panel.orderOut(nil)
        self.panel.orderFrontRegardless()
        self.handBack()
      }
    }
    let host = NSHostingView(
      rootView: ZipSurface(session) { [weak self] size in
        self?.resize(size)
      })
    host.sizingOptions = []
    panel.contentView = host
    installCommands()
    NotificationCenter.default.addObserver(
      self, selector: #selector(shortcut), name: .zipShortcut, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleDictate), name: .zipDictate, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(handleTalk), name: .zipTalk, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(emergencyStop), name: .zipEmergencyStop, object: nil)
    Publishers.CombineLatest4(
      Publishers.CombineLatest3(session.$listening, session.$globalDictating, session.talk.$phase)
        .map { $0 || $1 || $2 != .off },
      session.$working,
      session.$approval,
      session.live.$waiting
    )
    .receive(on: RunLoop.main).sink { [weak self] _ in self?.updateIcon() }.store(in: &observers)
    updateIcon()
  }
  /// Gives the keyboard back to the app the person was in, so they can go on working.
  private func handBack() {
    guard NSApp.isActive, let prior = focusedApp, !prior.isTerminated,
      Bundle.main.bundleIdentifier != "dev.zip.test"
    else { return }
    NSApp.yieldActivation(to: prior)
    _ = prior.activate(options: [])
  }
  func uninstall() {
    anchoring?.cancel()
    pendingDismiss?.cancel()
    focusGuard?.cancel()
    lastReturnedApp = nil
    NotificationCenter.default.removeObserver(self)
    observers.removeAll()
    if let mon = dictationEscapeMonitor {
      NSEvent.removeMonitor(mon)
      dictationEscapeMonitor = nil
    }
    session.talk.end()
    session.stop()
    session.captions.dismiss()
    session.showGlobalDictationHUD = nil
    session.presentPanel = nil
    session.window = nil
    dictationPanel?.orderOut(nil)
    dictationPanel?.contentView = nil
    dictationPanel = nil
    panel.delegate = nil
    panel.orderOut(nil)
    panel.contentView = nil
    if let item { NSStatusBar.system.removeStatusItem(item) }
    item = nil
  }
  private lazy var wing: NSImage = {
    let renderer = ImageRenderer(content: Wing().fill(.black).frame(width: 18, height: 15))
    renderer.scale = 3
    let image =
      renderer.nsImage ?? NSImage(
        systemSymbolName: "paperplane.fill", accessibilityDescription: "Zip")!
    image.size = NSSize(width: 18, height: 15)
    image.isTemplate = true
    return image
  }()
  private func updateIcon() {
    guard let button = item?.button else { return }
    let symbol = session.approval != nil
      ? "hand.raised.fill"
      : (session.listening || session.globalDictating || session.talk.active) ? "waveform" : nil
    button.image =
      symbol.flatMap { NSImage(systemSymbolName: $0, accessibilityDescription: "Zip") } ?? wing
    let state =
      session.approval != nil
      ? "Review action"
      : session.talk.active
        ? "Talk active (⌥⇧T to end)"
        : (session.listening || session.globalDictating)
          ? "Dictating" : session.working || session.live.waiting ? "Working" : "Ask Zip"
    button.toolTip = state + (session.hotkey.enabled ? "  ⌥⇧Space" : "")
  }
  private func updateGlobalDictationHUD(_ visible: Bool) {
    if !visible {
      if let mon = dictationEscapeMonitor {
        NSEvent.removeMonitor(mon)
        dictationEscapeMonitor = nil
      }
      dictationPanel?.orderOut(nil)
      return
    }
    if dictationPanel == nil {
      let p = NSPanel(
        contentRect: CGRect(x: 0, y: 0, width: 344, height: 68),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false)
      p.isOpaque = false
      p.backgroundColor = .clear
      p.hasShadow = true
      p.hidesOnDeactivate = false
      p.isReleasedWhenClosed = false
      p.animationBehavior = .none
      p.isFloatingPanel = true
      p.ignoresMouseEvents = true
      p.becomesKeyOnlyIfNeeded = true
      p.level = .floating
      p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
      let host = NSHostingView(
        rootView: GlobalDictationPill(s: session) { [weak self] size in
          self?.layoutDictationPanel(size: size)
        })
      host.sizingOptions = []
      p.contentView = host
      dictationPanel = p
    }
    layoutDictationPanel(size: nil)
    dictationPanel?.orderFrontRegardless()
    if dictationEscapeMonitor == nil {
      dictationEscapeMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) {
        [weak self] event in
        guard event.keyCode == 53,
          event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty
        else { return }
        Task { @MainActor [weak self] in
          guard let self, self.session.globalDictating else { return }
          self.session.cancelGlobalDictation()
        }
      }
    }
  }
  private func layoutDictationPanel(size: CGSize?) {
    if let size, size.width > 80, size.height > 24 {
      dictationSize = CGSize(width: ceil(size.width), height: ceil(size.height))
    }
    guard let p = dictationPanel else { return }
    let mouse = NSEvent.mouseLocation
    let screen =
      NSScreen.screens.first { $0.frame.contains(mouse) }
      ?? NSScreen.main ?? NSScreen.screens.first
    guard let area = screen?.visibleFrame else { return }
    let frame = CGRect(
      x: round(area.midX - dictationSize.width / 2),
      y: round(area.minY + 36),
      width: dictationSize.width,
      height: dictationSize.height)
    if p.frame != frame {
      p.setFrame(frame, display: true)
      p.invalidateShadow()
    }
  }
  static func placement(size: CGSize, below rect: CGRect, in area: CGRect) -> CGRect {
    let margin: CGFloat = 9
    let left = min(
      max(rect.midX - size.width / 2, area.minX + margin),
      max(area.minX + margin, area.maxX - size.width - margin))
    let top = min(area.maxY, rect.minY) - 7
    return CGRect(
      x: round(left), y: round(max(area.minY + margin, top - size.height)), width: size.width,
      height: size.height)
  }
  private func buttonRect() -> CGRect? {
    guard let button = item?.button, let window = button.window else { return nil }
    let rect = window.convertToScreen(button.convert(button.bounds, to: nil))
    guard rect.width > 0 && rect.height > 0,
      NSScreen.screens.contains(where: { display in
        rect.midX >= display.frame.minX && rect.midX < display.frame.maxX
          && rect.maxY >= display.visibleFrame.maxY - 2 && rect.maxY <= display.frame.maxY + 4
      })
    else { return nil }
    return rect
  }
  private func currentAnchor() -> CGRect? {
    if let live = buttonRect() {
      anchor = live
      return live
    }
    return anchor
  }
  private func hudScreen() -> NSScreen? {
    if session.hudActive, let pt = session.hudDisplayPoint {
      let mainH = NSScreen.screens.first?.frame.height ?? 0
      let appKitPt = CGPoint(x: pt.x, y: mainH - pt.y)
      if let match = NSScreen.screens.first(where: { $0.frame.contains(appKitPt) }) {
        return match
      }
    }
    let rect = currentAnchor()
    return rect.flatMap { r in
      NSScreen.screens.first { $0.frame.contains(CGPoint(x: r.midX, y: r.midY)) }
    } ?? NSScreen.main ?? NSScreen.screens.first
  }
  private func hudAnchor(side: Int, in area: CGRect, width: CGFloat) -> CGRect {
    let margin: CGFloat = 12
    let cx: CGFloat
    if side < 0 {
      cx = area.minX + margin + width / 2
    } else if side > 0 {
      cx = area.maxX - margin - width / 2
    } else {
      cx = area.midX
    }
    return CGRect(x: cx - 11, y: area.maxY, width: 22, height: 22)
  }
  private func layout(display: Bool = true) {
    let rect = session.hudActive ? (anchor ?? buttonRect()) : currentAnchor()
    let screen = hudScreen()
    guard let screen else { return }
    let area = screen.visibleFrame
    let fallback = CGRect(x: area.midX - 11, y: area.maxY, width: 22, height: 22)
    let anchorRect =
      session.hudActive
      ? hudAnchor(side: hudOffsetSide, in: area, width: layoutSize.width)
      : (rect ?? fallback)
    let target = Self.placement(size: layoutSize, below: anchorRect, in: area)
    if panel.frame != target {
      let restoreKey = display && !session.hudActive && (panel.isKeyWindow || NSApp.isActive)
      panel.setFrame(target, display: display)
      if display { panel.invalidateShadow() }
      if restoreKey && panel.isVisible {
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
      }
    }
  }
  private func resize(_ size: CGSize) {
    let next = CGSize(width: ceil(size.width), height: ceil(size.height))
    guard next.width > 80, next.height > 24, next != layoutSize else { return }
    layoutSize = next
    layout(display: false)
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.layout(display: true)
      self.panel.invalidateShadow()
    }
  }
  @objc private func screensChanged(_ n: Notification) {
    anchor = nil
    if panel.isVisible { layout() }
  }
  func show(activate: Bool = true, keepAnchor: Bool = false) {
    pendingDismiss?.cancel()
    focusGuard?.cancel()
    session.captions.dismiss()
    if !keepAnchor || anchor == nil { anchor = buttonRect() }
    anchoring?.cancel()
    anchoring = Task { @MainActor [weak self] in
      for _ in 0..<12 {
        do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
        guard let self, self.panel.isVisible else { return }
        if let rect = self.buttonRect(), rect != self.anchor {
          self.anchor = rect
          if !self.session.hudActive { self.layout() }
        }
      }
    }
    if showingFirstTime {
      showingFirstTime = false
      panel.contentView?.layoutSubtreeIfNeeded()
    }
    layout()
    panel.level = .floating
    if activate {
      let returned = lastReturnedApp
      lastReturnedApp = nil
      if let app = NSWorkspace.shared.frontmostApplication,
        app.processIdentifier != ProcessInfo.processInfo.processIdentifier
      {
        focusedApp = app
        session.preferredCapturePID = app.processIdentifier
        if Bundle.main.bundleIdentifier != "dev.zip.test" {
          session.refreshActiveWindow(pid: app.processIdentifier, name: app.localizedName)
        }
      }
      NSApp.activate(ignoringOtherApps: true)
      panel.makeKeyAndOrderFront(nil)
      session.focusTick += 1
      Access.shared.refresh()
      if Bundle.main.bundleIdentifier != "dev.zip.test" {
        Provider.prewarm()
        session.warmUp()
      }
      if let returned, ProcessInfo.processInfo.systemUptime - returned.at < 0.45 {
        focusGuard = Task { @MainActor [weak self] in
          try? await Task.sleep(for: .milliseconds(95))
          guard let self, !Task.isCancelled, self.panel.isVisible, !self.panel.isKeyWindow,
            NSWorkspace.shared.frontmostApplication?.processIdentifier == returned.pid
          else { return }
          self.pendingDismiss?.cancel()
          NSApp.activate(ignoringOtherApps: true)
          self.panel.makeKeyAndOrderFront(nil)
          self.session.focusTick += 1
        }
      }
    } else {
      panel.orderFrontRegardless()
      closeOnClickAway()
    }
  }
  /// An answer shown without taking the keyboard goes away with the next click somewhere else.
  private func closeOnClickAway() {
    if let clickAway { NSEvent.removeMonitor(clickAway) }
    clickAway = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) {
      [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        guard self.panel.isVisible, !self.session.working, !self.session.talk.active, !self.session.pinned, !self.menuOpen,
          !self.session.prefs, self.session.approval == nil, !self.panel.isKeyWindow
        else { return }
        self.dismiss()
      }
    }
  }
  func dismiss(returnFocus: Bool = false) {
    if let clickAway { NSEvent.removeMonitor(clickAway) }
    clickAway = nil
    pendingDismiss?.cancel()
    focusGuard?.cancel()
    if session.approval != nil || session.listening || session.working || session.live.waiting
      || session.live.committed || session.pendingSubmission != nil
    {
      session.stop()
    }
    session.prefs = false
    panel.orderOut(nil)
    if !session.pinned { session.expanded = false }
    if returnFocus, NSApp.isActive, let prior = focusedApp, !prior.isTerminated {
      lastReturnedApp = (prior.processIdentifier, ProcessInfo.processInfo.systemUptime)
      _ = prior.activate(options: [])
    }
    focusedApp = nil
  }
  func windowDidResignKey(_ notification: Notification) {
    resignedAt = ProcessInfo.processInfo.systemUptime
    if session.steering, resignedAt - tookKeysAt < 0.6 {
      // Something Zip had already started brought another window forward. Keep the keyboard.
      Task { @MainActor [weak self] in
        guard let self, self.session.steering else { return }
        self.panel.makeKeyAndOrderFront(nil)
      }
      return
    }
    pendingDismiss?.cancel()
    pendingDismiss = Task { @MainActor [weak self] in
      do { try await Task.sleep(for: .milliseconds(135)) } catch { return }
      guard let self, self.panel.isVisible, !self.panel.isKeyWindow, !self.session.pinned,
        !self.menuOpen, !self.session.choosing, !self.session.prefs, self.session.approval == nil,
        !self.session.working, !self.session.talk.active, NSApp.modalWindow == nil
      else { return }
      self.dismiss()
    }
  }
  func escape() {
    if session.globalDictating {
      session.cancelGlobalDictation()
      return
    }
    if session.steering {
      session.cancelSteering()
      return
    }
    if session.speculative.checkpoint != nil {
      session.undoSpeculative()
      return
    }
    if session.approval != nil {
      session.approve(false)
      return
    }
    if session.prefs {
      session.prefs = false
      session.focusTick += 1
      return
    }
    if session.working || session.listening || session.live.waiting || session.live.committed
      || session.choosing
    {
      session.stop()
      return
    }
    if session.expanded {
      session.expanded = false
      return
    }
    dismiss(returnFocus: true)
  }
  @objc func shortcut() {
    if steer() { return }
    if session.working || session.listening || session.live.waiting || session.live.committed
      || session.choosing
    {
      session.stop()
      show()
      return
    }
    toggle()
  }
  @objc private func handleDictate() {
    if session.globalDictating {
      session.toggleGlobalDictation()
      return
    }
    if panel.isVisible && panel.isKeyWindow {
      if session.steering {
        session.steerByVoice()
        return
      }
      if !session.prefs && !session.working && session.approval == nil {
        session.dictate()
        return
      }
    }
    session.toggleGlobalDictation()
  }
  @objc private func handleTalk() {
    if session.hasGemini {
      if !session.talk.active && !panel.isVisible {
        show(activate: false)
      }
      session.toggleTalk()
    } else {
      session.stop()
      session.prefs = true
      show(activate: true)
    }
  }
  /// While a task runs, the shortcut and the menu bar icon open the box for changing it. Pressed
  /// again with nothing typed, they close it and the task goes on.
  private func steer() -> Bool {
    guard session.canSteer else { return false }
    if session.steering && session.steerText.isEmpty && panel.isKeyWindow {
      session.cancelSteering()
      return true
    }
    if !session.hudActive { session.enterHUD?(nil) }
    session.beginSteering()
    return true
  }
  func toggle() {
    if steer() { return }
    if session.working && !panel.isVisible {
      // While a guarded action owns the target, reopening must interrupt it.
      session.stop()
      show()
      return
    }
    // Clicking the menu bar icon takes the keyboard away from the panel a moment before this runs.
    let had = panel.isKeyWindow || ProcessInfo.processInfo.systemUptime - resignedAt < 0.4
    if panel.isVisible && had {
      dismiss(returnFocus: true)
    } else {
      show()
    }
  }
  @objc private func pressed(_ sender: NSStatusBarButton) {
    if NSApp.currentEvent?.type == .rightMouseUp
      || NSApp.currentEvent?.modifierFlags.contains(.control) == true
    {
      menuOpen = true
      defer { menuOpen = false }
      contextMenu().popUp(
        positioning: nil, at: NSPoint(x: 0, y: sender.bounds.minY - 2), in: sender)
    } else {
      toggle()
    }
  }
  @discardableResult private func entry(
    _ menu: NSMenu, _ name: String, _ action: Selector, _ key: String = ""
  ) -> NSMenuItem {
    let row = menu.addItem(withTitle: name, action: action, keyEquivalent: key)
    row.target = self
    return row
  }
  func contextMenu() -> NSMenu {
    let m = NSMenu()
    if session.working || session.listening || session.globalDictating || session.live.waiting
      || session.live.committed || session.choosing || session.approval != nil
    {
      entry(m, "Stop", #selector(stop))
      m.addItem(.separator())
    }
    if session.talk.active {
      entry(m, "End Talk (⌥⇧T)", #selector(handleTalk))
    }
    entry(m, "Ask Zip", #selector(ask))
    entry(
      m, session.globalDictating || session.listening ? "Finish Dictation (⌥⇧D)" : "Dictate (⌥⇧D)",
      #selector(handleDictate))
    if session.hasGemini && !session.talk.active {
      entry(m, "Talk to Zip (⌥⇧T)", #selector(handleTalk))
    }
    if session.approval == nil && !session.working && !session.choosing && !session.prefs {
      entry(m, "Open workspace", #selector(workspace))
      entry(m, "New conversation", #selector(fresh), "n")
      m.addItem(.separator())
      entry(
        m, session.isConnected ? "Settings…" : "Connect Fireworks…",
        #selector(connection), ",")
    }
    m.addItem(.separator())
    entry(m, "Quit Zip", #selector(quit), "q")
    return m
  }
  private func installCommands() {
    let bar = NSMenu()
    let app = NSMenu(title: "Zip")
    let edit = NSMenu(title: "Edit")
    for submenu in [app, edit] {
      let root = NSMenuItem()
      root.submenu = submenu
      bar.addItem(root)
    }
    entry(app, "New conversation", #selector(fresh), "n")
    entry(app, "Settings…", #selector(connection), ",")
    entry(app, "Choose Window…", #selector(choose), "o").keyEquivalentModifierMask = [
      .shift, .command,
    ]
    entry(app, "Attach Image…", #selector(attach), "o")
    entry(app, "Hide Zip", #selector(hide), "w")
    entry(app, "Quit Zip", #selector(quit), "q")
    for (name, action, key) in [
      ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
      ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a"),
    ] {
      edit.addItem(withTitle: name, action: Selector(action), keyEquivalent: key)
    }
    if let paste = edit.item(withTitle: "Paste") {
      paste.action = #selector(pasteAction)
      paste.target = self
    }
    NSApp.mainMenu = bar
  }
  @objc private func pasteAction() {
    if !session.pasteImage() {
      NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
    }
  }
  @objc private func emergencyStop() {
    guard session.working || session.listening || session.globalDictating || session.live.waiting
      || session.approval != nil || session.talk.active
    else { return }
    session.talk.end()
    session.cancelGlobalDictation()
    session.stop()
    session.info = "Stopped (Esc × 2)."
    show()
  }
  @objc private func hide() { dismiss(returnFocus: true) }
  @objc private func ask() { show() }
  @objc private func workspace() {
    session.expanded = true
    show()
  }
  @objc private func stop() {
    session.stop()
    show()
  }
  @objc private func fresh() {
    guard !session.prefs else { return }
    session.clear()
    show()
  }
  @objc private func choose() {
    guard !session.prefs && !session.working else { return }
    show()
    session.chooseWindow()
  }
  @objc private func attach() {
    guard !session.prefs && !session.working else { return }
    show()
    session.chooseFile()
  }
  @objc private func connection() {
    guard session.approval == nil else { return }
    session.stop()
    session.prefs = true
    show()
  }
  @objc private func quit() { NSApp.terminate(nil) }
}
