import AppKit
import ApplicationServices

/// Where a page really is on screen. Browsers can put a side panel, developer tools, a second page
/// or a column of tabs next to it, so its place can't be worked out from the window alone.
enum PageArea {
  struct Hint {
    var window: CGRect?
    var size: CGSize?
    var focused = false
  }
  private static func value(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
    var out: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, key as CFString, &out) == .success ? out : nil
  }
  private static func children(_ e: AXUIElement) -> [AXUIElement] {
    value(e, kAXChildrenAttribute) as? [AXUIElement] ?? []
  }
  static func frame(_ e: AXUIElement) -> CGRect? {
    guard let p = value(e, kAXPositionAttribute), let s = value(e, kAXSizeAttribute),
      CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
    else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &origin),
      AXValueGetValue(s as! AXValue, .cgSize, &size)
    else { return nil }
    return CGRect(origin: origin, size: size)
  }
  /// Containers that hold exactly one page. Chromium names its own views, so this works without
  /// asking it to describe the page's contents.
  private static func pages(in window: AXUIElement) -> [(frame: CGRect, focused: Bool)] {
    var out: [(CGRect, Bool)] = []
    var seen = 0
    func walk(_ e: AXUIElement, _ depth: Int) {
      seen += 1
      guard seen < 160, depth < 12, out.count < 4 else { return }
      let names = value(e, "AXDOMClassList") as? [String] ?? []
      let role = value(e, kAXRoleAttribute) as? String
      if role == "AXWebArea" || names.contains("ContentsContainerView") {
        if let f = frame(e), f.width > 40, f.height > 40 {
          let inner = role == "AXWebArea" ? nil : page(inside: e, of: f)
          let focused = value(e, "AXFocused") as? Bool ?? false
          out.append((inner ?? f, focused))
        }
        return
      }
      for child in children(e) {
        guard let f = frame(child), f.width > 60, f.height > 60 else { continue }
        walk(child, depth + 1)
      }
    }
    walk(window, 0)
    return out
  }
  /// The page itself, when the browser describes it: docked developer tools share its container.
  private static func page(inside e: AXUIElement, of outer: CGRect) -> CGRect? {
    var level = children(e)
    for _ in 0..<4 {
      var next: [AXUIElement] = []
      for child in level {
        if value(child, kAXRoleAttribute) as? String == "AXWebArea",
          let f = frame(child), outer.insetBy(dx: -2, dy: -2).contains(f), f.width > 40, f.height > 40
        {
          return f
        }
        next += children(child)
      }
      if next.isEmpty || next.count > 60 { return nil }
      level = next
    }
    return nil
  }
  private static func near(_ a: CGRect, _ b: CGRect, _ slack: CGFloat = 3) -> Bool {
    abs(a.minX - b.minX) <= slack && abs(a.minY - b.minY) <= slack
      && abs(a.width - b.width) <= slack && abs(a.height - b.height) <= slack
  }
  /// `hint` comes from the page: the window it says it is in and the size it says it has.
  static func find(pid: pid_t, hint: Hint) -> CGRect? {
    guard AXIsProcessTrusted() else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.35)
    let windows = (value(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter {
      (frame($0)?.height ?? 0) > 120
    }
    let mine = hint.window.map { w in windows.filter { frame($0).map { near($0, w) } ?? false } }
    let list = mine.flatMap { $0.isEmpty ? nil : $0 } ?? windows
    for window in list {
      let found = pages(in: window)
      guard let size = hint.size else {
        if let one = found.first(where: { $0.focused }) ?? found.first { return one.frame }
        continue
      }
      let fits = found.filter {
        abs($0.frame.width - size.width) <= 18 && abs($0.frame.height - size.height) <= 18
      }
      if let one = fits.first(where: { $0.focused == hint.focused }) ?? fits.first {
        return one.frame
      }
    }
    return nil
  }
}

