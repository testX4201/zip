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
  private var handling: [String: Task<Void, Never>] = [:]
  private var generation = UUID()
  private var running: String?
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
    p.arguments = [
      "--no-warnings", "--jitless", base.appendingPathComponent("zip/engine.cjs").path,
    ]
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
    handling[id]?.cancel()
    handling[id] = nil
    open.removeValue(forKey: id)?.resume(with: result)
  }
  private func receive(_ m: Packet, _ token: UUID) {
    guard token == generation, let id = m["id"] as? String, open[id] != nil else { return }
    switch m["op"] as? String {
    case "result": finish(id, .success(m))
    case "error": finish(id, .failure(JobError(m["text"] as? String ?? "Stopped.")))
    case "progress", "pulse", "cursor", "caption", "memory":
      guard let notify = events[id] else { return }
      Task { @MainActor in notify(m) }
    default:
      guard let handle = handlers[id], let seq = m["seq"] as? Int, running == id else { return }
      handling[id] = Task { @MainActor in
        do {
          let value = try await handle(m)
          guard self.running == id && !Task.isCancelled else { return }
          self.send(["op": "reply", "id": id, "seq": seq, "value": value])
        } catch {
          guard self.running == id else { return }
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
  func chrome(_ action: String, args: Packet = [:]) async throws -> Any {
    var packet = args
    packet["op"] = "chrome"
    packet["action"] = action
    let reply = try await request(packet)
    return reply["value"] ?? true
  }
  func run(
    _ text: String, model: Model?, shot: Snapshot?, point: LabelBox?, trust: String = "strict",
    thinking: String = "auto", memory: [String: String] = [:], history: [[String: String]] = [],
    fallbackTarget: CaptureTarget? = nil, initialFrame: String? = nil,
    onEvent: Event? = nil, handler: @escaping Handler
  ) async throws -> Packet {
    var packet: Packet = [
      "op": "start", "text": text, "trust": trust, "thinking": thinking,
      "hostPid": Int(ProcessInfo.processInfo.processIdentifier),
      "nativePointer": true,
    ]
    if let initialFrame, !initialFrame.isEmpty { packet["initialFrame"] = initialFrame }
    if !memory.isEmpty { packet["memory"] = memory }
    if !history.isEmpty { packet["history"] = history }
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
  func stop(_ reset: Bool = false) {
    if let id = running {
      send(["op": "cancel"])
      finish(id, .failure(CancellationError()))
    }
    if reset { send(["op": "reset"]) }
  }
}

extension CaptureTarget {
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
          if NSWorkspace.shared.frontmostApplication?.processIdentifier != own { return }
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
    if fast && NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return }
    NSApp.yieldActivation(to: app)
    _ = app.activate(options: [])
    for _ in 0..<18 {
      try await Task.sleep(for: .milliseconds(fast ? 20 : 45))
      try check()
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
        if !fast { try await Task.sleep(for: .milliseconds(85)) }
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

// Only the native host can authenticate. The helper supplies messages and
// the allowed tool schemas, never a destination, credential or HTTP header.
extension Provider {
  private static let allowedTools: Set<String> = [
    "desktop", "browser", "shell", "vision", "memory", "reflex", "caption", "reason", "web_search",
  ]
  static func desktop(_ body: Packet, key: String, model: Model, session: URLSession) async throws
    -> Packet
  {
    guard body["model"] as? String == model.rawValue, !key.isEmpty,
      let messages = body["messages"] as? [Packet]
    else { throw Problem.malformed }
    let tools = body["tools"] as? [Packet]
    if let tools {
      guard !tools.isEmpty, tools.count <= allowedTools.count,
        tools.allSatisfy({
          let name = ($0["function"] as? Packet)?["name"] as? String ?? ""
          return allowedTools.contains(name)
        })
      else { throw Problem.malformed }
    }
    let requestedEffort = body["reasoning_effort"] as? String
    let requestedMaxTokens = min(12288, max(16, body["max_tokens"] as? Int ?? 900))
    let attempts: [String?] =
      requestedEffort != nil ? [requestedEffort, nil] : ["none", nil]
    for (idx, effort) in attempts.enumerated() {
      try Task.checkCancellation()
      var req = URLRequest(url: endpoint)
      req.httpMethod = "POST"
      req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      var data: Packet = [
        "model": model.rawValue, "messages": messages, "max_tokens": requestedMaxTokens,
        "stream": false,
      ]
      if let tools { data["tools"] = tools }
      if let effort { data["reasoning_effort"] = effort }
      if let temp = body["temperature"] as? Double { data["temperature"] = temp }
      req.httpBody = try JSONSerialization.data(
        withJSONObject: data, options: [.withoutEscapingSlashes])
      let (reply, res) = try await session.data(for: req)
      let status = (res as? HTTPURLResponse)?.statusCode ?? 0
      if status == 400 && idx == 0 && effort != nil { continue }
      guard status == 200 else { throw Problem.http(status) }
      guard reply.count <= 2 * 1024 * 1024,
        let object = try JSONSerialization.jsonObject(with: reply) as? Packet
      else { throw Problem.malformed }
      return ["status": status, "json": object]
    }
    throw Problem.empty
  }
}
