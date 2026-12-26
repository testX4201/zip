import AppKit
import ApplicationServices
import CryptoKit
import Foundation
import ScreenCaptureKit
import SwiftUI

typealias Packet = [String: Any]
struct JobError: LocalizedError {
  let detail: String
  init(_ text: String) { detail = text }
  var errorDescription: String? { detail }
}
struct Approval: Identifiable {
  let id = UUID()
  let title: String
  let details: String
  let step: Packet
  let image: Snapshot?
}

// Newline-delimited messages on two private anonymous pipes. Never put a
// prompt or a credential in argv. The helper has no network credentials.
@MainActor final class Engine {
  typealias Handler = @MainActor (Packet) async throws -> Any
  typealias Event = @MainActor (Packet) -> Void
  private var process: Process?
  private var pipe: FileHandle?
  private let queue = DispatchQueue(label: "dev.zip.engine.write")
  private var handlers: [String: Handler] = [:]
  private var events: [String: Event] = [:]
  private var open: [String: CheckedContinuation<Packet, Error>] = [:]
  private var handling: [String: [Int: Task<Void, Never>]] = [:]
  private var generation = UUID()
  private var running: String?
  /// Timing hook for the live end-to-end runner (Tests/LiveRun.swift). Nil in the app.
  static var trace: ((_ op: String, _ start: Double, _ end: Double, _ message: Packet, _ value: Any?) -> Void)?
  private func connect() throws {
    if process?.isRunning == true { return }
    if process != nil { lost(generation) }
    let p = Process()
    let input = Pipe()
    let output = Pipe()
    let token = UUID()
    generation = token
    let root = Bundle.main.bundleURL.appendingPathComponent("Contents")
    let base = root.appendingPathComponent("Resources/Engine")
    p.executableURL = root.appendingPathComponent("Helpers/ZipEngine")
    // Not --jitless: it removes WebAssembly, which Node’s fetch needs, so every web search
    // came back empty. The helper keeps the entitlements it was signed with.
    p.arguments = ["--no-warnings", base.appendingPathComponent("zip/engine.cjs").path]
    p.environment = [
      "HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
      "TMPDIR": NSTemporaryDirectory(),
    ]
    p.currentDirectoryURL = base
    p.standardInput = input
    p.standardOutput = output
    p.standardError = FileHandle.nullDevice
    try p.run()
    self.process = p
    self.pipe = input.fileHandleForWriting
    // Write errors are handled in send() when the helper closes its end.
    _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
    let handle = output.fileHandleForReading
    Task.detached(priority: .userInitiated) { [weak self] in
      var stash = Data()
      while true {
        let b = handle.availableData
        if b.isEmpty { break }
        stash.append(b)
        if stash.count > 24 * 1024 * 1024 { break }
        while let index = stash.firstIndex(of: 10) {
          let data = Data(stash[..<index])
          stash.removeSubrange(...index)
          guard let m = try? JSONSerialization.jsonObject(with: data) as? Packet else { continue }
          await self?.receive(m, token)
        }
      }
      await self?.lost(token)
    }
  }
  private func lost(_ token: UUID) {
    guard generation == token else { return }
    self.process = nil
    self.pipe = nil
    for id in Array(open.keys) {
      finish(id, .failure(JobError("Opensky stopped. Try the command again.")))
    }
  }
  private func send(_ message: Packet) {
    guard let h = pipe else { return }
    let token = generation
    queue.async { [weak self] in
      do {
        var data = try JSONSerialization.data(
          withJSONObject: message, options: [.withoutEscapingSlashes])
        data.append(10)
        try h.write(contentsOf: data)
      } catch { Task { @MainActor in self?.lost(token) } }
    }
  }
  private func finish(_ id: String, _ result: Result<Packet, Error>) {
    if running == id { running = nil }
    handlers[id] = nil
    events[id] = nil
    handling[id]?.values.forEach { $0.cancel() }
    handling[id] = nil
    open.removeValue(forKey: id)?.resume(with: result)
  }
  private func receive(_ m: Packet, _ token: UUID) {
    guard token == generation, let id = m["id"] as? String, open[id] != nil else { return }
    switch m["op"] as? String {
    case "result": finish(id, .success(m))
    case "error": finish(id, .failure(JobError(m["text"] as? String ?? "Stopped.")))
    case "drop":
      if let seq = m["seq"] as? Int { handling[id]?.removeValue(forKey: seq)?.cancel() }
    case "progress", "pulse", "cursor", "caption", "memory", "steered":
      guard let notify = events[id] else { return }
      Task { @MainActor in notify(m) }
    default:
      guard let handle = handlers[id], let seq = m["seq"] as? Int, running == id else { return }
      handling[id, default: [:]][seq] = Task { @MainActor in
        let began = ProcessInfo.processInfo.systemUptime
        do {
          let value = try await handle(m)
          Self.trace?(
            m["op"] as? String ?? "", began, ProcessInfo.processInfo.systemUptime, m, value)
          guard self.running == id && !Task.isCancelled else { return }
          self.handling[id]?[seq] = nil
          self.send(["op": "reply", "id": id, "seq": seq, "value": value])
        } catch {
          // Dropped on purpose: the task goes on without this answer.
          guard self.running == id, self.handling[id]?[seq] != nil else { return }
          self.send(["op": "cancel"])
          self.finish(id, .failure(error))
        }
      }
    }
  }
  func request(_ packet: Packet, handler: Handler? = nil, onEvent: Event? = nil) async throws
    -> Packet
  {
    try Task.checkCancellation()
    try connect()
    let id = UUID().uuidString
    if let handler {
      guard running == nil else { throw JobError("Another action is running.") }
      running = id
      handlers[id] = handler
      events[id] = onEvent
    }
    return try await withTaskCancellationHandler(
      operation: {
        try await withCheckedThrowingContinuation { continuation in
          open[id] = continuation
          var m = packet
          m["id"] = id
          send(m)
        }
      },
      onCancel: {
        Task { @MainActor in
          if self.running == id { self.send(["op": "cancel"]) }
          self.finish(id, .failure(CancellationError()))
        }
      })
  }
  func inspect(_ text: String) async throws -> Packet {
    try await request(["op": "inspect", "text": text])
  }
  func run(
    _ text: String, model: Model?, shot: Snapshot?, point: LabelBox?, trust: String = "strict",
    thinking: String = "auto", memory: [String: String] = [:], history: [[String: String]] = [],
    fallbackTarget: CaptureTarget? = nil, front: NSRunningApplication? = nil,
    attachment: Snapshot? = nil, onEvent: Event? = nil, handler: @escaping Handler
  ) async throws -> Packet {
    var packet: Packet = [
      "op": "start", "text": text, "trust": trust, "thinking": thinking,
      "hostPid": Int(ProcessInfo.processInfo.processIdentifier),
      "nativePointer": true, "browserLink": true,
    ]
    if let front {
      packet["front"] = [
        "name": front.localizedName ?? "", "bundle": front.bundleIdentifier ?? "",
        "pid": Int(front.processIdentifier),
      ]
    }
    if let attachment {
      packet["attachment"] = [
        "name": attachment.name,
        "image": "data:image/jpeg;base64," + attachment.jpeg.base64EncodedString(),
      ]
    }
    if trust == "auto" { packet["browsers"] = BrowserLink.running().map(\.name) }
    if !memory.isEmpty { packet["memory"] = memory }
    if !history.isEmpty { packet["history"] = history }
    packet["displays"] = CaptureTarget.displays().map { CaptureTarget.packet($0.bounds) }
    if let model { packet["model"] = model.rawValue }
    if let p = point { packet["point"] = ["x": 1000 * p.rect.midX, "y": 1000 * p.rect.midY] }
    if let target = shot?.source ?? fallbackTarget {
      let f = target.bounds
      let app = target.pid > 0 ? NSRunningApplication(processIdentifier: target.pid) : nil
      var destination: Packet = [
        "pid": Int(target.pid), "bundle": app?.bundleIdentifier ?? "",
        "name": shot?.name ?? (target.isDisplay ? "Main Display" : ""),
        "bounds": ["x": f.minX, "y": f.minY, "width": f.width, "height": f.height],
      ]
      if target.isDisplay { destination["display"] = true }
      packet["target"] = destination
    }
    return try await request(packet, handler: handler, onEvent: onEvent)
  }
  /// Sends an incrementally parsed tool step from an active inference SSE stream to the helper
  /// so safe Step 0..k actions can execute before the rest of the JSON batch finishes streaming.
  func streamStep(id: String, seq: Int, tool: String, index: Int, step: Packet) {
    guard running == id, handling[id]?[seq] != nil else { return }
    send([
      "op": "stream_step",
      "id": id,
      "seq": seq,
      "tool": tool,
      "index": index,
      "step": step,
    ])
  }
  /// Adds an instruction to the running task. Typed text, dictation and live voice all use this.
  func steer(_ text: String) {
    if let id = running { send(["op": "steer", "id": id, "text": text]) }
  }
  /// Keeps the running task at its next step while someone is saying what to change.
  func hold(_ on: Bool) {
    if let id = running { send(["op": "hold", "id": id, "on": on]) }
  }
  func stop(_ reset: Bool = false) {
    if let id = running {
      send(["op": "cancel"])
      finish(id, .failure(CancellationError()))
    }
    if reset { send(["op": "reset"]) }
  }
}

