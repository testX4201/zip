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
  private var process: Process?
  private var pipe: FileHandle?
  private let queue = DispatchQueue(label: "dev.zip.engine.write")
  private var handlers: [String: Handler] = [:]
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
    handling[id]?.cancel()
    handling[id] = nil
    open.removeValue(forKey: id)?.resume(with: result)
  }
  private func receive(_ m: Packet, _ token: UUID) {
    guard token == generation, let id = m["id"] as? String, open[id] != nil else { return }
    switch m["op"] as? String {
    case "result": finish(id, .success(m))
    case "error": finish(id, .failure(JobError(m["text"] as? String ?? "Stopped.")))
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
  func request(_ packet: Packet, handler: Handler? = nil) async throws -> Packet {
    try Task.checkCancellation()
    try connect()
    let id = UUID().uuidString
    if let handler {
      guard running == nil else { throw JobError("Another action is running.") }
      running = id
      handlers[id] = handler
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
    _ text: String, model: Model?, shot: Snapshot?, point: LabelBox?, handler: @escaping Handler
  ) async throws -> Packet {
    var packet: Packet = ["op": "start", "text": text]
    if let model { packet["model"] = model.rawValue }
    if let p = point { packet["point"] = ["x": 1000 * p.rect.midX, "y": 1000 * p.rect.midY] }
    if let target = shot?.source {
      let f = target.bounds
      let app = NSRunningApplication(processIdentifier: target.pid)
      packet["target"] =
        [
          "pid": Int(target.pid), "bundle": app?.bundleIdentifier ?? "", "name": shot?.name ?? "",
          "bounds": ["x": f.minX, "y": f.minY, "width": f.width, "height": f.height],
        ] as Packet
    }
    return try await request(packet, handler: handler)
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
  @MainActor func activateWindow() async throws {
    try check()
    guard AXIsProcessTrusted() else {
      _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
      throw SightError.denied
    }
    guard let app = NSRunningApplication(processIdentifier: pid),
      pid != ProcessInfo.processInfo.processIdentifier
    else { throw SightError.moved }
    _ = app.activate(options: [])
    for _ in 0..<18 {
      try await Task.sleep(for: .milliseconds(45))
      try check()
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
        try await Task.sleep(for: .milliseconds(85))
        return
      }
    }
    throw SightError.moved
  }
  @MainActor func verify(_ step: Packet) throws {
    try check()
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
      throw SightError.moved
    }
    guard
      let windows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]
    else { throw SightError.moved }
    let pt: CGPoint?
    if let x = step["x"] as? Double, let y = step["y"] as? Double {
      pt = CGPoint(
        x: bounds.minX + min(bounds.width - 1, (bounds.width * x / 1000).rounded()),
        y: bounds.minY + min(bounds.height - 1, (bounds.height * y / 1000).rounded()))
    } else {
      pt = nil
    }
    for w in windows {
      if (w[kCGWindowNumber as String] as? CGWindowID) == id { return }
      guard (w[kCGWindowAlpha as String] as? Double ?? 1) > 0,
        let b = w[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: b)
      else { continue }
      if let pt, rect.contains(pt) { throw SightError.moved }
      if w[kCGWindowOwnerPID as String] as? pid_t == pid && w[kCGWindowLayer as String] as? Int == 0
      {
        throw SightError.moved
      }
    }
    throw SightError.moved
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
// the upstream desktop schema, never a destination, credential or HTTP header.
extension Provider {
  static func desktop(_ body: Packet, key: String, model: Model, session: URLSession) async throws
    -> Packet
  {
    guard body["model"] as? String == model.rawValue, !key.isEmpty,
      let messages = body["messages"] as? [Packet], let tools = body["tools"] as? [Packet],
      tools.count == 1, (tools[0]["function"] as? Packet)?["name"] as? String == "desktop"
    else { throw Problem.malformed }
    for direct in [true, false] {
      try Task.checkCancellation()
      var req = URLRequest(url: endpoint)
      req.httpMethod = "POST"
      req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      var data: Packet = [
        "model": model.rawValue, "messages": messages, "tools": tools, "max_tokens": 900,
        "stream": false,
      ]
      if direct { data["reasoning_effort"] = "none" }
      req.httpBody = try JSONSerialization.data(
        withJSONObject: data, options: [.withoutEscapingSlashes])
      let (reply, res) = try await session.data(for: req)
      let status = (res as? HTTPURLResponse)?.statusCode ?? 0
      if status == 400 && direct { continue }
      guard status == 200 else { throw Problem.http(status) }
      guard reply.count <= 1024 * 1024,
        let object = try JSONSerialization.jsonObject(with: reply) as? Packet
      else { throw Problem.malformed }
      return ["status": status, "json": object]
    }
    throw Problem.empty
  }
}