/// Talks to Safari and any Chromium browser with single Apple events. One event takes a few
/// milliseconds, where starting osascript for each call took 70 to 600. Tabs are addressed by
/// ID, so switching tabs or apps while Zip works can't redirect its scripts to another page.
enum BrowserLink {
  typealias AE = NSAppleEventDescriptor
  enum Family { case chromium, safari }
  struct App {
    let bundle: String
    let name: String
    let pid: pid_t
    let family: Family
  }
  struct Failure: Error {
    let code: Int
    let text: String
    /// Chrome answers 12 and Safari 8 while “Allow JavaScript from Apple Events” is off.
    var scriptsOff: Bool { text.localizedCaseInsensitiveContains("JavaScript") && (code == 12 || code == 8) }
  }

  private static let queue = DispatchQueue(
    label: "dev.zip.browser", qos: .userInitiated, attributes: .concurrent)
  private static let lock = NSLock()
  private static var families: [String: Family?] = [:]

  // MARK: Finding a browser

  private static func family(_ app: NSRunningApplication) -> Family? {
    guard let bundle = app.bundleIdentifier, app.activationPolicy == .regular else { return nil }
    if bundle == "com.apple.Safari" || bundle == "com.apple.SafariTechnologyPreview" { return .safari }
    lock.lock()
    defer { lock.unlock() }
    if let known = families[bundle] { return known }
    // Chromium browsers share one scripting dictionary, whatever they are called.
    var found: Family?
    if let url = app.bundleURL, let info = Bundle(url: url)?.infoDictionary,
      let file = info["OSAScriptingDefinition"] as? String,
      let text = try? String(
        contentsOf: url.appendingPathComponent("Contents/Resources/" + file), encoding: .utf8),
      text.contains("CrSuExJa")
    {
      found = .chromium
    }
    families[bundle] = .some(found)
    return found
  }
  static func app(for running: NSRunningApplication?) -> App? {
    guard let running, !running.isTerminated, let bundle = running.bundleIdentifier,
      let family = family(running)
    else { return nil }
    return App(
      bundle: bundle, name: running.localizedName ?? bundle, pid: running.processIdentifier,
      family: family)
  }
  static func running() -> [App] {
    let order = ["com.google.Chrome", "com.apple.Safari"]
    return NSWorkspace.shared.runningApplications.compactMap { app(for: $0) }.sorted {
      (order.firstIndex(of: $0.bundle) ?? 9) < (order.firstIndex(of: $1.bundle) ?? 9)
    }
  }
  /// A named browser, else the one in use, else one that is already open.
  static func resolve(_ name: String?, preferredPID: pid_t?) -> App? {
    let open = running()
    let wanted = (name ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    if !wanted.isEmpty && wanted != "auto" {
      let exact = open.filter { $0.name.lowercased() == wanted }
      let named = exact.isEmpty ? open.filter { $0.name.lowercased().contains(wanted) } : exact
      // The same browser can run twice, with two profiles. Take the one being used.
      let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
      return named.first { $0.pid == front } ?? named.first { $0.pid == preferredPID } ?? named.first
    }
    if let front = app(for: NSWorkspace.shared.frontmostApplication) { return front }
    if let pid = preferredPID, let app = open.first(where: { $0.pid == pid }) { return app }
    return open.first
  }

  // MARK: Apple events

  private static func four(_ s: String) -> OSType { s.utf8.reduce(0) { ($0 << 8) + OSType($1) } }
  private static func object(_ want: String, _ form: String, _ key: AE, of parent: AE) -> AE {
    let r = AE.record()
    r.setDescriptor(AE(typeCode: four(want)), forKeyword: four("want"))
    r.setDescriptor(AE(enumCode: four(form)), forKeyword: four("form"))
    r.setDescriptor(key, forKeyword: four("seld"))
    r.setDescriptor(parent, forKeyword: four("from"))
    return r.coerce(toDescriptorType: four("obj ")) ?? r
  }
  private static func every(_ kind: String, of parent: AE = .null()) -> AE {
    var all = four("all ")
    let key = AE(descriptorType: four("abso"), bytes: &all, length: 4) ?? .null()
    return object(kind, "indx", key, of: parent)
  }
  private static func at(_ kind: String, _ index: Int, of parent: AE = .null()) -> AE {
    object(kind, "indx", AE(int32: Int32(index)), of: parent)
  }
  private static func id(_ kind: String, _ value: String, of parent: AE = .null(), number: Bool = false) -> AE {
    object(kind, "ID  ", number ? AE(int32: Int32(value) ?? 0) : AE(string: value), of: parent)
  }
  private static func property(_ name: String, of parent: AE) -> AE {
    object("prop", "prop", AE(typeCode: four(name)), of: parent)
  }
  @discardableResult private static func send(
    _ app: App, _ suite: String, _ event: String, _ direct: AE? = nil, _ extra: [String: AE] = [:],
    timeout: TimeInterval = 5
  ) throws -> AE? {
    let e = AE(
      eventClass: four(suite), eventID: four(event),
      targetDescriptor: AE(processIdentifier: app.pid),
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    if let direct { e.setParam(direct, forKeyword: AEKeyword(keyDirectObject)) }
    for (key, value) in extra { e.setParam(value, forKeyword: four(key)) }
    let reply: AE
    do {
      reply = try e.sendEvent(options: [.waitForReply, .neverInteract], timeout: timeout)
    } catch {
      throw Failure(code: (error as NSError).code, text: error.localizedDescription)
    }
    if let number = reply.paramDescriptor(forKeyword: four("errn")), number.int32Value != 0 {
      throw Failure(
        code: Int(number.int32Value),
        text: reply.paramDescriptor(forKeyword: four("errs"))?.stringValue ?? "")
    }
    return reply.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))
  }
  private static func read(_ app: App, _ name: String, of target: AE) throws -> AE? {
    try send(app, "core", "getd", property(name, of: target))
  }
  private static func write(_ app: App, _ name: String, of target: AE, _ value: AE) throws {
    try send(app, "core", "setd", property(name, of: target), ["data": value])
  }
  private static func items(_ list: AE?) -> [AE] {
    guard let list, list.numberOfItems > 0 else { return [] }
    return (1...list.numberOfItems).compactMap { list.atIndex($0) }
  }
  private static func field(_ record: AE, _ name: String) -> AE? { record.forKeyword(four(name)) }