extension CaptureTarget {
  static func displays() -> [(id: CGDirectDisplayID, bounds: CGRect)] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 8)
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(8, &ids, &count) == .success else { return [] }
    return ids.prefix(Int(count)).map { ($0, CGDisplayBounds($0)) }
  }
  static func packet(_ r: CGRect) -> Packet {
    ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height]
  }
  /// The display with this point, or the one that shows most of the front app's window.
  @MainActor static func display(at point: CGPoint?) -> CaptureTarget? {
    let all = displays()
    if let point, let d = all.first(where: { $0.bounds.contains(point) }) {
      return CaptureTarget(filter: nil, id: 0, pid: 0, bounds: d.bounds, isDisplay: true, displayID: d.id)
    }
    guard let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
      front != ProcessInfo.processInfo.processIdentifier,
      let box = pageWindowBounds(forPID: front)
    else { return nil }
    func shared(_ r: CGRect) -> CGFloat {
      let both = r.intersection(box)
      return both.isNull ? 0 : both.width * both.height
    }
    guard let d = all.max(by: { shared($0.bounds) < shared($1.bounds) }), shared(d.bounds) > 0
    else { return nil }
    return CaptureTarget(filter: nil, id: 0, pid: front, bounds: d.bounds, isDisplay: true, displayID: d.id)
  }
  @MainActor static func clickThroughWindowIDs(from windows: [NSWindow]) -> Set<CGWindowID> {
    Set(
      windows
        .filter { ($0.ignoresMouseEvents || !$0.isVisible || $0.alphaValue <= 0.01) && $0.windowNumber > 0 }
        .map { CGWindowID($0.windowNumber) })
  }

  private static func windowID(of row: Packet) -> CGWindowID? {
    if let wid = row[kCGWindowNumber as String] as? CGWindowID { return wid }
    if let num = row[kCGWindowNumber as String] as? NSNumber { return CGWindowID(num.uint32Value) }
    return nil
  }

  private static func ownerPID(of row: Packet) -> pid_t? {
    if let p = row[kCGWindowOwnerPID as String] as? pid_t { return p }
    if let n = row[kCGWindowOwnerPID as String] as? NSNumber { return pid_t(n.int32Value) }
    return nil
  }

  static func selectBestWindow(forPID pid: pid_t, from windows: [Packet]) -> (
    id: CGWindowID, bounds: CGRect
  )? {
    var best: (id: CGWindowID, bounds: CGRect, area: CGFloat)?
    for row in windows {
      guard ownerPID(of: row) == pid,
        (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
        (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0.01,
        let box = row[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: box), rect.width >= 120, rect.height >= 80,
        let wid = windowID(of: row)
      else { continue }
      let area = rect.width * rect.height
      if best == nil || area > best!.area {
        best = (wid, rect, area)
      }
    }
    return best.map { ($0.id, $0.bounds) }
  }

  /// The frontmost window of an app that is big enough to hold a page. Chrome in full screen
  /// also lists its toolbar strips, and those must not be taken for the page.
  static func selectPageWindow(forPID pid: pid_t, from windows: [Packet]) -> CGRect? {
    guard let largest = selectBestWindow(forPID: pid, from: windows)?.bounds else { return nil }
    let enough = largest.width * largest.height * 0.45
    for row in windows {
      guard let one = selectBestWindow(forPID: pid, from: [row])?.bounds else { continue }
      if one.width * one.height >= enough { return one }
    }
    return largest
  }
  static func focusedWindowBounds(forPID pid: pid_t) -> CGRect? {
    guard pid > 0, AXIsProcessTrusted() else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.05)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
      let winRef, CFGetTypeID(winRef) == AXUIElementGetTypeID()
    else { return nil }
    let win = winRef as! AXUIElement
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posRef) == .success,
      AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeRef) == .success,
      let posRef, let sizeRef,
      CFGetTypeID(posRef) == AXValueGetTypeID(), CFGetTypeID(sizeRef) == AXValueGetTypeID(),
      AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
      AXValueGetValue(sizeRef as! AXValue, .cgSize, &size),
      size.width >= 120, size.height >= 80
    else { return nil }
    return CGRect(origin: pos, size: size)
  }
  @MainActor static func pageWindowBounds(forPID pid: pid_t) -> CGRect? {
    if let focused = focusedWindowBounds(forPID: pid) { return focused }
    guard
      let rows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]
    else { return nil }
    return selectPageWindow(forPID: pid, from: rows)
  }
  @MainActor static func largestWindowBounds(forBundleID bundleID: String) -> CGRect? {
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
    guard !apps.isEmpty,
      let rows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]
    else { return nil }
    var best: (bounds: CGRect, area: CGFloat)?
    for app in apps {
      if let candidate = selectBestWindow(forPID: app.processIdentifier, from: rows) {
        let area = candidate.bounds.width * candidate.bounds.height
        if best == nil || area > best!.area {
          best = (candidate.bounds, area)
        }
      }
    }
    return best?.bounds
  }

  static func isObstructed(
    point pt: CGPoint?, ownPID own: pid_t, windowList windows: [Packet],
    clickThroughIDs: Set<CGWindowID>
  ) -> Bool {
    guard let pt else { return false }
    for w in windows {
      if let wid = windowID(of: w), clickThroughIDs.contains(wid) { continue }
      let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
      guard ownerPID(of: w) == own, alpha > 0.01,
        let b = w[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: b),
        rect.contains(pt)
      else { continue }
      return true
    }
    return false
  }

  static func isTargetWindowObstructed(
    targetID: CGWindowID, targetPID: pid_t, point pt: CGPoint?, ownPID own: pid_t,
    windowList windows: [Packet], clickThroughIDs: Set<CGWindowID>
  ) -> Bool {
    for w in windows {
      if let wid = windowID(of: w) {
        if clickThroughIDs.contains(wid) { continue }
        if wid == targetID { return false }
      }
      let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
      guard alpha > 0.01,
        let b = w[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: b)
      else { continue }
      let owner = ownerPID(of: w)
      let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
      if owner == own {
        if let pt, rect.contains(pt) { return true }
        continue
      }
      if layer != 0 { continue }
      if owner == targetPID {
        if let pt, rect.contains(pt) { return true }
        continue
      }
      if let pt, rect.contains(pt) { return true }
    }
    return true
  }

  static func raiseExactWindow(forPID pid: pid_t, matching bounds: CGRect) {
    guard pid > 0, AXIsProcessTrusted() else { return }
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 0.15)
    var listRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &listRef) == .success,
      let wins = listRef as? [AXUIElement]
    else { return }
    for w in wins {
      var posRef: CFTypeRef?, szRef: CFTypeRef?
      var pos = CGPoint.zero, sz = CGSize.zero
      guard AXUIElementCopyAttributeValue(w, kAXPositionAttribute as CFString, &posRef) == .success,
        AXUIElementCopyAttributeValue(w, kAXSizeAttribute as CFString, &szRef) == .success,
        let posRef, let szRef,
        CFGetTypeID(posRef) == AXValueGetTypeID(), CFGetTypeID(szRef) == AXValueGetTypeID(),
        AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
        AXValueGetValue(szRef as! AXValue, .cgSize, &sz)
      else { continue }
      let same = abs(pos.x - bounds.minX) <= 4 && abs(sz.width - bounds.width) <= 4
        && abs((pos.y + sz.height) - bounds.maxY) <= 4 && abs(pos.y - bounds.minY) <= 180
      if same {
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
        return
      }
    }
  }

  @MainActor func activateWindow(fast: Bool = false) async throws {
    try check()
    guard AXIsProcessTrusted() else {
      throw SightError.denied
    }
    if isDisplay {
      let own = ProcessInfo.processInfo.processIdentifier
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
        if pid > 0, let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated {
          NSApp.yieldActivation(to: app)
          _ = app.activate(options: [])
        } else {
          NSApp.deactivate()
        }
        let stepMs = fast ? 15 : 45
        for _ in 0..<(fast ? 18 : 10) {
          try await Task.sleep(for: .milliseconds(stepMs))
          if NSWorkspace.shared.frontmostApplication?.processIdentifier != own {
            if fast { try await Task.sleep(for: .milliseconds(20)) }
            return
          }
        }
        NSApp.deactivate()
        for _ in 0..<8 {
          try await Task.sleep(for: .milliseconds(20))
          if NSWorkspace.shared.frontmostApplication?.processIdentifier != own { return }
        }
        throw SightError.moved
      }
      return
    }
    guard let app = NSRunningApplication(processIdentifier: pid),
      pid != ProcessInfo.processInfo.processIdentifier
    else { throw SightError.moved }
    if fast && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
      Self.raiseExactWindow(forPID: pid, matching: bounds)
      try await Task.sleep(for: .milliseconds(20))
      return
    }
    NSApp.yieldActivation(to: app)
    _ = app.activate(options: [])
    Self.raiseExactWindow(forPID: pid, matching: bounds)
    for _ in 0..<18 {
      try await Task.sleep(for: .milliseconds(fast ? 20 : 45))
      try check()
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
        Self.raiseExactWindow(forPID: pid, matching: bounds)
        try await Task.sleep(for: .milliseconds(fast ? 20 : 85))
        return
      }
    }
    throw SightError.moved
  }
  @MainActor func verify(_ step: Packet) throws {
    try check()
    let own = ProcessInfo.processInfo.processIdentifier
    if !isDisplay {
      guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
        throw SightError.moved
      }
    } else if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
      throw SightError.moved
    }
    guard
      let windows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]
    else { throw SightError.moved }
    let clickThroughIDs = Self.clickThroughWindowIDs(from: NSApp.windows)
    let pt: CGPoint?
    if let sx = (step["screen_x"] as? NSNumber)?.doubleValue,
      let sy = (step["screen_y"] as? NSNumber)?.doubleValue
    {
      pt = CGPoint(x: sx, y: sy)
    } else if let x = (step["x"] as? NSNumber)?.doubleValue,
      let y = (step["y"] as? NSNumber)?.doubleValue
    {
      pt = CGPoint(
        x: bounds.minX + min(bounds.width - 1, (bounds.width * x / 1000).rounded()),
        y: bounds.minY + min(bounds.height - 1, (bounds.height * y / 1000).rounded()))
    } else {
      pt = nil
    }
    if isDisplay {
      if Self.isObstructed(
        point: pt, ownPID: own, windowList: windows, clickThroughIDs: clickThroughIDs)
      {
        throw SightError.moved
      }
      return
    }
    if Self.isTargetWindowObstructed(
      targetID: id, targetPID: pid, point: pt, ownPID: own, windowList: windows,
      clickThroughIDs: clickThroughIDs)
    {
      throw SightError.moved
    }
  }
}

