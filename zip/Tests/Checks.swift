import AppKit
import SwiftUI

final class FixtureServer: URLProtocol, @unchecked Sendable {
  override class func canInit(with r: URLRequest) -> Bool { true }
  override class func canonicalRequest(for r: URLRequest) -> URLRequest { r }
  override func startLoading() {
    if request.value(forHTTPHeaderField: "Accept") != "text/event-stream" {
      precondition(request.url == Provider.endpoint)
      precondition(
        request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic_secret_98765432")
      var body = request.httpBody ?? Data()
      if let input = request.httpBodyStream {
        input.open()
        defer { input.close() }
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
          let count = input.read(&bytes, maxLength: bytes.count)
          if count <= 0 { break }
          body.append(contentsOf: bytes.prefix(count))
        }
      }
      precondition(!String(decoding: body, as: UTF8.self).contains("synthetic_secret_98765432"))
      let payload = try! JSONSerialization.jsonObject(with: body) as! Packet
      let tools = payload["tools"] as! [Packet]
      precondition((tools.first?["function"] as? Packet)?["name"] as? String == "desktop")
      let messages = payload["messages"] as! [Packet]
      let final = messages.contains { ($0["role"] as? String) == "tool" }
      let demo = String(decoding: body, as: UTF8.self).contains(
        "Click Open for the earliest unpaid invoice")
      var answer: Packet = ["role": "assistant"]
      if demo && final {
        // A local Vision read substitutes for the second model call. The
        // reference changes each test and is only present in the new image.
        let parts = messages.last!["content"] as! [Packet]
        let url = (parts.last!["image_url"] as! Packet)["url"] as! String
        let data = Data(base64Encoded: String(url.split(separator: ",").last!))!
        let boxes = try! Snapshot.read(data)
        answer["content"] =
          boxes.first(where: { $0.text.contains("LETO-") })?.text ?? "Code missing"
      } else if demo {
        let args = #"{"steps":[{"action":"click","x":839,"y":538,"effect":"none"}]}"#
        answer["tool_calls"] = [
          ["id": "button", "type": "function", "function": ["name": "desktop", "arguments": args]]
            as Packet
        ]
      } else if final {
        answer["content"] = "Marked the date."
      } else {
        let args =
          #"{"steps":[{"action":"label","text":"14 Jan","x":460,"y":530,"effect":"none"}]}"#
        answer["tool_calls"] = [
          ["id": "first", "type": "function", "function": ["name": "desktop", "arguments": args]]
            as Packet
        ]
      }
      let choice: Packet = ["message": answer, "finish_reason": final ? "stop" : "tool_calls"]
      let response = HTTPURLResponse(
        url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(
        self, didLoad: try! JSONSerialization.data(withJSONObject: ["choices": [choice]]))
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    let response = HTTPURLResponse(
      url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "text/event-stream"])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    let chunks = [
      #"data: {"choices":[{"delta":{"content":"Hello "}}]}"#,
      #"data: {"choices":[{"delta":{"content":"Leto."},"finish_reason":"stop"}]}"#,
    ]
    for chunk in chunks { client?.urlProtocol(self, didLoad: Data((chunk + "\n\n").utf8)) }
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}
@main struct Checks {
  @MainActor static func main() {
    let _ = NSApplication.shared
    NSApp.setActivationPolicy(.accessory)
    NSApp.appearance = NSAppearance(named: .darkAqua)
    Task { @MainActor in
      do {
        try await checks()
        exit(0)
      } catch {
        print("Check failed", error.localizedDescription)
        exit(1)
      }
    }
    NSApp.run()
  }
  @MainActor static func checks() async throws {
    if CommandLine.arguments.contains("--menu-only") {
      _ = try? Snapshot.read(fixture())
      try await checkMenu(Session())
      return
    }
    let sample = fixture()
    let boxes = try Snapshot.read(sample)
    let date = Compose.offline("14 Jan", boxes: boxes)
    print("OCR", boxes.count, boxes.map { $0.text })
    precondition(date != nil && date!.rect.midX > 0.36 && date!.rect.midX < 0.62)
    precondition(LabelBox.resolve("2 and press", in: boxes) == nil)
    precondition(LabelBox.resolve("0", in: boxes) == nil)
    precondition(LabelBox.resolve(String(date!.id), in: boxes) == date)
    var parser = EventStream()
    for v in [
      #"data: {"choices":[{"delta":{"reasoning_content":"ignored"}}]}"#,
      #"data: {"choices":[{"delta":{"content":"Le"}}]}"#,
      #"data: {"choices":[{"delta":{"content":"to"},"finish_reason":"stop"}]}"#,
    ] {
      _ = try parser.read(v)
    }
    let reply = try parser.verified()
    precondition(reply == "Leto")
    do {
      _ = try EventStream().verified()
      fatalError("Truncated stream")
    } catch {}
    let sandboxKey = "synthetic_secret_98765432"
    let req = try Provider.request(
      key: sandboxKey, model: .flash, system: "fixture", prompt: "what?", image: sample, limit: 128,
      noThinking: true)
    precondition(req.url?.host == "api.fireworks.ai" && req.url?.scheme == "https")
    precondition(!String(decoding: req.httpBody!, as: UTF8.self).contains(sandboxKey))
    precondition(req.value(forHTTPHeaderField: "Authorization") == "Bearer " + sandboxKey)
    print("PASS  Vision, target checks, signed API header, event stream, incomplete stream")
    var c = Cadence()
    var start = 0.0
    for i in 0...20 {
      let t = Double(i) * 0.04
      if c.delay(now: t, speaking: true) < 0.001 {
        start = t
        break
      }
    }
    precondition(start > 0 && start < 0.51)
    print("PASS  Continuous input queued a preview after", start, "sec")
    let live = Live()
    live.start()
    var calls = 0
    var finished = ""
    live.complete = { q, r in finished = r.text }
    let fn: Live.Infer = { q, emit in
      calls += 1
      try await Task.sleep(for: .milliseconds(120))
      emit(q)
      try await Task.sleep(for: .milliseconds(120))
      return Reply(text: q, first: 120, elapsed: 240)
    }
    live.schedule("which unpaid", speaking: true, run: fn)
    try await Task.sleep(for: .milliseconds(355))
    precondition(live.preview == "which unpaid" && live.accept("which unpaid"))
    try await Task.sleep(for: .milliseconds(300))
    precondition(calls == 1 && finished == "which unpaid" && !live.active)
    live.start()
    live.schedule("first draft", speaking: false, run: fn)
    live.clear(off: true)
    try await Task.sleep(for: .milliseconds(350))
    precondition(calls == 1 && !live.waiting)
    live.start()
    live.schedule("answer early", speaking: false) { q, emit in
      try? await Task.sleep(for: .milliseconds(1790))
      emit("obsolete")
      return Reply(text: "obsolete", first: 1790, elapsed: 1790)
    }
    try await Task.sleep(for: .milliseconds(300))
    live.schedule("answer early and briefly", speaking: false, run: fn)
    try await Task.sleep(for: .milliseconds(2020))
    precondition(live.preview == "answer early and briefly" && calls == 2)
    print("PASS  Partial streaming, Enter reuses stream, stop before dispatch, stale reply ignored")
    let s = Session()
    s.sample()
    s.liveEdit()
    for _ in 0..<120 {
      if s.point?.text == "14 Jan" { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    precondition(s.point?.text == "14 Jan")
    s.run()
    for _ in 0..<100 {
      if s.turns.last?.answer == "14 Jan" { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    precondition(s.turns.last?.answer == "14 Jan")
    print("PASS  Invoice → offline Point → verified selection")
    s.clear()
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [FixtureServer.self]
    s.transport = URLSession(configuration: conf)
    s.connect(sandboxKey, .flash, "Synthetic")
    precondition(!s.liveTypingEnabled)
    precondition(Session.looksLikeRefusal("I don't have access to your Mac's Reminders app."))
    precondition(Session.looksLikeRefusal("It looks like your message got cut off — what can I help with?"))
    precondition(!Session.looksLikeRefusal("Today is Monday, December 21, 2026."))
    s.liveTypingEnabled = true
    s.input = "draft an invoice reminder"
    s.liveEdit()
    try await Task.sleep(for: .milliseconds(1100))
    precondition(s.intent == .draft && s.live.preview == "Hello Leto." && s.live.sent == 1)
    s.run()
    s.liveTypingEnabled = false
    precondition(s.editing == "Hello Leto." && s.turns.count == 1)
    precondition(Compose.route(.ask, "point to the invoice", attached: true) == .point)
    s.input = "why is this late?"
    s.liveEdit()
    s.stop()
    try await Task.sleep(for: .milliseconds(310))
    precondition(!s.live.active && s.turns.count == 1)
    var callsSeen: [String] = []
    let target: Packet = [
      "pid": -1, "name": "Fixture", "bundle": "dev.zip.test",
      "bounds": ["x": 0, "y": 0, "width": 750, "height": 336],
    ]
    let packet: Packet = [
      "op": "start", "model": Model.flash.rawValue, "text": "do: mark the date", "target": target,
    ]
    let completion = try await s.engine.request(packet) { m in
      let op = m["op"] as! String
      callsSeen.append(op)
      switch op {
      case "frame": return "data:image/jpeg;base64," + sample.base64EncodedString()
      case "inference":
        return try await Provider.desktop(
          m["body"] as! Packet, key: sandboxKey, model: .flash, session: s.transport)
      case "mark":
        precondition((m["mark"] as? Packet)?["text"] as? String == "14 Jan")
        return true
      default: fatalError("Unexpected request for Mac input")
      }
    }
    precondition(completion["text"] as? String == "Marked the date.")
    precondition(callsSeen == ["frame", "inference", "mark", "frame", "inference"])
    print(
      "PASS  Packaged Opensky loop → native Fireworks HTTP fixture → tool call → second image → answer"
    )
    let elapsed = try await testInvoiceLoop(
      s.engine, sandboxKey, .flash, session: s.transport, progress: { _ in })
    precondition(elapsed > 0)
    print("PASS  Synthetic invoice click and fresh code verified by Vision")
    s.disconnect()
    print(
      "PASS  Automatic live mode, simulated Fireworks SSE over URLSession, draft handoff, cancellation"
    )
    let original = Snapshot(name: "Fixture", jpeg: sample, source: nil)
    let part: Packet = ["x": 0.0, "y": 0.0, "w": 100.0, "h": 150.0]
    let a = try original.fingerprint(part)
    let b = try original.fingerprint(part)
    let other = try original.fingerprint(["x": 100.0, "y": 500.0, "w": 100.0, "h": 150.0])
    precondition(a == b && other != a)
    let cgSrc = CGImageSourceCreateWithData(sample as CFData, nil)!
    let baseImg = CGImageSourceCreateImageAtIndex(cgSrc, 0, nil)!
    let staticBoard = try MediaWatcher.composeStoryboard([
      (baseImg, "#1 +0.0s"), (baseImg, "#2 +1.0s"), (baseImg, "#3 +2.0s"), (baseImg, "#4 +3.0s"),
    ])
    precondition(staticBoard.grid == "2x2" && staticBoard.motion < 0.005 && !staticBoard.jpeg.isEmpty)
    let darkRep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: baseImg.width, pixelsHigh: baseImg.height,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let darkImg = darkRep.cgImage!
    let movingBoard = try MediaWatcher.composeStoryboard([
      (baseImg, "#1 +0.0s"), (darkImg, "#2 +1.0s"), (baseImg, "#3 +2.0s"),
      (darkImg, "#4 +3.0s"), (baseImg, "#5 +4.0s"), (baseImg, "#6 +5.0s"),
    ])
    precondition(movingBoard.grid == "3x2" && movingBoard.motion > 0.15)
    let boardLabels = try Snapshot.read(movingBoard.jpeg)
    precondition(boardLabels.contains(where: { $0.text.contains("+0.0s") || $0.text.contains("#1") }))
    print("PASS  MediaWatcher storyboard compositing (2x2 & 3x2), motion scoring & Vision OCR badges")
    s.input = "label Zip · Opensky connected"
    s.liveEdit()
    for _ in 0..<80 {
      if !s.route.isEmpty { break }
      try await Task.sleep(for: .milliseconds(60))
    }
    precondition(s.route == "Show a label" && !s.live.active)
    s.run()
    for _ in 0..<65 {
      if s.turns.last?.local == true { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    precondition(s.turns.last?.answer == "Highlighted on your Mac.")
    print("PASS  Swift → packaged Opensky parser → real headless runner → local overlay")
    s.clear()
    s.input = "open calculator"
    s.endDictation()
    s.liveEdit()
    for _ in 0..<40 {
      if s.approval != nil { break }
      try await Task.sleep(for: .milliseconds(65))
    }
    precondition(s.approval?.title == "Open calculator?")
    s.approve(false)
    try await Task.sleep(for: .milliseconds(350))
    precondition(!s.working && s.turns.isEmpty && s.info == "Cancelled.")
    print("PASS  Native refusal cancels launch before the OpenSky driver")
    s.clear()
    precondition(!Permissions.buildToken.isEmpty && Permissions.buildToken == Permissions.buildToken)
    s.applyFailure(SightError.screenRecording)
    precondition(s.permissionIssue == .screenRecording && !s.failure.isEmpty)
    s.dismissNotices()
    precondition(s.permissionIssue == nil && s.failure.isEmpty && s.info.isEmpty)
    s.applyFailure(SightError.denied)
    precondition(s.permissionIssue == .accessibility)
    s.resetThread()
    precondition(s.permissionIssue == nil && s.failure.isEmpty)
    precondition(
      Session.detectPermissionIssue(message: "Accessibility access is required.") == .accessibility)
    precondition(
      Session.detectPermissionIssue(message: "Screen Recording isn’t active.") == .screenRecording)
    precondition(Session.detectPermissionIssue(message: "Network timed out.") == nil)
    print("PASS  Permission issue detection, build token stability, and notice dismissal")

    // Made-up keys in the shape Google and Fireworks use.
    let googleKey = "AIza" + String(repeating: "x", count: 35)
    precondition(KeyOwner.of(googleKey) == .google && KeyOwner.of(" " + googleKey + "\n") == .google)
    precondition(KeyOwner.of("AQ." + String(repeating: "x", count: 45)) == .google)
    precondition(KeyOwner.of("fw_" + String(repeating: "x", count: 24)) == .fireworks)
    precondition(KeyOwner.of("AIza") == nil && KeyOwner.of("What is AQ. short for in chemistry?") == nil)
    precondition(KeyOwner.appears(in: "use " + googleKey + " for this") && !KeyOwner.appears(in: "open fw_notes"))
    // The first two are Google's own words for a wrong key and for no key.
    precondition(Gemini.failure("API key not valid. Please pass a valid API key.") == .rejected)
    precondition(Gemini.failure("Permission denied on the service.") == .blocked)
    precondition(Gemini.failure("API key expired. Please renew the API key.") == .expired)
    precondition(Gemini.failure("You exceeded your current quota, please check your plan.") == .limited)
    precondition(Gemini.failure("") == .silent)
    let guarded = Session()
    guarded.connect("synthetic_secret_98765432", .flash, "Test")
    guarded.input = googleKey
    guarded.liveEdit()
    precondition(guarded.prefs && guarded.pastedKey == googleKey && guarded.input.isEmpty)
    guarded.prefs = false
    precondition(guarded.pastedKey == nil)
    guarded.input = "sign in with " + googleKey
    guarded.run()
    precondition(!guarded.working && !guarded.prefs && guarded.failure.contains("API key"))
    guarded.input = "sign in with synthetic_secret_98765432"
    guarded.run()
    precondition(!guarded.working && guarded.failure.contains("API key"))
    precondition(guarded.promptHistory.isEmpty, "a key reached the prompt history")
    let scratch = Vault(account: "Check", service: "dev.zip.test." + UUID().uuidString)
    precondition(!scratch.isSaved && scratch.store("one") && scratch.isSaved)
    precondition(scratch.store("two") && scratch.read() == "two")
    precondition(scratch.forget() && !scratch.isSaved)
    print("PASS  API keys recognized, kept out of prompts and history, saved and removed in Keychain")

    // Verify click-through overlays (like ZipCursor) never obstruct CaptureTarget.verify,
    // while interactive Zip windows still block clicks inside Zip's own UI.
    let fakeOwnPID: pid_t = 4242
    let clickThroughPanel = NSPanel(
      contentRect: CGRect(x: 450, y: 450, width: 200, height: 100),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    clickThroughPanel.ignoresMouseEvents = true
    let interactivePanel = NSPanel(
      contentRect: CGRect(x: 10, y: 10, width: 280, height: 60),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    interactivePanel.ignoresMouseEvents = false
    let clickThroughID = CGWindowID(max(1, clickThroughPanel.windowNumber))
    let interactiveID = CGWindowID(max(2, interactivePanel.windowNumber))
    let syntheticWindows: [Packet] = [
      [
        kCGWindowNumber as String: NSNumber(value: clickThroughID),
        kCGWindowOwnerPID as String: NSNumber(value: fakeOwnPID),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 450, y: 450, width: 200, height: 100)
          .dictionaryRepresentation,
      ],
      [
        kCGWindowNumber as String: NSNumber(value: interactiveID),
        kCGWindowOwnerPID as String: NSNumber(value: fakeOwnPID),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 10, y: 10, width: 280, height: 60)
          .dictionaryRepresentation,
      ],
    ]
    let ignoredIDs: Set<CGWindowID> = [clickThroughID]
    precondition(
      !CaptureTarget.isObstructed(
        point: CGPoint(x: 500, y: 500), ownPID: fakeOwnPID, windowList: syntheticWindows,
        clickThroughIDs: ignoredIDs),
      "Click-through overlay like ZipCursor must NOT block desktop clicks")
    precondition(
      CaptureTarget.isObstructed(
        point: CGPoint(x: 100, y: 30), ownPID: fakeOwnPID, windowList: syntheticWindows,
        clickThroughIDs: ignoredIDs),
      "Interactive Zip panel must still block desktop clicks")
    let fallbackTarget = CaptureTarget.mainDisplayFallback(preferredPID: 123)
    precondition(fallbackTarget.isDisplay && fallbackTarget.bounds.width > 100 && fallbackTarget.bounds.height > 100)
    let arc = NativePointer.interpolateArc(
      from: CGPoint(x: 100, y: 100), to: CGPoint(x: 600, y: 400), steps: 10, curved: true)
    precondition(arc.count == 10 && arc.last == CGPoint(x: 600, y: 400))
    let tuplePts = NativePointer.resolvePoints(
      [[500, 250], ["x": 1000, "y": 500], ["screen_x": 120, "screen_y": 80]],
      bounds: CGRect(x: 0, y: 0, width: 1000, height: 1000))
    precondition(
      tuplePts.count == 3 && tuplePts[0] == CGPoint(x: 500, y: 250)
        && tuplePts[1] == CGPoint(x: 999, y: 500) && tuplePts[2] == CGPoint(x: 120, y: 80))
    precondition(NativePointer.virtualKeyCode(for: "return") == 36)
    precondition(NativePointer.virtualKeyCode(for: "escape") == 53)
    precondition(NativePointer.virtualKeyCode(for: "tab") == 48)
    // Fullscreen Chrome split-window selection & target obstruction regression check
    let chromePID: pid_t = 4458
    let chromeFullscreenWindows: [Packet] = [
      [
        kCGWindowNumber as String: NSNumber(value: 1918),
        kCGWindowOwnerPID as String: NSNumber(value: chromePID),
        kCGWindowLayer as String: NSNumber(value: 26),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 0, y: 0, width: 1470, height: 33)
          .dictionaryRepresentation,
      ],
      [
        kCGWindowNumber as String: NSNumber(value: 126),
        kCGWindowOwnerPID as String: NSNumber(value: chromePID),
        kCGWindowLayer as String: NSNumber(value: 0),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 0, y: 33, width: 1470, height: 41)
          .dictionaryRepresentation,
      ],
      [
        kCGWindowNumber as String: NSNumber(value: 212),
        kCGWindowOwnerPID as String: NSNumber(value: chromePID),
        kCGWindowLayer as String: NSNumber(value: 0),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 0, y: 33, width: 1470, height: 124)
          .dictionaryRepresentation,
      ],
      [
        kCGWindowNumber as String: NSNumber(value: 123),
        kCGWindowOwnerPID as String: NSNumber(value: chromePID),
        kCGWindowLayer as String: NSNumber(value: 0),
        kCGWindowAlpha as String: NSNumber(value: 1.0),
        kCGWindowBounds as String: CGRect(x: 0, y: 121, width: 1470, height: 835)
          .dictionaryRepresentation,
      ],
    ]
    let chosenChrome = CaptureTarget.selectBestWindow(
      forPID: chromePID, from: chromeFullscreenWindows)
    precondition(
      chosenChrome?.id == 123 && chosenChrome?.bounds == CGRect(x: 0, y: 121, width: 1470, height: 835),
      "Fullscreen Chrome window selection must pick largest content window (123), not blank overlay (212)")
    precondition(
      !CaptureTarget.isTargetWindowObstructed(
        targetID: 123, targetPID: chromePID, point: CGPoint(x: 735, y: 538), ownPID: fakeOwnPID,
        windowList: chromeFullscreenWindows, clickThroughIDs: ignoredIDs),
      "Chrome fullscreen auxiliary toolbar/overlay windows must NOT trigger SightError.moved on content window")
    precondition(
      !CaptureTarget.isTargetWindowObstructed(
        targetID: 123, targetPID: chromePID, point: nil, ownPID: fakeOwnPID,
        windowList: chromeFullscreenWindows, clickThroughIDs: ignoredIDs),
      "Scroll without explicit point must NOT be obstructed by same-app fullscreen toolbar windows")
    // 120Hz ReflexEngine BGRA color trigger & bullseye centroid checks
    var greenBuf = [UInt8](repeating: 0, count: 64 * 64 * 4)
    for i in 0..<(64 * 64) {
      greenBuf[i * 4] = 106  // B
      greenBuf[i * 4 + 1] = 219  // G
      greenBuf[i * 4 + 2] = 75  // R
      greenBuf[i * 4 + 3] = 255  // A
    }
    let avgGreen = greenBuf.withUnsafeBufferPointer {
      ReflexEngine.sampleAverageRGB(bgra: $0.baseAddress!, width: 64, height: 64, bytesPerRow: 64 * 4)
    }
    precondition(
      avgGreen != nil && ReflexEngine.isGreenTrigger(r: avgGreen!.r, g: avgGreen!.g, b: avgGreen!.b),
      "ReflexEngine must detect Human Benchmark green (#4bdb6a) in BGRA buffer")
    var aimBuf = [UInt8](repeating: 0, count: 160 * 120 * 4)
    for y in 0..<120 {
      for x in 0..<160 {
        let o = (y * 160 + x) * 4
        let isTarget = (x - 110) * (x - 110) + (y - 75) * (y - 75) <= 10 * 10
        aimBuf[o] = isTarget ? 255 : 209  // B (#2b87d1 blue arena vs white target)
        aimBuf[o + 1] = isTarget ? 255 : 135  // G
        aimBuf[o + 2] = isTarget ? 255 : 43  // R
        aimBuf[o + 3] = 255
      }
    }
    let aimPt = aimBuf.withUnsafeBufferPointer {
      ReflexEngine.findBrightTargetCentroid(
        bgra: $0.baseAddress!, width: 160, height: 120, bytesPerRow: 160 * 4)
    }
    precondition(
      aimPt != nil && abs(aimPt!.x - 110.0 / 160.0) < 0.04 && abs(aimPt!.y - 75.0 / 120.0) < 0.04,
      "ReflexEngine must locate white bullseye centroid on blue arena in BGRA buffer")
    // A changed area counts, and a playing video does not.
    let still = [UInt8](repeating: 40, count: 320 * 180)
    var moved = still
    for y in 0..<18 { for x in 0..<18 { moved[y * 320 + x] = 200 } }
    let changed = ScreenWatch.changedTiles(prev: still, cur: moved, width: 320, height: 180)
    precondition(changed == Set([0]), "ScreenWatch must notice the changed corner")
    precondition(ScreenWatch.changedTiles(prev: still, cur: still, width: 320, height: 180).isEmpty)
    precondition(ScreenWatch.withoutMotion(changed, recent: [changed]) == changed)
    precondition(
      ScreenWatch.withoutMotion(changed, recent: Array(repeating: changed, count: 10)).isEmpty,
      "ScreenWatch must ignore an area that never stops moving")
    // Freefall session-chord safety guard (Lock / Log Out / Force Quit refused; Cmd+A / Cmd+V allowed)
    precondition(
      NativePointer.isRefusedSessionChord(keyCode: 12, flags: [.maskCommand, .maskControl]),
      "Ctrl+Cmd+Q must be refused")
    precondition(
      NativePointer.isRefusedSessionChord(keyCode: 12, flags: [.maskCommand, .maskShift]),
      "Cmd+Shift+Q must be refused")
    precondition(
      NativePointer.isRefusedSessionChord(keyCode: 53, flags: [.maskCommand, .maskAlternate]),
      "Cmd+Option+Escape must be refused")
    precondition(
      !NativePointer.isRefusedSessionChord(keyCode: 0, flags: [.maskCommand]),
      "Cmd+A must be allowed")
    precondition(
      !NativePointer.isRefusedSessionChord(keyCode: 9, flags: [.maskCommand]),
      "Cmd+V must be allowed")
    // ZeroDive-style incremental SSE JSON step scanner (handles nested objects, escaped quotes/braces, and top-level decoy values)
    var scanner = StreamStepScanner()
    let streamedArgs =
      #"{"note":"steps","steps":[{"action":"click","text":"Save \"Now\" {1}"},{"action":"type","text":"hi [2] }","canvas_roi":{"x":1,"y":2}},{"action":"press","text":"Return"}],"done":"All set."}"#
    var extractedSteps: [(Int, Packet)] = []
    var idxPos = streamedArgs.startIndex
    while idxPos < streamedArgs.endIndex {
      let nextPos = streamedArgs.index(idxPos, offsetBy: 7, limitedBy: streamedArgs.endIndex) ?? streamedArgs.endIndex
      extractedSteps.append(contentsOf: scanner.feed(String(streamedArgs[idxPos..<nextPos])))
      idxPos = nextPos
    }
    precondition(
      extractedSteps.count == 3 && scanner.finished,
      "StreamStepScanner must extract all 3 steps across arbitrary chunk splits")
    precondition(
      extractedSteps[0].0 == 0 && extractedSteps[0].1["action"] as? String == "click"
        && extractedSteps[0].1["text"] as? String == #"Save "Now" {1}"#,
      "StreamStepScanner must preserve escaped quotes and braces inside string values")
    precondition(
      extractedSteps[1].0 == 1 && (extractedSteps[1].1["canvas_roi"] as? Packet)?["y"] as? Int == 2,
      "StreamStepScanner must handle nested objects inside steps")
    precondition(
      extractedSteps[2].0 == 2 && extractedSteps[2].1["action"] as? String == "press",
      "StreamStepScanner must extract final step cleanly")
    var flatScanner = StreamStepScanner()
    precondition(
      flatScanner.feed(#"{"action":"click","text":"OK"}"#).isEmpty,
      "StreamStepScanner must emit 0 steps for flat single-step args without steps[]")
    print("PASS  Click-through cursor verify, fullscreen Chrome split-window guard, 120Hz ReflexEngine BGRA, ScreenWatch, session-chord guard & StreamStepScanner")

    // SystemControl pure helpers & clipboard API-key privacy guard
    precondition(
      SystemControl.escapeHTML(#"<script>alert("a&b'c")</script>"#)
        == "&lt;script&gt;alert(&quot;a&amp;b&#39;c&quot;)&lt;/script&gt;",
      "SystemControl.escapeHTML must escape all HTML meta-characters")
    precondition(SystemControl.escapeHTML("Plain note 123") == "Plain note 123")
    precondition(SystemControl.formatDuration(0) == "0 seconds")
    precondition(SystemControl.formatDuration(-5) == "0 seconds")
    precondition(SystemControl.formatDuration(1) == "1 second")
    precondition(SystemControl.formatDuration(45) == "45 seconds")
    precondition(SystemControl.formatDuration(60) == "1 minute")
    precondition(SystemControl.formatDuration(90) == "1 minute 30 seconds")
    precondition(SystemControl.formatDuration(300) == "5 minutes")
    precondition(SystemControl.formatDuration(3600) == "1 hour")
    precondition(SystemControl.formatDuration(3661) == "1 hour 1 minute 1 second")
    precondition(SystemControl.formatDuration(7325) == "2 hours 2 minutes 5 seconds")

    let usableRect = CGRect(x: 10, y: 32, width: 1441, height: 869)
    let curRect = CGRect(x: 100, y: 100, width: 800, height: 600)
    precondition(SystemControl.quadrantFrame(place: "full", usable: usableRect, current: curRect) == usableRect)
    let leftFrame = SystemControl.quadrantFrame(place: "left", usable: usableRect, current: curRect)
    let rightFrame = SystemControl.quadrantFrame(place: "right", usable: usableRect, current: curRect)
    precondition(
      leftFrame == CGRect(x: 10, y: 32, width: 720, height: 869)
        && rightFrame == CGRect(x: 730, y: 32, width: 721, height: 869)
        && leftFrame.maxX == rightFrame.minX
        && leftFrame.width + rightFrame.width == usableRect.width)
    let topFrame = SystemControl.quadrantFrame(place: "top", usable: usableRect, current: curRect)
    let bottomFrame = SystemControl.quadrantFrame(place: "bottom", usable: usableRect, current: curRect)
    precondition(
      topFrame == CGRect(x: 10, y: 32, width: 1441, height: 434)
        && bottomFrame == CGRect(x: 10, y: 466, width: 1441, height: 435)
        && topFrame.maxY == bottomFrame.minY
        && topFrame.height + bottomFrame.height == usableRect.height)
    let tlFrame = SystemControl.quadrantFrame(place: "top_left", usable: usableRect, current: curRect)
    let trFrame = SystemControl.quadrantFrame(place: "top_right", usable: usableRect, current: curRect)
    let blFrame = SystemControl.quadrantFrame(place: "bottom_left", usable: usableRect, current: curRect)
    let brFrame = SystemControl.quadrantFrame(place: "bottom_right", usable: usableRect, current: curRect)
    precondition(tlFrame == CGRect(x: 10, y: 32, width: 720, height: 434))
    precondition(trFrame == CGRect(x: 730, y: 32, width: 721, height: 434))
    precondition(blFrame == CGRect(x: 10, y: 466, width: 720, height: 435))
    precondition(brFrame == CGRect(x: 730, y: 466, width: 721, height: 435))
    precondition(
      SystemControl.quadrantFrame(place: "top-left", usable: usableRect, current: curRect) == tlFrame
        && SystemControl.quadrantFrame(place: "bottom right", usable: usableRect, current: curRect) == brFrame)
    let centerFrame = SystemControl.quadrantFrame(place: "center", usable: usableRect, current: curRect)
    precondition(
      centerFrame.width == 800 && centerFrame.height == 600
        && abs(centerFrame.midX - usableRect.midX) < 1
        && abs(centerFrame.midY - usableRect.midY) < 1)

    // Clipboard read/write + API key privacy refusal (saving & restoring original clipboard)
    do {
      let pb = NSPasteboard.general
      let savedClipboard = pb.string(forType: .string)
      defer {
        pb.clearContents()
        if let savedClipboard { pb.setString(savedClipboard, forType: .string) }
      }
      let writeRes = SystemControl.clipboard(["do": "write", "text": "Hello from Zip system check"])
      precondition(writeRes["ok"] as? Bool == true)
      let readRes = SystemControl.clipboard(["do": "read"])
      precondition(
        readRes["ok"] as? Bool == true
          && readRes["text"] as? String == "Hello from Zip system check"
          && readRes["truncated"] as? Bool == false)

      let fakeGoogle = "AIza" + String(repeating: "z", count: 35)
      pb.clearContents()
      pb.setString("my key is " + fakeGoogle + " ok", forType: .string)
      let refusedGoogle = SystemControl.clipboard(["do": "read"])
      precondition(
        refusedGoogle["ok"] as? Bool == false
          && refusedGoogle["text"] == nil
          && (refusedGoogle["error"] as? String ?? "").contains("API key"),
        "SystemControl.clipboard must refuse reading a Google API key")

      let fakeFireworks = "fw_" + String(repeating: "k", count: 24)
      pb.clearContents()
      pb.setString("API_KEY=\"" + fakeFireworks + "\"", forType: .string)
      let refusedFW = SystemControl.clipboard(["action": "read"])
      precondition(
        refusedFW["ok"] as? Bool == false
          && refusedFW["text"] == nil
          && (refusedFW["error"] as? String ?? "").contains("API key"),
        "SystemControl.clipboard must refuse reading a Fireworks API key")

      let longText = String(repeating: "a", count: 25_000)
      pb.clearContents()
      pb.setString(longText, forType: .string)
      let cappedRead = SystemControl.clipboard(["do": "read"])
      precondition(
        cappedRead["ok"] as? Bool == true
          && (cappedRead["text"] as? String)?.count == 24_000
          && cappedRead["truncated"] as? Bool == true,
        "SystemControl.clipboard must cap read output at 24,000 chars")
    }

    // Read-only SystemControl.handle checks (zero OS state side effects)
    let battRes = await SystemControl.handle(["do": "battery"])
    precondition(
      battRes["ok"] as? Bool == true
        && (battRes["percent"] as? Int ?? -1) >= 0
        && (battRes["percent"] as? Int ?? 101) <= 100
        && !(battRes["summary"] as? String ?? "").isEmpty,
      "SystemControl battery op must succeed natively")
    let netRes = await SystemControl.handle(["do": "network"])
    precondition(netRes["ok"] is Bool, "SystemControl network op must return structured packet")
    let badNote = await SystemControl.handle(["do": "create_note", "body": "   "])
    precondition(badNote["ok"] as? Bool == false, "create_note must reject empty body")
    let badRem = await SystemControl.handle(["do": "create_reminder", "title": ""])
    precondition(badRem["ok"] as? Bool == false, "create_reminder must reject empty title")
    let badTimer = await SystemControl.handle(["do": "timer", "seconds": 0])
    precondition(badTimer["ok"] as? Bool == false, "timer must reject non-positive seconds")
    let badOp = await SystemControl.handle(["do": "nonexistent_op"])
    precondition(badOp["ok"] as? Bool == false, "unknown system op must fail cleanly")
    print("PASS  SystemControl helpers (escapeHTML, formatDuration, quadrantFrame), clipboard API-key guard, battery & validation")

    // Voice, Gemini Streaming STT, Gemini TTS, Speaker sanitization & Talk voice setup checks
    let sttSetup = Gemini.transcribeSetup(mode: "SMART", vocabulary: ["Zip", "Antigravity"])
    let sttInner = sttSetup["setup"] as? Packet
    precondition(
      sttInner?["model"] as? String == "models/gemini-transcribe-live-1",
      "transcribeSetup must target models/gemini-transcribe-live-1")
    precondition(
      (sttInner?["generationConfig"] as? Packet)?["responseModalities"] as? [String] == ["TEXT"],
      "transcribeSetup must request TEXT response modality")
    let sttConfig = sttInner?["inputAudioTranscription"] as? Packet
    precondition(
      sttConfig?["mode"] as? String == "SMART",
      "transcribeSetup must preserve SMART mode")
    let sttVocab = sttConfig?["customVocabulary"] as? [String] ?? []
    precondition(
      sttVocab.contains("Zip") && sttVocab.contains("Antigravity"),
      "transcribeSetup must include customVocabulary entries")

    let ttsReq = try Gemini.ttsRequest(
      text: "Hello world", voice: "Puck", style: "warm", key: sandboxKey)
    let ttsURL = ttsReq.url?.absoluteString ?? ""
    precondition(
      ttsURL.contains("/v1beta/") && ttsURL.contains("gemini-3.8-flash-lite-tts"),
      "ttsRequest must hit v1beta gemini-3.8-flash-lite-tts endpoint")
    precondition(
      ttsReq.value(forHTTPHeaderField: "x-goog-api-key") == sandboxKey,
      "ttsRequest must authenticate with x-goog-api-key header")
    precondition(
      !ttsURL.contains(sandboxKey),
      "ttsRequest must never put API key in URL")
    let ttsBodyData = ttsReq.httpBody ?? Data()
    let ttsBodyStr = String(decoding: ttsBodyData, as: UTF8.self)
    precondition(
      !ttsBodyStr.contains(sandboxKey),
      "ttsRequest must never put API key in request body")
    let ttsJSON = try JSONSerialization.jsonObject(with: ttsBodyData) as? Packet
    let ttsContents = ttsJSON?["contents"] as? [Packet]
    let ttsParts = ttsContents?.first?["parts"] as? [Packet]
    let ttsPart = ttsParts?.first
    precondition(
      ttsPart?["text"] as? String == "Hello world",
      "ttsRequest must pass text verbatim without prepending style")
    precondition(
      (ttsPart?["speechMetadata"] as? Packet)?["style"] as? String == "warm",
      "ttsRequest must pass style via speechMetadata.style")
    let ttsGenCfg = ttsJSON?["generationConfig"] as? Packet
    let ttsSpeechCfg = ttsGenCfg?["speechConfig"] as? Packet
    let ttsVoiceCfg = ttsSpeechCfg?["voiceConfig"] as? Packet
    let ttsPrebuilt = ttsVoiceCfg?["prebuiltVoiceConfig"] as? Packet
    precondition(
      ttsPrebuilt?["voiceName"] as? String == "Puck",
      "ttsRequest must set generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName")
    do {
      _ = try Gemini.ttsRequest(text: "   ", voice: "Kore", key: sandboxKey)
      fatalError("ttsRequest should reject empty text")
    } catch {}
    do {
      _ = try Gemini.ttsRequest(
        text: "Hello", voice: "Kore", key: "fw_" + String(repeating: "x", count: 24))
      fatalError("ttsRequest should reject Fireworks keys")
    } catch {}

    let sanitized = Speaker.sanitizeForSpeech(
      "**Hello** `world`! See [Google Docs](https://docs.google.com/document/d/12345/edit) and https://example.org/very/long/path.\n```swift\nlet secret = 42\n```\nAll done.")
    precondition(
      !sanitized.contains("**") && !sanitized.contains("`")
        && !sanitized.contains("](") && !sanitized.contains("/document/d/")
        && !sanitized.contains("let secret = 42")
        && sanitized.contains("Hello") && sanitized.contains("world")
        && sanitized.contains("Google Docs") && sanitized.contains("example.org")
        && sanitized.contains("All done."),
      "Speaker.sanitizeForSpeech must strip markdown/code/links, simplify URLs, and keep readable text")
    precondition(
      Speaker.sanitizeForSpeech("Meeting at 3:30 PM tomorrow.") == "Meeting at 3:30 PM tomorrow.",
      "Speaker.sanitizeForSpeech must preserve plain text")

    let talkSetup = Talk.setup(nil, voice: "Aoede")
    let talkInner = talkSetup["setup"] as? Packet
    let talkGen = talkInner?["generationConfig"] as? Packet
    let talkVoiceName =
      (((talkGen?["speechConfig"] as? Packet)?["voiceConfig"] as? Packet)?[
        "prebuiltVoiceConfig"] as? Packet)?["voiceName"] as? String
    precondition(
      talkVoiceName == "Aoede",
      "Talk.setup must include speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName")
    let talkTools = (talkInner?["tools"] as? [Packet])?.first?["functionDeclarations"] as? [Packet]
    precondition(
      talkTools?.contains(where: { $0["name"] as? String == "do_on_mac" }) == true,
      "Talk.setup must expose do_on_mac tool")

    precondition(s.geminiVoice == "Kore" && s.dictationEngine == .auto && s.dictationSmartMode)
    s.geminiVoice = "Puck"
    precondition(s.geminiVoice == "Puck")
    s.geminiVoice = "InvalidVoiceName"
    precondition(s.geminiVoice == "Kore")
    print("PASS  Gemini transcribeSetup, TTS request & key hygiene, Speaker markdown sanitizer, Talk voice setup & voice prefs")

    // PrivacyShield: fast ASCII prefilter, secret & Luhn card redaction, sensitive apps/hosts, and maskRects
    precondition(!PrivacyShield.mightContainSecret("Save Changes"))
    precondition(!PrivacyShield.mightContainSecret("Year 2026"))
    precondition(!PrivacyShield.mightContainSecret("1920x1080"))
    precondition(!PrivacyShield.mightContainSecret("total $1,234.56"))
    let synthSK = "sk-1234567890abcdef1234"
    let synthAnt = "sk-ant-api03-1234567890abcdef"
    let synthProj = "sk-proj-1234567890abcdef"
    let synthGHP = "ghp_1234567890abcdefghij"
    let synthGHPat = "github_pat_11ABCDEF1234567890abcdef"
    let synthAIza = "AIza" + String(repeating: "A", count: 35)
    let synthFW = "fw_" + String(repeating: "B", count: 24)
    let synthAQ = "AQ." + String(repeating: "C", count: 30)
    let synthSlack = "xoxb-123456789012-123456789012-abcdef"
    let synthAWS = "AKIAIOSFODNN7EXAMPLE"
    let synthJWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
    let synthPEM = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----"
    for secret in [synthSK, synthAnt, synthProj, synthGHP, synthGHPat, synthAIza, synthFW, synthAQ, synthSlack, synthAWS, synthJWT] {
      precondition(
        PrivacyShield.redact("val=" + secret + " end") == "val=[REDACTED] end",
        "PrivacyShield.redact must mask synthetic secret: \(secret.prefix(8))")
    }
    precondition(
      PrivacyShield.redact("hdr: Bearer abcdefghijklmnopqrstuvwxyz1234 ok") == "hdr: [REDACTED] ok",
      "PrivacyShield.redact must mask Bearer tokens")
    precondition(
      PrivacyShield.redact("pem:\n" + synthPEM + "\ndone") == "pem:\n[REDACTED]\ndone",
      "PrivacyShield.redact must mask PEM private keys")
    precondition(
      PrivacyShield.redact("SSN 123-45-6789 confirmed") == "SSN [REDACTED] confirmed",
      "PrivacyShield.redact must mask SSNs")
    precondition(
      PrivacyShield.redact("Card 4111-1111-1111-1111 charged") == "Card [REDACTED] charged",
      "PrivacyShield.redact must mask Luhn-valid Visa test card")
    precondition(
      PrivacyShield.redact("Amex 3782-822463-10005 ok") == "Amex [REDACTED] ok",
      "PrivacyShield.redact must mask Luhn-valid 15-digit Amex card")
    precondition(
      PrivacyShield.redact("Card19 6221-2600-0000-0000-001 ok") == "Card19 [REDACTED] ok",
      "PrivacyShield.redact must mask Luhn-valid 19-digit card")
    // False-positive guards: normal prose, years, resolutions, prices, decimals, plain IDs, Luhn-invalid
    let cleanProse = "Year 2026, screen 1920x1080, total $1,234.56, task-management-overview, open fw_notes"
    precondition(PrivacyShield.redact(cleanProse) == cleanProse)
    let invalidCard = "Card 4111-1111-1111-1112 invalid"
    precondition(
      PrivacyShield.redact(invalidCard) == invalidCard,
      "PrivacyShield.redact must preserve Luhn-invalid card numbers")
    let decimalAndIDs = "pi 3.4111111111111111 order_4111111111111111 year 2026123456789012 ts 1766721171000"
    precondition(
      PrivacyShield.redact(decimalAndIDs) == decimalAndIDs,
      "PrivacyShield.redact must preserve decimals, word-bound IDs, year prefixes, and unix timestamps")
    let calendarRow = "Calendar: 23 24 25 26 27 28 29"
    let twoDigitTable = "41 11 11 11 11 11 11 11"
    let repeatedCard = "8888-8888-8888-8888"
    precondition(
      PrivacyShield.redact(calendarRow) == calendarRow
        && PrivacyShield.redact(twoDigitTable) == twoDigitTable
        && PrivacyShield.redact(repeatedCard) == repeatedCard,
      "PrivacyShield.redact must preserve calendar week rows, 2-digit tables, and repeated-digit strings")

    // PrivacyShield.isSensitiveApp & sensitiveBundleIDs
    precondition(PrivacyShield.sensitiveBundleIDs.contains("com.1password.1password"))
    precondition(PrivacyShield.sensitiveBundleIDs.contains("com.apple.Passwords"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.1password.1password", name: "1Password"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.bitwarden.desktop", name: "Bitwarden"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "org.keepassxc.keepassxc", name: "KeePassXC"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.dashlane.Dashlane", name: "Dashlane"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.lastpass.LastPass", name: "LastPass"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.apple.Passwords", name: "Passwords"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "com.apple.keychainaccess", name: "Keychain Access"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "me.proton.pass.electron", name: "Proton Pass"))
    precondition(PrivacyShield.isSensitiveApp(bundleID: "in.sinew.Enpass-Desktop", name: "Enpass"))
    precondition(!PrivacyShield.isSensitiveApp(bundleID: "com.apple.Safari", name: "Safari"))
    precondition(!PrivacyShield.isSensitiveApp(bundleID: "com.google.Chrome", name: "Google Chrome"))
    precondition(!PrivacyShield.isSensitiveApp(bundleID: "com.apple.Notes", name: "Notes"))
    precondition(!PrivacyShield.isSensitiveApp(bundleID: "com.apple.Terminal", name: "Terminal"))

    // PrivacyShield.isSensitiveHost
    precondition(PrivacyShield.isSensitiveHost("https://online.chase.com/web/auth"))
    precondition(PrivacyShield.isSensitiveHost("https://vault.bitwarden.com/#/vault"))
    precondition(PrivacyShield.isSensitiveHost("https://my.1password.com/vaults"))
    precondition(PrivacyShield.isSensitiveHost("https://checkout.stripe.com/c/pay/cs_test_123"))
    precondition(PrivacyShield.isSensitiveHost("https://www.wellsfargo.com/"))
    precondition(PrivacyShield.isSensitiveHost("https://passwords.google.com/"))
    precondition(!PrivacyShield.isSensitiveHost("https://github.com/org/repo"))
    precondition(!PrivacyShield.isSensitiveHost("https://www.amazon.com/dp/B09XYZ123"))
    precondition(!PrivacyShield.isSensitiveHost("https://docs.google.com/document/d/123"))
    precondition(!PrivacyShield.isSensitiveHost("https://stripe.com/docs/api"))
    precondition(!PrivacyShield.isSensitiveHost("https://notchase.com/login"))

    // PrivacyShield.maskRects fast no-op & opaque pixel masking
    do {
      let w = 100, h = 100
      let ctx = CGContext(
        data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
      ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
      ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
      let whiteImg = ctx.makeImage()!
      let untouched = PrivacyShield.maskRects(
        [], on: whiteImg, displayBounds: CGRect(x: 0, y: 0, width: 100, height: 100), roi: nil)
      precondition(untouched === whiteImg, "maskRects must no-op when rects is empty")
      let masked = PrivacyShield.maskRects(
        [CGRect(x: 10, y: 10, width: 30, height: 20)], on: whiteImg,
        displayBounds: CGRect(x: 0, y: 0, width: 100, height: 100), roi: nil)
      let probe = CGContext(
        data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
      probe.draw(masked, in: CGRect(x: 0, y: 0, width: w, height: h))
      let px = probe.data!.assumingMemoryBound(to: UInt8.self)
      // Inside masked rect (top-left y=20, x=25) -> dark; outside (top-left y=80, x=80) -> white
      let insideR = px[(20 * w + 25) * 4]
      let outsideR = px[(80 * w + 80) * 4]
      precondition(insideR < 30 && outsideR > 240, "maskRects must draw opaque dark mask over AXSecureTextField rect")
    }

    // SystemControl.clipboard redacts non-KeyOwner secrets while preserving KeyOwner API-key refusal
    do {
      let pb = NSPasteboard.general
      let savedClipboard = pb.string(forType: .string)
      defer {
        pb.clearContents()
        if let savedClipboard { pb.setString(savedClipboard, forType: .string) }
      }
      pb.clearContents()
      pb.setString("Card 4111-1111-1111-1111 and SSN 123-45-6789", forType: .string)
      let scrubbedCard = SystemControl.clipboard(["do": "read"])
      precondition(
        scrubbedCard["ok"] as? Bool == true
          && scrubbedCard["text"] as? String == "Card [REDACTED] and SSN [REDACTED]",
        "SystemControl.clipboard must redact card numbers and SSNs")
    }

    // ScreenWatch.isCaretSliver: blinking cursor sliver vs genuine multi-tile UI changes
    precondition(
      ScreenWatch.isCaretSliver(
        Set([42]), gridCols: 16, recent: [Set([42]), Set(), Set([42]), Set()]),
      "isCaretSliver must detect 1-tile blinking cursor oscillation")
    precondition(
      ScreenWatch.isCaretSliver(
        Set([42, 58]), gridCols: 16, recent: [Set([42, 58]), Set(), Set([42, 58]), Set()]),
      "isCaretSliver must detect 2-tile vertically adjacent blinking cursor oscillation")
    precondition(
      !ScreenWatch.isCaretSliver(Set([42]), gridCols: 16, recent: [Set(), Set()]),
      "isCaretSliver must NOT filter a fresh 1-tile change with no prior blink")
    precondition(
      !ScreenWatch.isCaretSliver(
        Set([42, 43, 44]), gridCols: 16, recent: [Set([42]), Set(), Set([42]), Set()]),
      "isCaretSliver must NOT filter genuine multi-tile UI changes")
    precondition(
      !ScreenWatch.isCaretSliver(
        Set([0, 143]), gridCols: 16, recent: [Set([0, 143]), Set(), Set([0, 143]), Set()]),
      "isCaretSliver must NOT filter non-adjacent 2-tile changes")
    precondition(
      !ScreenWatch.isCaretSliver(
        Set([15, 16]), gridCols: 16, recent: [Set([15, 16]), Set(), Set([15, 16]), Set()]),
      "isCaretSliver must NOT treat row-wrap edge tiles as adjacent")

    // NativePointer.labelsConflict: pre-click AX label sanity guard
    precondition(!NativePointer.labelsConflict(expected: "Save", actual: "Save Changes"))
    precondition(NativePointer.labelsConflict(expected: "Save", actual: "Delete"))
    precondition(NativePointer.labelsConflict(expected: "Save", actual: "Cancel"))
    precondition(!NativePointer.labelsConflict(expected: "Submit", actual: ""))
    precondition(!NativePointer.labelsConflict(expected: "", actual: "Delete"))
    precondition(!NativePointer.labelsConflict(expected: "button", actual: "Delete"))
    precondition(!NativePointer.labelsConflict(expected: "Save", actual: "icon"))
    precondition(!NativePointer.labelsConflict(expected: "Log In", actual: "Login"))
    print("PASS  PrivacyShield (redact/Luhn/apps/hosts/maskRects), ScreenWatch.isCaretSliver & NativePointer.labelsConflict")

    try await checkMenu(s)
    if CommandLine.arguments.contains("--render") {
      try await render(s, "home", dark: false)
      try await render(s, "home-dark", dark: true)
      s.sample()
      s.liveEdit()
      try await Task.sleep(for: .milliseconds(820))
      try await render(s, "point", dark: false)
      s.turns = [
        Turn(
          mode: .ask, question: "open discord",
          answer:
            "Discord is now the active tab in Chrome, showing the **W² Education** server in `#material-development`.",
          timing: 3404),
        Turn(
          mode: .ask, question: "check pineapple island",
          answer:
            "I've opened **Pineapple Island** in Discord (`#chat_room`). There are 2 unread messages since 21:24.",
          timing: 12763),
      ]
      s.photo = nil
      s.isConnected = true
      s.input = ""
      try await render(s, "reply-light", dark: false)
      try await render(s, "reply-dark", dark: true)
      s.applyFailure(SightError.screenRecording)
      try await render(s, "permission-light", dark: false)
      s.dismissNotices()
    }
  }
  @MainActor static func render(_ s: Session, _ file: String, dark: Bool = true) async throws {
    let size = NSSize(width: 756, height: 536)
    let bg = dark ? Color(red: 0.11, green: 0.12, blue: 0.15) : Color(red: 0.93, green: 0.95, blue: 0.98)
    let root = WorkspaceView(s)
      .frame(width: size.width, height: size.height)
      .background(bg, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
      .environment(\.colorScheme, dark ? .dark : .light)
    let v = NSHostingView(rootView: root)
    let w = NSWindow(
      contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered,
      defer: false)
    w.isOpaque = false
    w.backgroundColor = .clear
    w.contentView = v
    w.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    w.setFrameOrigin(NSPoint(x: -5000, y: -5000))
    w.orderBack(nil)
    try await Task.sleep(for: .milliseconds(480))
    v.layoutSubtreeIfNeeded()
    let b = v.bitmapImageRepForCachingDisplay(in: v.bounds)!
    v.cacheDisplay(in: v.bounds, to: b)
    let dir = Bundle.main.bundleURL.deletingLastPathComponent()
    try b.representation(using: .png, properties: [:])!.write(
      to: dir.appendingPathComponent(file + ".png"))
    w.orderOut(nil)
  }
}