  // MARK: Tabs

  struct Tab {
    var windowID: String
    var window: Int
    var index: Int
    var id: String
    var title: String
    var url: String
    var active: Bool
    var loading = false
    var isPrivate = false
    var packet: Packet {
      [
        "windowId": windowID, "window": window, "index": index, "id": id, "title": title,
        "url": url, "active": active, "loading": loading, "private": isPrivate,
      ]
    }
  }
  private static func tabSpec(_ app: App, tab: String, window: String) -> AE {
    app.family == .safari
      ? at("bTab", Int(tab) ?? 1, of: id("cwin", window, number: true))
      : id("CrTb", tab, of: id("cwin", window))
  }
  static func tabs(_ app: App) throws -> [Tab] {
    let windows = items(try read(app, "pALL", of: every("cwin")))
    guard !windows.isEmpty else { return [] }
    var out: [Tab] = []
    if app.family == .chromium {
      // One event returns every tab of every window. A single window isn't always nested.
      let rows = items(try read(app, "pALL", of: every("CrTb", of: every("cwin"))))
      let nested = rows.first.map { $0.descriptorType != four("reco") } ?? false
      let lists = nested ? rows.map(items) : [rows]
      for (w, window) in windows.enumerated() where w < lists.count {
        let current = Int(field(window, "acTI")?.int32Value ?? 0)
        let hidden = field(window, "mode")?.stringValue == "incognito"
        for (i, tab) in lists[w].enumerated() {
          out.append(
            Tab(
              windowID: field(window, "ID  ")?.stringValue ?? "", window: w + 1, index: i + 1,
              id: field(tab, "ID  ")?.stringValue ?? "",
              title: field(tab, "pnam")?.stringValue ?? "",
              url: field(tab, "URL ")?.stringValue ?? "", active: i + 1 == current,
              loading: field(tab, "ldng")?.booleanValue ?? false, isPrivate: hidden))
        }
      }
      return out
    }
    // Safari also returns each page’s source with “every property”, so ask for names only.
    for (w, window) in windows.enumerated() {
      guard let windowID = field(window, "ID  ")?.stringValue else { continue }
      let spec = id("cwin", windowID, number: true)
      guard let names = try? items(read(app, "pnam", of: every("bTab", of: spec))), !names.isEmpty,
        let urls = try? items(read(app, "pURL", of: every("bTab", of: spec)))
      else { continue }
      let current = Int((try? read(app, "pidx", of: property("cTab", of: spec)))??.int32Value ?? 0)
      for (i, name) in names.enumerated() {
        out.append(
          Tab(
            windowID: windowID, window: w + 1, index: i + 1, id: String(i + 1),
            title: name.stringValue ?? "", url: i < urls.count ? urls[i].stringValue ?? "" : "",
            active: i + 1 == current))
      }
    }
    return out
  }
  static func current(_ app: App) throws -> (tab: String, window: String)? {
    let first = at("cwin", 1)
    guard let window = try read(app, "ID  ", of: first)?.stringValue else { return nil }
    let spec = id("cwin", window, number: app.family == .safari)
    let tab =
      app.family == .safari
      ? try read(app, "pidx", of: property("cTab", of: spec))?.stringValue
      : try read(app, "ID  ", of: property("acTa", of: spec))?.stringValue
    return tab.map { ($0, window) }
  }
  static func run(_ code: String, in app: App, tab: String?, window: String?) throws -> String {
    let target: AE
    if let tab, let window {
      target = tabSpec(app, tab: tab, window: window)
    } else {
      target = property(app.family == .safari ? "cTab" : "acTa", of: at("cwin", 1))
    }
    let reply =
      app.family == .safari
      ? try send(app, "sfri", "dojs", AE(string: code), ["dcnm": target], timeout: 8)
      : try send(app, "CrSu", "ExJa", target, ["JvSc": AE(string: code)], timeout: 8)
    return reply?.stringValue ?? ""
  }
  static func open(_ url: String, in app: App, tab: String?, window: String?, reuse: Bool) throws
    -> (tab: String, window: String)?
  {
    let page = app.family == .safari ? "pURL" : "URL "
    if reuse, let place = try tab.flatMap({ t in window.map { (t, $0) } }) ?? current(app) {
      try write(app, page, of: tabSpec(app, tab: place.0, window: place.1), AE(string: url))
      return (place.0, place.1)
    }
    let number = app.family == .safari
    guard let home = try window ?? (try? read(app, "ID  ", of: at("cwin", 1)))??.stringValue else {
      try send(app, "core", "crel", nil, ["kocl": AE(typeCode: four(number ? "docu" : "cwin"))])
      guard let place = try current(app) else { return nil }
      try write(app, page, of: tabSpec(app, tab: place.tab, window: place.window), AE(string: url))
      return place
    }
    let spec = id("cwin", home, number: number)
    let end = AE.record()
    end.setDescriptor(spec, forKeyword: four("kobj"))
    end.setDescriptor(AE(enumCode: four("end ")), forKeyword: four("kpos"))
    let details = AE.record()
    details.setDescriptor(AE(string: url), forKeyword: four(page))
    let made = try send(
      app, "core", "crel", nil,
      [
        "kocl": AE(typeCode: four(number ? "bTab" : "CrTb")),
        "insh": end.coerce(toDescriptorType: four("insl")) ?? end, "prdt": details,
      ])
    if number {
      let count = items(try read(app, "pnam", of: every("bTab", of: spec))).count
      try? write(app, "cTab", of: spec, at("bTab", count, of: spec))
      return (String(count), home)
    }
    if let made, made.forKeyword(four("form"))?.enumCodeValue == four("ID  "),
      let tab = made.forKeyword(four("seld"))?.stringValue
    {
      return (tab, home)
    }
    return try read(app, "ID  ", of: property("acTa", of: spec))?.stringValue.map { ($0, home) }
  }
  static func select(_ app: App, tab: Tab) throws {
    let safari = app.family == .safari
    let window = id("cwin", tab.windowID, number: safari)
    if safari {
      try write(app, "cTab", of: window, at("bTab", tab.index, of: window))
    } else {
      try write(app, "acTI", of: window, AE(int32: Int32(tab.index)))
    }
    if tab.window != 1 { try? write(app, "pidx", of: window, AE(int32: 1)) }
  }
  @MainActor static func raise(_ app: App, window: String? = nil) async -> Bool {
    func front() -> Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == app.pid }
    if let window {
      let spec = id("cwin", window, number: app.family == .safari)
      if (try? read(app, "pmnd", of: spec))??.booleanValue == true {
        try? write(app, "pmnd", of: spec, AE(boolean: false))
      }
      try? write(app, "pidx", of: spec, AE(int32: 1))
    }
    if front() { return true }
    guard let running = NSRunningApplication(processIdentifier: app.pid) else { return false }
    NSApp.yieldActivation(to: running)
    running.activate(options: [])
    for wait in [12, 12, 16, 20, 30] {
      try? await Task.sleep(for: .milliseconds(wait))
      if front() { break }
    }
    if !front() {
      // macOS can decline a request from an app that isn't active. The browser can still ask itself.
      _ = try? send(app, "misc", "actv")
      for _ in 0..<12 {
        try? await Task.sleep(for: .milliseconds(20))
        if front() { break }
      }
    }
    if let window {
      let spec = id("cwin", window, number: app.family == .safari)
      try? write(app, "pidx", of: spec, AE(int32: 1))
    }
    return front()
  }

  @MainActor private static func scale(at point: CGPoint) -> CGFloat {
    let height = NSScreen.screens.first?.frame.height ?? 0
    let flipped = CGPoint(x: point.x, y: height - point.y)
    return (NSScreen.screens.first { $0.frame.contains(flipped) } ?? NSScreen.main)?
      .backingScaleFactor ?? 2
  }

  /// The window a page is in and the area it fills, in global points. The page's own numbers say
  /// which window that is, so a second window in front can't be mistaken for it.
  private static func place(of raw: String, in app: App) async -> Packet? {
    let g = geometry(raw)
    func number(_ key: String) -> CGFloat? { (g?[key] as? NSNumber).map { CGFloat($0.doubleValue) } }
    var window: CGRect?
    if let x = number("wx"), let y = number("wy"), let w = number("ow"), let h = number("oh"),
      w > 40, h > 40
    {
      window = CGRect(x: x, y: y, width: w, height: h)
    }
    if window == nil { window = await CaptureTarget.pageWindowBounds(forPID: app.pid) }
    guard let box = window else { return nil }
    let scale = await scale(at: CGPoint(x: box.midX, y: box.midY))
    var out: Packet = [
      "x": box.minX, "y": box.minY, "w": box.width, "h": box.height, "scale": scale,
    ]
    guard g?["hidden"] as? Bool != true else { return out }
    var size: CGSize?
    if app.family == .chromium, let iw = number("iw"), let ih = number("ih"), let dpr = number("dpr"),
      dpr > 0
    {
      size = CGSize(width: iw * dpr / scale, height: ih * dpr / scale)
    }
    let hint = PageArea.Hint(window: window, size: size, focused: g?["focused"] as? Bool ?? false)
    let pid = app.pid
    let area = await withCheckedContinuation { c in
      queue.async { c.resume(returning: PageArea.find(pid: pid, hint: hint)) }
    }
    if let area {
      out["page"] = ["x": area.minX, "y": area.minY, "w": area.width, "h": area.height]
    }
    return out
  }
  private static func geometry(_ raw: String) -> Packet? {
    guard raw.hasPrefix("{"), let o = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? Packet
    else { return nil }
    return o["ow"] != nil ? o : o["_win"] as? Packet
  }

  // MARK: Requests from the agent

  private static func describe(_ error: Error, _ app: App) -> Packet {
    guard let failure = error as? Failure else {
      return ["error": error.localizedDescription, "browser": app.name, "pid": Int(app.pid)]
    }
    return [
      "error": failure.text.isEmpty ? "Apple event \(failure.code)" : failure.text,
      "code": failure.code, "scripts_off": failure.scriptsOff, "browser": app.name, "pid": Int(app.pid),
    ]
  }
  /// `missing` tells the agent to use its osascript fallback.
  static func handle(_ m: Packet, preferredPID: pid_t?) async -> Packet {
    let action = m["do"] as? String ?? ""
    if action == "apps" {
      let front = resolve(nil, preferredPID: preferredPID)
      return ["running": running().map(\.name), "current": front?.name ?? NSNull()]
    }
    // Zip stays in the browser it started in, even if a second one with the same name comes forward.
    let known = (m["pid"] as? NSNumber).flatMap { id in running().first { $0.pid == id.int32Value } }
    guard let app = known ?? resolve(m["app"] as? String, preferredPID: preferredPID) else {
      return ["missing": true]
    }
    func text(_ key: String) -> String? {
      if let s = m[key] as? String, !s.isEmpty { return s }
      return (m[key] as? NSNumber)?.stringValue
    }
    let tab = text("tab"), window = text("windowId")
    func work<T>(_ body: @escaping () throws -> T) async throws -> T {
      try await withCheckedThrowingContinuation { c in
        queue.async { c.resume(with: Result(catching: body)) }
      }
    }
    do {
      switch action {
      case "tabs":
        let list = try await work { try tabs(app) }
        return ["browser": app.name, "pid": Int(app.pid), "bundle": app.bundle, "tabs": list.map(\.packet)]
      case "eval":
        guard let code = m["code"] as? String else { return ["error": "Missing code."] }
        let raw = try await work { try run(code, in: app, tab: tab, window: window) }
        var reply: Packet = ["raw": raw]
        if m["withBounds"] as? Bool == true, let place = await place(of: raw, in: app) {
          reply["bounds"] = place
        }
        return reply
      case "open":
        guard let url = text("url") else { return ["error": "Missing URL."] }
        let reuse = m["reuse"] as? Bool ?? false
        let focus = m["focus"] as? Bool ?? false
        let before = NSWorkspace.shared.frontmostApplication
        let place = try await work {
          try open(url, in: app, tab: tab, window: window, reuse: reuse)
        }
        if focus {
          _ = await raise(app, window: place?.window)
        } else if let before, before.processIdentifier != app.pid,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == app.pid
        {
          // Some browsers come forward by themselves. Give the person their app back.
          before.activate(options: [])
        }
        return ["browser": app.name, "pid": Int(app.pid), "tab": place?.tab ?? NSNull(), "windowId": place?.window ?? NSNull()]
      case "select":
        let list = try await work { try tabs(app) }
        let index = (m["index"] as? NSNumber)?.intValue
        let number = (m["window"] as? NSNumber)?.intValue ?? 1
        guard
          let chosen = list.first(where: {
            tab != nil ? $0.id == tab : $0.index == index && $0.window == number
          })
        else { return ["error": "That tab is closed.", "browser": app.name, "pid": Int(app.pid)] }
        let previous = list.first { $0.window == chosen.window && $0.active }
        try await work { try select(app, tab: chosen) }
        if m["focus"] as? Bool == true { _ = await raise(app, window: chosen.windowID) }
        return chosen.packet.merging(
          ["browser": app.name, "pid": Int(app.pid), "previousIndex": previous?.index ?? NSNull(), "previousTab": previous?.id ?? NSNull()]
        ) { _, new in new }
      case "close":
        guard let tab, let window else { return ["error": "Missing tab."] }
        try await work { _ = try send(app, "core", "clos", tabSpec(app, tab: tab, window: window)) }
        return ["closed": true, "browser": app.name, "pid": Int(app.pid)]
      case "focus":
        var targetWindow = window
        if targetWindow == nil, let num = (m["window"] as? NSNumber)?.intValue, num >= 1 {
          let list = (try? await work { try tabs(app) }) ?? []
          targetWindow = list.first(where: { $0.window == num })?.windowID
        }
        return ["focused": await raise(app, window: targetWindow), "browser": app.name, "pid": Int(app.pid)]
      default: return ["error": "Unknown browser request."]
      }
    } catch { return describe(error, app) }
  }
}