/// Lists, focuses (across Spaces), and moves/resizes macOS windows across displays.
@MainActor enum WindowManager {
  private static func displayIndex(for rect: CGRect, in displays: [(id: CGDirectDisplayID, bounds: CGRect)]) -> Int {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    if let i = displays.firstIndex(where: { $0.bounds.contains(center) }) { return i + 1 }
    var best = 1
    var bestArea: CGFloat = -1
    for (i, d) in displays.enumerated() {
      let inter = d.bounds.intersection(rect)
      let area = inter.isNull ? 0 : inter.width * inter.height
      if area > bestArea {
        bestArea = area
        best = i + 1
      }
    }
    return best
  }

  private static func axFrame(_ win: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?, szRef: CFTypeRef?
    var pos = CGPoint.zero, sz = CGSize.zero
    guard AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posRef) == .success,
      AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &szRef) == .success,
      let posRef, let szRef,
      CFGetTypeID(posRef) == AXValueGetTypeID(), CFGetTypeID(szRef) == AXValueGetTypeID(),
      AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
      AXValueGetValue(szRef as! AXValue, .cgSize, &sz)
    else { return nil }
    return CGRect(origin: pos, size: sz)
  }

  private static func axTitle(_ win: AXUIElement) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &ref) == .success,
      let s = ref as? String
    else { return "" }
    return s
  }

  private static func setAXPoint(_ win: AXUIElement, _ point: CGPoint) {
    var p = point
    if let v = AXValueCreate(.cgPoint, &p) {
      AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, v)
    }
  }

  private static func setAXSize(_ win: AXUIElement, _ size: CGSize) {
    var s = size
    if let v = AXValueCreate(.cgSize, &s) {
      AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, v)
    }
  }

  /// Lists all app windows across every display and Space (including off-Space windows).
  static func list() -> Packet {
    let own = ProcessInfo.processInfo.processIdentifier
    let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let focusedBounds = frontPID.flatMap { CaptureTarget.focusedWindowBounds(forPID: $0) }
    let displays = CaptureTarget.displays()
    let mainID = CGMainDisplayID()
    let rows =
      CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [Packet] ?? []
    var windows: [Packet] = []
    for row in rows {
      guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
        let ownerPID = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
        ownerPID != own,
        let wid = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
        let box = row[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: box),
        rect.width >= 120, rect.height >= 80
      else { continue }
      let owner = row[kCGWindowOwnerName as String] as? String ?? ""
      if owner.isEmpty || owner == "Window Server" || owner == "Dock" || owner == "Control Center" {
        continue
      }
      let title = row[kCGWindowName as String] as? String ?? ""
      let onScreen = row[kCGWindowIsOnscreen as String] as? Bool ?? false
      let disp = displayIndex(for: rect, in: displays)
      let isFocused =
        ownerPID == frontPID
        && focusedBounds.map {
          abs($0.minX - rect.minX) <= 3 && abs($0.width - rect.width) <= 3
            && abs($0.maxY - rect.maxY) <= 3
        } ?? false
      windows.append([
        "id": Int(wid),
        "pid": Int(ownerPID),
        "app": owner,
        "title": String(title.prefix(120)),
        "display": disp,
        "on_screen": onScreen,
        "focused": isFocused,
        "bounds": CaptureTarget.packet(rect),
      ])
      if windows.count >= 40 { break }
    }
    let displayPackets: [Packet] = displays.enumerated().map { idx, d in
      [
        "display": idx + 1,
        "main": d.id == mainID,
        "bounds": CaptureTarget.packet(d.bounds),
        "aspect": ((d.bounds.width / max(1, d.bounds.height)) * 100).rounded() / 100,
      ]
    }
    return ["displays": displayPackets, "windows": windows]
  }

  private static func findAXWindow(
    pid: pid_t, matching bounds: CGRect?, title: String?
  ) -> AXUIElement? {
    guard AXIsProcessTrusted() else { return nil }
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 0.2)
    var listRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &listRef) == .success,
      let wins = listRef as? [AXUIElement], !wins.isEmpty
    else { return nil }
    if let bounds {
      if let exact = wins.first(where: { w in
        guard let f = axFrame(w) else { return false }
        return abs(f.minX - bounds.minX) <= 6 && abs(f.width - bounds.width) <= 6
          && abs(f.maxY - bounds.maxY) <= 6
      }) {
        return exact
      }
    }
    if let title, !title.isEmpty {
      let low = title.lowercased()
      if let byTitle = wins.first(where: { axTitle($0).lowercased().contains(low) }) {
        return byTitle
      }
    }
    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
      let focusedRef, CFGetTypeID(focusedRef) == AXUIElementGetTypeID()
    {
      return (focusedRef as! AXUIElement)
    }
    return wins.first
  }

  private static func matchWindow(_ m: Packet) -> (pid: pid_t, app: String, title: String, bounds: CGRect, id: Int)? {
    let snapshot = list()
    let rows = snapshot["windows"] as? [Packet] ?? []
    let wantID = (m["window_id"] as? NSNumber)?.intValue ?? (m["id"] as? NSNumber)?.intValue
    let wantApp = (m["app"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let wantTitle = (m["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let wantDisp = (m["display"] as? NSNumber)?.intValue

    func parse(_ r: Packet) -> (pid: pid_t, app: String, title: String, bounds: CGRect, id: Int)? {
      guard let p = (r["pid"] as? NSNumber)?.int32Value,
        let wid = (r["id"] as? NSNumber)?.intValue,
        let b = r["bounds"] as? Packet,
        let x = (b["x"] as? NSNumber)?.doubleValue,
        let y = (b["y"] as? NSNumber)?.doubleValue,
        let w = (b["width"] as? NSNumber)?.doubleValue,
        let h = (b["height"] as? NSNumber)?.doubleValue
      else { return nil }
      return (p, r["app"] as? String ?? "", r["title"] as? String ?? "", CGRect(x: x, y: y, width: w, height: h), wid)
    }

    if let wantID, let hit = rows.first(where: { ($0["id"] as? NSNumber)?.intValue == wantID }) {
      return parse(hit)
    }
    if wantApp.isEmpty && wantTitle.isEmpty {
      if let wantDisp, m["do"] as? String == "focus",
        let onDisp = rows.first(where: { ($0["display"] as? NSNumber)?.intValue == wantDisp && $0["on_screen"] as? Bool == true })
          ?? rows.first(where: { ($0["display"] as? NSNumber)?.intValue == wantDisp })
      {
        return parse(onDisp)
      }
      if let focused = rows.first(where: { $0["focused"] as? Bool == true }) {
        return parse(focused)
      }
      if let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
        let first = rows.first(where: { ($0["pid"] as? NSNumber)?.int32Value == front })
      {
        return parse(first)
      }
      return rows.first.flatMap(parse)
    }
    let filtered = rows.filter { r in
      let a = (r["app"] as? String ?? "").lowercased()
      let t = (r["title"] as? String ?? "").lowercased()
      let d = (r["display"] as? NSNumber)?.intValue
      if !wantApp.isEmpty && !a.contains(wantApp) { return false }
      if !wantTitle.isEmpty && !t.contains(wantTitle) { return false }
      if let wantDisp, m["do"] as? String == "focus", d != wantDisp { return false }
      return true
    }
    // Prefer on-screen matches if multiple exist; otherwise take off-Space window so Space switches to it.
    if let best = filtered.first(where: { $0["on_screen"] as? Bool == true }) ?? filtered.first {
      return parse(best)
    }
    // Fall back to a running application match even if CGWindowList didn't list a title yet.
    if !wantApp.isEmpty,
      let app = NSWorkspace.shared.runningApplications.first(where: {
        ($0.localizedName ?? "").lowercased().contains(wantApp)
          || ($0.bundleIdentifier ?? "").lowercased().contains(wantApp)
      })
    {
      let b = CaptureTarget.focusedWindowBounds(forPID: app.processIdentifier) ?? .zero
      return (app.processIdentifier, app.localizedName ?? wantApp, wantTitle, b, 0)
    }
    return nil
  }

  /// Raises an exact window (switching Spaces automatically if it lives on another Space).
  static func focus(_ m: Packet) async -> Packet {
    guard AXIsProcessTrusted() else { return ["ok": false, "error": SightError.denied.localizedDescription] }
    guard let target = matchWindow(m) else {
      return ["ok": false, "error": "No matching window found. Call desktop(list_windows) to see open windows."]
    }
    guard let app = NSRunningApplication(processIdentifier: target.pid), !app.isTerminated else {
      return ["ok": false, "error": "That application is no longer running."]
    }
    NSApp.yieldActivation(to: app)
    _ = app.activate(options: [])
    if let axWin = findAXWindow(pid: target.pid, matching: target.bounds.width > 0 ? target.bounds : nil, title: target.title) {
      AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
      AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
      AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
    }
    for _ in 0..<16 {
      try? await Task.sleep(for: .milliseconds(25))
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid { break }
    }
    // Raise once more after activation settles (needed when macOS transitions Spaces).
    if let axWin = findAXWindow(pid: target.pid, matching: target.bounds.width > 0 ? target.bounds : nil, title: target.title) {
      AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
      AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
      try? await Task.sleep(for: .milliseconds(45))
    }
    let finalBounds = CaptureTarget.focusedWindowBounds(forPID: target.pid) ?? target.bounds
    let displays = CaptureTarget.displays()
    let disp = displayIndex(for: finalBounds, in: displays)
    let dispBounds = disp >= 1 && disp <= displays.count ? displays[disp - 1].bounds : CGDisplayBounds(CGMainDisplayID())
    return [
      "ok": true,
      "id": target.id,
      "pid": Int(target.pid),
      "app": target.app,
      "title": target.title,
      "display": disp,
      "bounds": CaptureTarget.packet(finalBounds),
      "display_bounds": CaptureTarget.packet(dispBounds),
    ]
  }

  /// Minimizes the frontmost or matching window via Accessibility (reversible, zero keystrokes).
  static func minimize(_ m: Packet) async -> Packet {
    guard AXIsProcessTrusted() else { return ["ok": false, "error": SightError.denied.localizedDescription] }
    guard let target = matchWindow(m) else {
      return ["ok": false, "error": "No matching window found to minimize."]
    }
    guard let axWin = findAXWindow(pid: target.pid, matching: target.bounds.width > 0 ? target.bounds : nil, title: target.title) else {
      return ["ok": false, "error": "Could not access that window via Accessibility."]
    }
    let err = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanTrue)
    return [
      "ok": err == .success,
      "id": target.id,
      "pid": Int(target.pid),
      "app": target.app,
      "title": target.title,
    ]
  }

  /// Fast native macOS Accessibility tree snapshot for AX-first everyday desktop control (~15-30ms).
  /// Strictly skips AXSecureTextField and never reads password or private text field values.
  static func axControls(bounds: CGRect, limit: Int = 72) -> [Packet] {
    guard AXIsProcessTrusted(), bounds.width > 0, bounds.height > 0 else { return [] }
    let own = ProcessInfo.processInfo.processIdentifier
    guard let front = NSWorkspace.shared.frontmostApplication,
      front.processIdentifier != own,
      !PrivacyShield.isSensitiveApp(
        bundleID: front.bundleIdentifier ?? "", name: front.localizedName ?? "")
    else { return [] }
    let pid = front.processIdentifier
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.04)
    var winRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
      let winRef, CFGetTypeID(winRef) == AXUIElementGetTypeID()
    else { return [] }
    let win = winRef as! AXUIElement
    AXUIElementSetMessagingTimeout(win, 0.04)
    let winRect = axFrame(win) ?? bounds

    let roleMap: [String: String] = [
      "AXButton": "button", "AXMenuButton": "button", "AXDisclosureTriangle": "button",
      "AXLink": "link", "AXCheckBox": "checkbox", "AXRadioButton": "radio",
      "AXSwitch": "switch", "AXTab": "tab", "AXTabButton": "tab",
      "AXMenuItem": "menuitem", "AXMenuBarItem": "menuitem",
      "AXPopUpButton": "combobox", "AXComboBox": "combobox",
      "AXTextField": "edit", "AXTextArea": "edit", "AXSearchField": "edit",
      "AXSlider": "slider", "AXIncrementor": "spinner",
      "AXStaticText": "text", "AXHeading": "text",
    ]
    let attrs: CFArray = [
      kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
      kAXPlaceholderValueAttribute, kAXHelpAttribute, kAXEnabledAttribute, kAXSelectedAttribute,
      kAXExpandedAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
    ] as CFArray

    let deadline = ProcessInfo.processInfo.systemUptime + 0.14
    var stack: [AXUIElement] = [win]
    var visited = 0
    var actionable: [Packet] = []
    var texts: [Packet] = []
    var seenKeys = Set<String>()

    while let el = stack.popLast(), visited < 320, actionable.count < limit {
      if ProcessInfo.processInfo.systemUptime >= deadline { break }
      visited += 1
      AXUIElementSetMessagingTimeout(el, 0.02)
      var valuesRef: CFArray?
      guard AXUIElementCopyMultipleAttributeValues(el, attrs, [], &valuesRef) == .success,
        let arr = valuesRef as? [Any], arr.count >= 12
      else { continue }

      let rawRole = arr[0] as? String ?? ""
      let subrole = arr[1] as? String ?? ""
      if rawRole == "AXSecureTextField" || subrole == "AXSecureTextField" { continue }
      if let enabled = arr[6] as? Bool, !enabled { continue }

      if let kids = arr[11] as? [AXUIElement], !kids.isEmpty {
        for k in kids.prefix(64).reversed() { stack.append(k) }
      }

      guard var canonical = roleMap[rawRole] else { continue }
      if subrole == "AXTabButton" { canonical = "tab" }
      if subrole == "AXSwitch" { canonical = "switch" }

      var pos = CGPoint.zero
      var sz = CGSize.zero
      guard let pObj = arr[9] as AnyObject?, CFGetTypeID(pObj) == AXValueGetTypeID(),
        let sObj = arr[10] as AnyObject?, CFGetTypeID(sObj) == AXValueGetTypeID(),
        AXValueGetValue(pObj as! AXValue, .cgPoint, &pos),
        AXValueGetValue(sObj as! AXValue, .cgSize, &sz),
        sz.width >= 3, sz.height >= 3
      else { continue }
      let rect = CGRect(origin: pos, size: sz)
      if !rect.intersects(winRect) || !rect.intersects(bounds) { continue }

      let rawTitle = (arr[2] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let rawDesc = (arr[3] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let rawPh = (arr[4] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let rawHelp = (arr[5] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let rawName = [rawTitle, rawDesc, rawPh, rawHelp].first { !$0.isEmpty } ?? ""
      if rawName.isEmpty || rawName.count > 160 { continue }
      let name = PrivacyShield.redact(rawName)
      if name.isEmpty || name.count > 96 { continue }

      let cx = max(0, min(1000, Int(((rect.midX - bounds.minX) * 1000.0 / bounds.width).rounded())))
      let cy = max(0, min(1000, Int(((rect.midY - bounds.minY) * 1000.0 / bounds.height).rounded())))
      let key = "\(canonical)|\(name)|\(cx / 4)|\(cy / 4)"
      if !seenKeys.insert(key).inserted { continue }

      var item: Packet = ["role": canonical, "name": String(name.prefix(60)), "x": cx, "y": cy]
      if let sel = arr[7] as? Bool, sel { item["state"] = "selected" }
      else if let exp = arr[8] as? Bool { item["state"] = exp ? "expanded" : "collapsed" }
      if canonical == "text" {
        if texts.count < 16 { texts.append(item) }
      } else {
        actionable.append(item)
      }
    }
    if actionable.count < limit && !texts.isEmpty {
      actionable.append(contentsOf: texts.prefix(limit - actionable.count))
    }
    return actionable
  }

  /// Fast (~2 ms) AX hit-test at global top-left `screenPoint` returning a clear actionable control
  /// role & label (button/link/menuitem/tab/checkbox/etc.), ignoring unlabeled containers, web areas,
  /// text fields, canvases, and sensitive password-manager apps.
  static func axActionableLabel(at screenPoint: CGPoint) -> (role: String, label: String)? {
    guard AXIsProcessTrusted(), screenPoint.x.isFinite, screenPoint.y.isFinite else { return nil }
    let sys = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sys, 0.03)
    var hitRef: AXUIElement?
    guard
      AXUIElementCopyElementAtPosition(sys, Float(screenPoint.x), Float(screenPoint.y), &hitRef)
        == .success,
      let hit = hitRef
    else { return nil }

    let own = ProcessInfo.processInfo.processIdentifier
    var hitPID: pid_t = 0
    if AXUIElementGetPid(hit, &hitPID) == .success {
      if hitPID == own { return nil }
      if let app = NSRunningApplication(processIdentifier: hitPID),
        PrivacyShield.isSensitiveApp(
          bundleID: app.bundleIdentifier ?? "", name: app.localizedName ?? "")
      {
        return nil
      }
    }

    let actionableRoles: [String: String] = [
      "AXButton": "button", "AXMenuButton": "button", "AXToolbarButton": "button",
      "AXDisclosureTriangle": "button", "AXDockItem": "button", "AXApplicationDockItem": "button",
      "AXLink": "link", "AXCheckBox": "checkbox", "AXRadioButton": "radio",
      "AXSwitch": "switch", "AXTab": "tab", "AXTabButton": "tab",
      "AXMenuItem": "menuitem", "AXMenuBarItem": "menuitem",
      "AXPopUpButton": "combobox",
    ]
    let transparentInnerRoles: Set<String> = [
      "AXStaticText", "AXImage", "AXGroup", "AXHeading",
    ]
    let ignoredContainerRoles: Set<String> = [
      "AXWindow", "AXWebArea", "AXScrollArea", "AXSplitGroup", "AXLayoutArea",
      "AXApplication", "AXSheet", "AXDialog", "AXUnknown", "AXCanvas",
      "AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField",
    ]
    let attrs: CFArray = [
      kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
      kAXHelpAttribute, kAXParentAttribute,
    ] as CFArray

    func trimmedString(_ raw: Any?) -> String {
      (raw as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func staticTextValue(_ el: AXUIElement) -> String {
      var valRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef) == .success {
        let v = trimmedString(valRef)
        if !v.isEmpty { return v }
      }
      return ""
    }

    func firstChildText(_ el: AXUIElement) -> String {
      var kidsRef: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &kidsRef) == .success,
        let kids = kidsRef as? [AXUIElement]
      else { return "" }
      for child in kids.prefix(6) {
        AXUIElementSetMessagingTimeout(child, 0.015)
        var roleRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(child, kAXRoleAttribute as CFString, &roleRef) == .success,
          let role = roleRef as? String,
          role == "AXStaticText" || role == "AXHeading"
        else { continue }
        var titleRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(child, kAXTitleAttribute as CFString, &titleRef) == .success {
          let t = trimmedString(titleRef)
          if !t.isEmpty { return t }
        }
        let v = staticTextValue(child)
        if !v.isEmpty { return v }
      }
      return ""
    }

    var cur: AXUIElement? = hit
    var innerText = ""
    for _ in 0..<4 {
      guard let node = cur else { break }
      AXUIElementSetMessagingTimeout(node, 0.02)
      var valuesRef: CFArray?
      guard AXUIElementCopyMultipleAttributeValues(node, attrs, [], &valuesRef) == .success,
        let arr = valuesRef as? [Any], arr.count >= 6
      else { break }

      let role = arr[0] as? String ?? ""
      let subrole = arr[1] as? String ?? ""
      if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return nil }
      if ignoredContainerRoles.contains(role) { return nil }

      let title = trimmedString(arr[2])
      let desc = trimmedString(arr[3])
      let help = trimmedString(arr[4])

      if let canonical = actionableRoles[subrole] ?? actionableRoles[role] {
        var rawLabel = [title, desc, help, innerText].first { !$0.isEmpty } ?? ""
        if rawLabel.isEmpty {
          rawLabel = firstChildText(node)
        }
        guard !rawLabel.isEmpty else { return nil }
        let clean = PrivacyShield.redact(rawLabel).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        return (canonical, String(clean.prefix(96)))
      }

      if transparentInnerRoles.contains(role) {
        if innerText.isEmpty && (role == "AXStaticText" || role == "AXHeading") {
          innerText = [title, desc, staticTextValue(node)].first { !$0.isEmpty } ?? ""
        }
        if let parentObj = arr[5] as AnyObject?, CFGetTypeID(parentObj) == AXUIElementGetTypeID() {
          cur = (parentObj as! AXUIElement)
          continue
        }
      }
      break
    }
    return nil
  }

  /// Moves and/or resizes a window, including moving it between displays.
  static func move(_ m: Packet) async -> Packet {
    guard AXIsProcessTrusted() else { return ["ok": false, "error": SightError.denied.localizedDescription] }
    guard let target = matchWindow(m) else {
      return ["ok": false, "error": "No matching window found to move."]
    }
    let displays = CaptureTarget.displays()
    guard !displays.isEmpty else { return ["ok": false, "error": "No displays available."] }
    let currentDisp = displayIndex(for: target.bounds, in: displays)
    let destDisp: Int
    if let n = (m["display"] as? NSNumber)?.intValue, n >= 1, n <= displays.count {
      destDisp = n
    } else if let dir = (m["display"] as? String)?.lowercased(),
      dir == "next" || dir == "other" || dir == "second"
    {
      if dir == "second" && displays.count >= 2 {
        destDisp = 2
      } else {
        destDisp = (currentDisp % displays.count) + 1
      }
    } else if let dir = (m["display"] as? String)?.lowercased(), dir == "main" || dir == "primary" {
      destDisp = 1
    } else {
      destDisp = currentDisp
    }
    let destBounds = displays[destDisp - 1].bounds
    // Leave menu-bar margin at the top of the destination display.
    let topPad: CGFloat = 32
    let usable = CGRect(
      x: destBounds.minX, y: destBounds.minY + topPad,
      width: destBounds.width, height: max(200, destBounds.height - topPad))

    let place = (m["place"] as? String ?? "").lowercased()
    let wantFrame: CGRect
    if let x = (m["x"] as? NSNumber)?.doubleValue,
      let y = (m["y"] as? NSNumber)?.doubleValue,
      let w = (m["w"] as? NSNumber)?.doubleValue ?? (m["width"] as? NSNumber)?.doubleValue,
      let h = (m["h"] as? NSNumber)?.doubleValue ?? (m["height"] as? NSNumber)?.doubleValue,
      w > 80, h > 80
    {
      wantFrame = CGRect(x: x, y: y, width: w, height: h)
    } else {
      wantFrame = SystemControl.quadrantFrame(place: place, usable: usable, current: target.bounds)
    }

    if let app = NSRunningApplication(processIdentifier: target.pid), !app.isTerminated {
      NSApp.yieldActivation(to: app)
      _ = app.activate(options: [])
    }
    var foundAX = findAXWindow(pid: target.pid, matching: target.bounds.width > 0 ? target.bounds : nil, title: target.title)
    if foundAX == nil {
      try? await Task.sleep(for: .milliseconds(80))
      foundAX = findAXWindow(pid: target.pid, matching: target.bounds.width > 0 ? target.bounds : nil, title: target.title)
    }
    guard let axWin = foundAX else {
      return ["ok": false, "error": "Could not access that window via Accessibility."]
    }
    AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    // Two-pass AX move+resize handles moving across displays with different sizes/DPIs cleanly.
    if wantFrame.width < target.bounds.width || wantFrame.height < target.bounds.height {
      setAXSize(axWin, wantFrame.size)
    }
    setAXPoint(axWin, wantFrame.origin)
    try? await Task.sleep(for: .milliseconds(35))
    setAXSize(axWin, wantFrame.size)
    setAXPoint(axWin, wantFrame.origin)
    AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
    try? await Task.sleep(for: .milliseconds(60))
    let actual = axFrame(axWin) ?? wantFrame
    let actualDisp = displayIndex(for: actual, in: displays)
    let actualDispBounds = actualDisp >= 1 && actualDisp <= displays.count ? displays[actualDisp - 1].bounds : destBounds
    return [
      "ok": true,
      "id": target.id,
      "pid": Int(target.pid),
      "app": target.app,
      "title": target.title,
      "display": actualDisp,
      "bounds": CaptureTarget.packet(actual),
      "display_bounds": CaptureTarget.packet(actualDispBounds),
    ]
  }

  /// Switches macOS Spaces left or right and observes activeSpaceDidChangeNotification.
  static func switchSpace(direction: String) async -> Packet {
    guard AXIsProcessTrusted() else { return ["ok": false, "error": SightError.denied.localizedDescription] }
    let dir = direction.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let keyCode: CGKeyCode
    switch dir {
    case "left", "prev", "previous": keyCode = 123
    case "right", "next": keyCode = 124
    default: return ["ok": false, "error": "switch_space direction must be 'left' or 'right'."]
    }
    var changed = false
    let observer = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
    ) { _ in changed = true }
    defer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }

    let source = CGEventSource(stateID: .hidSystemState)
    if let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
    {
      down.flags = .maskControl
      up.flags = .maskControl
      ZipSyntheticInput.tag(down)
      ZipSyntheticInput.tag(up)
      down.post(tap: .cghidEventTap)
      try? await Task.sleep(for: .milliseconds(35))
      up.post(tap: .cghidEventTap)
    }
    for _ in 0..<24 {
      try? await Task.sleep(for: .milliseconds(25))
      if changed { break }
    }
    try? await Task.sleep(for: .milliseconds(120))
    let front = NSWorkspace.shared.frontmostApplication
    let fBounds = front.flatMap { CaptureTarget.focusedWindowBounds(forPID: $0.processIdentifier) }
    let displays = CaptureTarget.displays()
    let disp = fBounds.map { displayIndex(for: $0, in: displays) } ?? 1
    let dispBounds = disp >= 1 && disp <= displays.count ? displays[disp - 1].bounds : CGDisplayBounds(CGMainDisplayID())
    return [
      "ok": true,
      "switched": changed,
      "direction": dir,
      "front_app": front?.localizedName ?? "",
      "display": disp,
      "display_bounds": CaptureTarget.packet(dispBounds),
    ]
  }
}
extension Snapshot {
  func fingerprint(_ region: Packet) throws -> String {
    guard let x = region["x"] as? Double, let y = region["y"] as? Double,
      let w = region["w"] as? Double, let h = region["h"] as? Double,
      let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { throw SightError.moved }
    let sx = Double(image.width) / 1000
    let sy = Double(image.height) / 1000
    guard
      let crop = image.cropping(
        to: CGRect(x: x * sx, y: y * sy, width: w * sx, height: h * sy).integral),
      let bitmap = CGContext(
        data: nil, width: crop.width, height: crop.height, bitsPerComponent: 8,
        bytesPerRow: 4 * crop.width, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
      let pixels = bitmap.data
    else { throw SightError.moved }
    bitmap.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
    let bytes = Data(bytes: pixels, count: crop.width * crop.height * 4)
    return Data(SHA256.hash(data: bytes)).base64EncodedString()
  }
}

/// Incrementally extracts completed JSON objects from a top-level `"steps": [ { ... }, ... ]`
/// array while tool-call arguments are still streaming over SSE (ZeroDive-style incremental
/// dispatch). Handles arbitrary nested objects/arrays and escaped quotes/braces inside strings.
struct StreamStepScanner {
  private var inString = false
  private var escaped = false
  private var depth = 0
  private var topExpectingKey = false
  private var capturingTopKey = false
  private var currentTopKey = ""
  private var lastTopKey = ""
  private var expectStepsArray = false
  private var inStepsArray = false
  private var capturingStep = false
  private var currentStep = ""
  private(set) var emittedCount = 0
  private(set) var finished = false

  mutating func feed(_ chunk: String) -> [(index: Int, step: Packet)] {
    guard !finished, !chunk.isEmpty else { return [] }
    var out: [(Int, Packet)] = []
    for ch in chunk {
      if capturingStep {
        currentStep.append(ch)
      }
      if inString {
        if escaped {
          escaped = false
          if capturingTopKey { currentTopKey.append(ch) }
        } else if ch == "\\" {
          escaped = true
        } else if ch == "\"" {
          inString = false
          if capturingTopKey {
            capturingTopKey = false
            lastTopKey = currentTopKey
            currentTopKey = ""
          }
        } else if capturingTopKey {
          currentTopKey.append(ch)
        }
        continue
      }
      if ch == "\"" {
        inString = true
        if depth == 1 && topExpectingKey && !inStepsArray {
          capturingTopKey = true
          currentTopKey = ""
        } else if expectStepsArray {
          expectStepsArray = false
        }
        continue
      }
      if ch == "{" {
        depth += 1
        if depth == 1 {
          topExpectingKey = true
          lastTopKey = ""
        } else if inStepsArray && depth == 3 && !capturingStep {
          capturingStep = true
          currentStep = "{"
        } else if expectStepsArray {
          expectStepsArray = false
        }
        continue
      }
      if ch == "}" {
        if inStepsArray && capturingStep && depth == 3 {
          capturingStep = false
          let raw = currentStep
          currentStep = ""
          if let data = raw.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? Packet
          {
            out.append((emittedCount, obj))
            emittedCount += 1
          }
        }
        depth = max(0, depth - 1)
        if depth == 0 { finished = true }
        continue
      }
      if ch == "[" {
        if depth == 1 && expectStepsArray {
          expectStepsArray = false
          inStepsArray = true
          depth = 2
        } else {
          depth += 1
          if expectStepsArray { expectStepsArray = false }
        }
        continue
      }
      if ch == "]" {
        if inStepsArray && depth == 2 {
          inStepsArray = false
          finished = true
          depth = 1
        } else {
          depth = max(0, depth - 1)
        }
        continue
      }
      if depth == 1 && !inStepsArray {
        if ch == ":" {
          topExpectingKey = false
          expectStepsArray = (lastTopKey == "steps")
        } else if ch == "," {
          topExpectingKey = true
          lastTopKey = ""
          expectStepsArray = false
        } else if expectStepsArray && !ch.isWhitespace {
          expectStepsArray = false
        }
      }
    }
    return out
  }
}

// Only the native host can authenticate. The helper supplies messages and
// the allowed tool schemas, never a destination, credential or HTTP header.
extension Provider {
  private static let allowedTools: Set<String> = [
    "desktop", "browser", "shell", "vision", "memory", "live", "caption", "reason", "web_search",
    "paste_diagram",
  ]
  /// Puts the pieces of a streamed answer back together.
  private struct Assembly {
    var text = ""
    var thought = ""
    var calls: [Int: (id: String, name: String, arguments: String)] = [:]
    var finish: String?
    var usage: Packet?
    mutating func add(_ chunk: Packet) throws {
      if chunk["error"] != nil { throw Problem.interrupted }
      if let u = chunk["usage"] as? Packet { usage = u }
      guard let choice = (chunk["choices"] as? [Packet])?.first else { return }
      if let reason = choice["finish_reason"] as? String { finish = reason }
      guard let delta = choice["delta"] as? Packet else { return }
      if let piece = delta["content"] as? String { text += piece }
      if let piece = delta["reasoning_content"] as? String { thought += piece }
      for call in delta["tool_calls"] as? [Packet] ?? [] {
        let index = (call["index"] as? NSNumber)?.intValue ?? calls.count
        var known = calls[index] ?? ("", "", "")
        if let id = call["id"] as? String, !id.isEmpty { known.id = id }
        let function = call["function"] as? Packet
        known.name += function?["name"] as? String ?? ""
        known.arguments += function?["arguments"] as? String ?? ""
        calls[index] = known
      }
    }
    var reply: Packet {
      var message: Packet = ["role": "assistant", "content": text.isEmpty && !calls.isEmpty ? NSNull() : text]
      if !thought.isEmpty { message["reasoning_content"] = thought }
      if !calls.isEmpty {
        message["tool_calls"] = calls.sorted { $0.key < $1.key }.map { index, call in
          [
            "id": call.id.isEmpty ? "call_\(index)" : call.id, "type": "function",
            "function": ["name": call.name, "arguments": call.arguments],
          ] as Packet
        }
      }
      var out: Packet = [
        "choices": [["message": message, "finish_reason": finish ?? "stop"] as Packet]
      ]
      if let usage { out["usage"] = usage }
      return out
    }
  }
  private static func passing(_ error: Error) -> Bool {
    guard let e = error as? URLError else { return false }
    return [
      .timedOut, .networkConnectionLost, .cannotConnectToHost, .dnsLookupFailed,
      .secureConnectionFailed, .cannotFindHost,
    ].contains(e.code)
  }
  /// One model turn. Asking has no side effects, so a dropped connection or a busy server is
  /// tried again instead of ending the person's task. `update` gets the answer as it grows.
  /// When `onStep` is supplied, completed JSON step objects inside `desktop`/`browser` `"steps"`
  /// arrays are emitted live as SSE tokens arrive.
  static func desktop(
    _ body: Packet, key: String, model: Model, session: URLSession,
    update: (@MainActor (String) -> Void)? = nil,
    onStep: (@MainActor (String, Int, Packet) -> Void)? = nil
  ) async throws -> Packet {
    guard body["model"] as? String == model.rawValue, !key.isEmpty,
      let messages = body["messages"] as? [Packet]
    else { throw Problem.malformed }
    let rawTools = body["tools"]
    let tools: [Packet]?
    if rawTools == nil || rawTools is NSNull {
      tools = nil
    } else if let list = rawTools as? [Packet] {
      if list.isEmpty {
        tools = nil
      } else {
        guard list.allSatisfy({
          allowedTools.contains(($0["function"] as? Packet)?["name"] as? String ?? "")
        }) else { throw Problem.malformed }
        tools = list
      }
    } else {
      throw Problem.malformed
    }
    var effort: String? = body["reasoning_effort"] as? String ?? "none"
    var data: Packet = [
      "model": model.rawValue, "messages": messages,
      "max_tokens": min(12288, max(1, (body["max_tokens"] as? NSNumber)?.intValue ?? 900)),
      "stream": true, "stream_options": ["include_usage": true], "prompt_cache_key": cacheKey,
    ]
    if let tools { data["tools"] = tools }
    if let temp = (body["temperature"] as? NSNumber)?.doubleValue { data["temperature"] = temp }
    var attempt = 0
    while true {
      try Task.checkCancellation()
      data["reasoning_effort"] = effort
      var req = URLRequest(url: endpoint)
      req.httpMethod = "POST"
      req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.timeoutInterval = effort == "none" ? 14 : 60
      req.httpBody = try JSONSerialization.data(
        withJSONObject: data, options: [.withoutEscapingSlashes])
      var wait = 0.25 * pow(3, Double(attempt))
      var emittedAnyStep = false
      do {
        let (bytes, res) = try await session.bytes(for: req)
        let http = res as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        if status == 400 && effort != nil {
          // Some models don't take a reasoning setting.
          effort = nil
          continue
        }
        guard status == 200 else {
          guard attempt < 2, [408, 409, 425, 429, 500, 502, 503, 504].contains(status) else {
            throw Problem.http(status)
          }
          if let s = http?.value(forHTTPHeaderField: "Retry-After"), let after = Double(s) {
            wait = min(4, max(wait, after))
          }
          attempt += 1
          try await Task.sleep(for: .seconds(wait))
          continue
        }
        if http?.mimeType != "text/event-stream" {
          var whole = Data()
          for try await byte in bytes {
            whole.append(byte)
            guard whole.count <= 2 * 1024 * 1024 else { throw Problem.malformed }
          }
          guard let object = try JSONSerialization.jsonObject(with: whole) as? Packet else {
            throw Problem.malformed
          }
          return ["status": status, "json": object]
        }
        var answer = Assembly()
        var stepScanner = StreamStepScanner()
        var fedArgsOffset = 0
        var done = false
        for try await line in bytes.lines {
          try Task.checkCancellation()
          guard line.hasPrefix("data:") else { continue }
          let text = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
          if text == "[DONE]" {
            done = true
            break
          }
          guard let chunk = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? Packet
          else { throw Problem.interrupted }
          let before = answer.text.count
          try answer.add(chunk)
          if let update, answer.calls.isEmpty, answer.text.count > before { await update(answer.text) }
          if let onStep, answer.calls.count == 1, let call0 = answer.calls[0],
            (call0.name == "desktop" || call0.name == "browser"),
            !stepScanner.finished
          {
            let totalCount = call0.arguments.utf8.count
            if totalCount > fedArgsOffset {
              let startIdx = call0.arguments.utf8.index(
                call0.arguments.utf8.startIndex, offsetBy: fedArgsOffset)
              let deltaStr = String(call0.arguments[startIdx...])
              fedArgsOffset = totalCount
              for item in stepScanner.feed(deltaStr) {
                emittedAnyStep = true
                await onStep(call0.name, item.index, item.step)
              }
            }
          }
        }
        guard done || answer.finish != nil else { throw Problem.interrupted }
        return ["status": status, "json": answer.reply]
      } catch {
        try Task.checkCancellation()
        var again = passing(error)
        if case Problem.interrupted = error { again = true }
        // Never silently retry an HTTP stream if a streamed step already executed side effects.
        guard again, attempt < 2, !emittedAnyStep else { throw error }
        attempt += 1
        try await Task.sleep(for: .seconds(wait))
      }
    }
  }
}
