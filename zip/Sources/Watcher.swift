import AppKit
import JavaScriptCore
import ScreenCaptureKit

/// Clicks and keys for one window. The pointer stays where it is and no other window gets them.
struct WindowInput: @unchecked Sendable {
  let id: CGWindowID
  let pid: pid_t
  let frame: CGRect
  private let source = CGEventSource(stateID: .hidSystemState)
  private typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
  private static let setLocation = dlsym(
    UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation"
  ).map { unsafeBitCast($0, to: SetLocation.self) }

  init(id: CGWindowID, pid: pid_t, frame: CGRect) {
    self.id = id
    self.pid = pid
    self.frame = frame
    self.source?.localEventsSuppressionInterval = 0.0
  }
  /// x and y run from 0 to 1000 across the window.
  private func postMouse(_ type: CGEventType, _ x: Double, _ y: Double, number: Int64) {
    guard (0...1000).contains(x), (0...1000).contains(y) else { return }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
    let local = CGPoint(x: frame.width * x / 1000, y: frame.height * y / 1000)
    let point = CGPoint(x: frame.minX + local.x, y: frame.minY + local.y)
    guard
      let e = CGEvent(
        mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
    else { return }
    e.setIntegerValueField(.mouseEventNumber, value: number)
    if type != .mouseMoved { e.setIntegerValueField(.mouseEventClickState, value: 1) }
    if type == .leftMouseDown || type == .leftMouseDragged {
      e.setDoubleValueField(.mouseEventPressure, value: 1)
    }
    ZipSyntheticInput.tag(e)
    e.post(tap: .cghidEventTap)
  }
  func click(_ x: Double, _ y: Double, checkKeyboard: Bool = true) {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
      !checkKeyboard || hasKeyboard
    else { return }
    let number = Int64.random(in: 1000...30000)
    postMouse(.mouseMoved, x, y, number: number)
    usleep(400)
    postMouse(.leftMouseDown, x, y, number: number)
    usleep(800)
    postMouse(.leftMouseUp, x, y, number: number)
  }
  func move(_ x: Double, _ y: Double, dragged: Bool, number: Int64) {
    postMouse(dragged ? .leftMouseDragged : .mouseMoved, x, y, number: number)
  }
  func down(_ x: Double, _ y: Double, number: Int64) {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, hasKeyboard else { return }
    postMouse(.mouseMoved, x, y, number: number)
    usleep(1000)
    postMouse(.leftMouseDown, x, y, number: number)
  }
  func up(_ x: Double, _ y: Double, number: Int64) {
    guard (0...1000).contains(x), (0...1000).contains(y) else { return }
    let point = CGPoint(x: frame.minX + frame.width * x / 1000, y: frame.minY + frame.height * y / 1000)
    guard
      let e = CGEvent(
        mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
    else { return }
    e.setIntegerValueField(.mouseEventNumber, value: number)
    e.setIntegerValueField(.mouseEventClickState, value: 1)
    ZipSyntheticInput.tag(e)
    e.post(tap: .cghidEventTap)
  }
  enum KeyboardFocus { case ours, other, unknown }
  /// Keys go to whichever window of the app has the keyboard, so this one has to be it.
  /// Distinguishes a confirmed different window (.other) from transient AX IPC timeouts (.unknown).
  var keyboardFocus: KeyboardFocus {
    // The app doesn't have to be in front: its keys go to its own focused window either way.
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    var window: CFTypeRef?
    let wErr = AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &window)
    guard wErr == .success, let window, CFGetTypeID(window) == AXUIElementGetTypeID() else {
      return .unknown
    }
    var place: CFTypeRef?
    var point = CGPoint.zero
    let pErr = AXUIElementCopyAttributeValue(
      window as! AXUIElement, kAXPositionAttribute as CFString, &place)
    guard pErr == .success, let place, CFGetTypeID(place) == AXValueGetTypeID(),
      AXValueGetValue(place as! AXValue, .cgPoint, &point)
    else { return .unknown }
    return (abs(point.x - frame.minX) < 3 && abs(point.y - frame.minY) < 3) ? .ours : .other
  }
  var hasKeyboard: Bool {
    switch keyboardFocus {
    case .ours: return true
    case .other: return false
    case .unknown:
      // Transient AX timeout while our app is still frontmost should not drop a live keypress.
      return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
    }
  }
  func key(_ code: CGKeyCode, down: Bool) {
    guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
    ZipSyntheticInput.tag(e)
    e.postToPid(pid)
  }
}

/// Watches one window live and runs a small rule on every frame. The model writes the rule for
/// whatever is on screen, so nothing here knows about a particular site or game.
final class Watcher: NSObject, SCStreamOutput, @unchecked Sendable {
  private let input: WindowInput
  /// What 0 to 1000 means in a rule: the picture the model saw, or the window itself.
  private let area: CGRect
  private let queue = DispatchQueue(label: "dev.zip.watcher", qos: .userInteractive)
  private let js = JSContext()!
  private var tick: JSValue?
  private var stream: SCStream?
  private var timer: DispatchSourceTimer?
  private var pixels: [UInt8] = []
  private var before: [UInt8] = []
  private var width = 0
  private var height = 0
  private var began = 0.0
  private var ticked = 0.0
  private var frames = 0
  private var slowest = 0.0
  private var clicks = 0
  private var keys = 0
  private var notes: [Packet] = []
  private var held: Set<CGKeyCode> = []
  private var holdToken: [CGKeyCode: UInt64] = [:]
  private var nextHoldToken: UInt64 = 1
  private var mouseHeld = false
  private var cachedKeyboardOK = true
  private var lastMouseGlobal: CGPoint?
  private var prevMouseGlobal: CGPoint?
  private var lastMousePostedAt = 0.0
  private var mousePos: (Double, Double) = (500, 500)
  private var mouseNumber: Int64 = 1000
  private var presses: [String: Int] = [:]
  private var skipped = 0
  /// Where the rule just clicked, in global points, for the cursor people see.
  var onClick: (@Sendable (CGPoint) -> Void)?
  /// Optional offline event recorder for deterministic synthetic/replay testing (disables physical CGEvent posts).
  var onEvent: ((Double, String, Double, Double, String) -> Void)?
  static var syntheticNow: Double? = nil
  private var offlineKeyReleases: [(code: CGKeyCode, name: String, at: Double)] = []
  @MainActor private static var last: (id: CGWindowID, at: Double)?
  private var shots: [(at: Double, pixels: [UInt8])] = []
  private struct Thing {
    var id: Int
    var x: Double, y: Double, left: Double, right: Double, top: Double, bottom: Double
    var bornX: Double, bornY: Double
    var maxW: Double, maxH: Double
    var n: Int
    var vx = 0.0, vy = 0.0, ax = 0.0, ay = 0.0, vw = 0.0, vh = 0.0
    var born: Double, seen: Double
  }
  private var things: [String: [Thing]] = [:]
  private var nextThing = 1
  private struct SinkTrack {
    var id: Int
    var x: Double, y: Double, coreR: Double
    var meanR = 0.0, vr = 0.0, minR = 0.0, maxR = 0.0
    var nR = 0
    var wN = 0.0, sumT = 0.0, sumR = 0.0, sumTT = 0.0, sumTR = 0.0
    var t0 = 0.0
    var converging = false
    var hasMeasuredCore = false
    var coasting = false
    var hitAt = 0.0, rSeen = 0.0
    var born: Double, seen: Double
  }
  private var sinkTracks: [SinkTrack] = []
  private var nextSink = 1
  private var curFlowLum: [Int] = []
  private var prevFlowLum: [Int] = []
  private var curFlowFg: [Int] = []
  private var prevFlowFg: [Int] = []
  private var tmpFlowLum: [Int] = []
  private var tmpFlowFg: [Int] = []
  private var curQRGB: [UInt8] = []
  private var prevQRGB: [UInt8] = []
  private var tmpQRGB: [UInt8] = []
  private var navRef: [UInt8] = []
  private var navMid: [UInt8] = []
  private var navIdle: [UInt8] = []
  private var navCandVotes: [Float] = []
  private var navLastStepSeq = -1
  private var navLastStepRes: [String: Double] = ["dx": 0, "dy": 0, "err": 999, "dt": 0.016, "seq": 0]
  private var navAccumDx = 0.0
  private var navAccumDy = 0.0
  private var navPlayRx: Range<Int> = 0..<0
  private var navPlayRy: Range<Int> = 0..<0
  private var ruleNeedsFollow = true
  private struct StripSample { var seq: Int; var at: Double; var rgb: [UInt8]; var m: [UInt8] }
  private var stripHist: [Int: [StripSample]] = [:]
  private var lastNavHazards: [Int: [(Double, Double)]] = [:]
  private var flowVotes: [Float] = []
  private var flowR: [Float] = []
  private var flowR2: [Float] = []
  private var flowMask: [UInt8] = []
  private var lastFlowFrame = -1
  private var flowSeq = 0
  private var lastConvSeq = -1
  private var curFlowAt = 0.0
  private var prevFlowAt = 0.0
  private var lastDragNotify = 0.0
  private var used: Set<String> = []
  // What each spot looks like when nothing passes over it, at half size.
  private var still: [UInt8] = []
  private var maybe: [UInt8] = []
  private var steady: [UInt8] = []
  private var lastStill = 0.0
  private struct Path {
    var from: CGPoint, to: CGPoint, w: Double, h: Double, vx: Double, vy: Double, color: [Int], seen: Int
    var jump = 0.0, top = CGPoint.zero
  }
  private var paths: [Int: Path] = [:]
  private var lookConv: [Int: Packet] = [:]
  var looking = false
  var tracked: Int { queue.sync { paths.values.filter(Self.travelled).count + lookConv.count } }
  private static func travelled(_ p: Path) -> Bool {
    p.seen > 8 && p.jump < 30 && hypot(p.to.x - p.from.x, p.to.y - p.from.y) > 40
  }
  private func learnStill() {
    let cols = width / 2, rows = height / 2
    let now = Self.now()
    if still.count != cols * rows * 3 {
      still = [UInt8](repeating: 0, count: cols * rows * 3)
      for r in 0..<rows { for c in 0..<cols { for k in 0..<3 {
        still[(r * cols + c) * 3 + k] = pixels[(r * 2 * width + c * 2) * 4 + k]
      } } }
      maybe = still
      steady = [UInt8](repeating: 0, count: cols * rows)
      lastStill = now
      return
    }
    // Sample background at ~20 Hz: saves per-frame CPU and keeps elongated moving objects
    // (like 1–3 s hold bars) from being absorbed into the static background.
    guard now - lastStill >= 0.05 else { return }
    lastStill = now
    // Fast initial settle (0.4 s) clears any moving object present on frame 0; steady state requires 4.0 s.
    let need: UInt8 = (now - began) < 1.2 ? 8 : 80
    pixels.withUnsafeBufferPointer { p in
      still.withUnsafeMutableBufferPointer { s in
        maybe.withUnsafeMutableBufferPointer { m in
          steady.withUnsafeMutableBufferPointer { n in
            for r in 0..<rows {
              for c in 0..<cols {
                let i = r * cols + c, o = (r * 2 * width + c * 2) * 4
                let same =
                  abs(Int(p[o]) - Int(m[i * 3])) < 14 && abs(Int(p[o + 1]) - Int(m[i * 3 + 1])) < 14
                  && abs(Int(p[o + 2]) - Int(m[i * 3 + 2])) < 14
                if same {
                  if n[i] < need { n[i] += 1 } else { for k in 0..<3 { s[i * 3 + k] = m[i * 3 + k] } }
                } else {
                  n[i] = 0
                  for k in 0..<3 { m[i * 3 + k] = p[o + k] }
                }
              }
            }
          }
        }
      }
    }
  }
  private func follow() {
    let all = outOfWindow(0, 0), end = outOfWindow(1000, 1000)
    for o in objects(all.0, all.1, end.0 - all.0, end.1 - all.1, ["moving": true, "min": 12], tag: "follow:") {
      let id = Int(o["id"]!), at = CGPoint(x: o["cx"]!, y: o["cy"]!)
      let inside = inWindow(at.x, at.y)
      var color = [0, 0, 0]
      if let i = offset(inside.0, inside.1) { color = [Int(pixels[i + 2]), Int(pixels[i + 1]), Int(pixels[i])] }
      if var p = paths[id] {
        p.jump = max(p.jump, hypot(at.x - p.to.x, at.y - p.to.y))
        p.to = at
        if p.seen > 8, hypot(o["vx"]!, o["vy"]!) > hypot(p.top.x, p.top.y) {
          p.top = CGPoint(x: o["vx"]!, y: o["vy"]!)
        }
        p.seen += 1
        if p.seen == 5 { p.color = color }
        p.w = max(p.w, o["w"]!)
        p.h = max(p.h, o["h"]!)
        p.vx = o["vx"]!
        p.vy = o["vy"]!
        paths[id] = p
      } else if paths.count < 4000 {
        paths[id] = Path(from: at, to: at, w: o["w"]!, h: o["h"]!, vx: 0, vy: 0, color: color, seen: 1)
      }
    }
    if looking {
      let top = outOfWindow(20, 100), bot = outOfWindow(980, 980)
      for c in detectConvergence(top.0, top.1, bot.0 - top.0, bot.1 - top.1) where c["converging"] == 1 {
        let cid = Int(c["id"] ?? 0)
        if cid > 0 && lookConv.count < 16 {
          lookConv[cid] = [
            "x": Int((c["cx"] ?? 0).rounded()),
            "y": Int((c["cy"] ?? 0).rounded()),
            "rx": Int((c["rx"] ?? 0).rounded()),
            "ry": Int((c["ry"] ?? 0).rounded()),
          ]
        }
      }
    }
  }
  /// Things that move the same way along the same line count as one kind, most common first.
  private var report: [Packet] {
    var kinds: [String: [Path]] = [:]
    for p in paths.values where Self.travelled(p) && p.jump < 30 {
      let down = abs(p.to.y - p.from.y) >= abs(p.to.x - p.from.x)
      let line = Int(((down ? p.to.x : p.to.y) / 12).rounded())
      let sign = (down ? p.to.y - p.from.y : p.to.x - p.from.x) > 0
      kinds["\(down)\(line)\(sign)", default: []].append(p)
    }
    return kinds.values.sorted { $0.count > $1.count }.prefix(12).map { all in
      let p = all.max { $0.seen < $1.seen }!
      return [
        "count": all.count, "from": [Int(p.from.x), Int(p.from.y)], "to": [Int(p.to.x), Int(p.to.y)],
        "w": Int(p.w), "h": Int(p.h), "vx": Int(p.top.x), "vy": Int(p.top.y), "color": p.color,
      ]
    }
  }
  /// Largest distinct visual regions below the top toolbar (gives exact bounds for static boards/panels).
  private var regions: [Packet] {
    guard width > 0, height > 0 else { return [] }
    let start = outOfWindow(0, 100), end = outOfWindow(1000, 1000)
    let found = objects(start.0, start.1, end.0 - start.0, end.1 - start.1, ["min": 180], tag: "regions:")
    return found
      .filter { ($0["w"] ?? 0) >= 60 && ($0["h"] ?? 0) >= 60 }
      .sorted { (($0["w"] ?? 0) * ($0["h"] ?? 0)) > (($1["w"] ?? 0) * ($1["h"] ?? 0)) }
      .prefix(6)
      .map { o in
        let cx = o["cx"] ?? 0, cy = o["cy"] ?? 0
        let inside = inWindow(cx, cy)
        var color = [0, 0, 0]
        if let i = offset(inside.0, inside.1) {
          color = [Int(pixels[i + 2]), Int(pixels[i + 1]), Int(pixels[i])]
        }
        return [
          "x": Int((o["x"] ?? 0).rounded()),
          "y": Int((o["y"] ?? 0).rounded()),
          "w": Int((o["w"] ?? 0).rounded()),
          "h": Int((o["h"] ?? 0).rounded()),
          "color": color,
        ]
      }
  }
  private let lock = NSLock()
  private var ending: String?
  private var moved = 0.0
  private var acted = 0.0
  private var actions = 0
  /// Seconds since the picture last changed, and since the rule last clicked or pressed.
  var idle: (still: Double, quiet: Double, acted: Bool) {
    lock.withLock { (Self.now() - moved, Self.now() - acted, actions > 0) }
  }
  private func act() {
    lock.withLock {
      acted = Self.now()
      actions += 1
    }
  }
  private static func currentPointerGlobal() -> CGPoint? {
    CGEvent(source: nil)?.location
  }
  private func globalPoint(forWindow at: (Double, Double)) -> CGPoint {
    CGPoint(
      x: input.frame.minX + input.frame.width * at.0 / 1000,
      y: input.frame.minY + input.frame.height * at.1 / 1000)
  }
  private func recordMouse(_ at: (Double, Double)) {
    let g = globalPoint(forWindow: at)
    let now = Self.now()
    lock.withLock {
      prevMouseGlobal = lastMouseGlobal
      lastMouseGlobal = g
      lastMousePostedAt = now
    }
  }
  func pointerTakenOver() -> Bool {
    guard onEvent == nil else { return false }
    let snap: (CGPoint, CGPoint?, Double)? = lock.withLock {
      guard let last = lastMouseGlobal else { return nil }
      return (last, prevMouseGlobal, lastMousePostedAt)
    }
    guard let (last, prev, postedAt) = snap else { return false }
    let dt = Self.now() - postedAt
    guard dt >= 0.06, let cur = Self.currentPointerGlobal() else { return false }
    if hypot(cur.x - last.x, cur.y - last.y) <= 65.0 { return false }
    if dt < 0.25, let prev, hypot(cur.x - prev.x, cur.y - prev.y) <= 65.0 { return false }
    return true
  }
  private func checkTakeoverOnQueue() -> Bool {
    guard pointerTakenOver() else { return false }
    finish("The person moved the pointer.")
    return true
  }
  var hasKeyboard: Bool { input.hasKeyboard }
  var keyboardFocus: WindowInput.KeyboardFocus { input.keyboardFocus }
  func setCachedKeyboard(_ ok: Bool) { queue.async { [self] in cachedKeyboardOK = ok } }
  var ended: String? { lock.withLock { ending } }

  init(_ input: WindowInput, area: CGRect? = nil) {
    self.input = input
    self.area = area ?? input.frame
    super.init()
  }
  private static func now() -> Double { syntheticNow ?? ProcessInfo.processInfo.systemUptime }
  func finish(_ why: String) { lock.withLock { if ending == nil { ending = why } } }

  private func inWindow(_ x: Double, _ y: Double) -> (Double, Double) {
    let f = input.frame
    return (
      (area.minX + area.width * x / 1000 - f.minX) / f.width * 1000,
      (area.minY + area.height * y / 1000 - f.minY) / f.height * 1000
    )
  }
  private func outOfWindow(_ x: Double, _ y: Double) -> (Double, Double) {
    let f = input.frame
    return (
      (f.minX + f.width * x / 1000 - area.minX) / area.width * 1000,
      (f.minY + f.height * y / 1000 - area.minY) / area.height * 1000
    )
  }
  private func offset(_ x: Double, _ y: Double) -> Int? {
    guard width > 0, (0...1000).contains(x), (0...1000).contains(y) else { return nil }
    return (min(height - 1, Int(y / 1000 * Double(height))) * width
      + min(width - 1, Int(x / 1000 * Double(width)))) * 4
  }
  private func region(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> (Range<Int>, Range<Int>)? {
    guard width > 0, [x, y, w, h].allSatisfy(\.isFinite) else { return nil }
    let (x, y) = inWindow(x, y)
    let w = w * area.width / input.frame.width, h = h * area.height / input.frame.height
    func side(_ from: Double, _ length: Double, _ size: Int) -> Range<Int> {
      let a = Int(max(0, min(1000, from)) / 1000 * Double(size))
      return a..<max(a, Int(max(0, min(1000, from + length)) / 1000 * Double(size)))
    }
    return (side(x, w, width), side(y, h, height))
  }
  /// Updates quarter-res 2×2 box-averaged luminance & foreground-diff buffers only when the
  /// display painted a new frame (~60 Hz), avoiding zero-delta duplicates from 110 Hz capture.
  private func updateFlowBuffers() {
    guard width >= 64, height >= 64 else { return }
    if lastFlowFrame == frames { return }
    lastFlowFrame = frames
    let sw = width / 4, sh = height / 4
    let count = sw * sh
    if tmpFlowLum.count != count {
      tmpFlowLum = [Int](repeating: 0, count: count)
      tmpFlowFg = [Int](repeating: 0, count: count)
      curFlowLum = [Int](repeating: 0, count: count)
      prevFlowLum = [Int](repeating: 0, count: count)
      curFlowFg = [Int](repeating: 0, count: count)
      prevFlowFg = [Int](repeating: 0, count: count)
      curQRGB = [UInt8](repeating: 0, count: count * 3)
      prevQRGB = [UInt8](repeating: 0, count: count * 3)
      tmpQRGB = [UInt8](repeating: 0, count: count * 3)
      curFlowAt = 0
      prevFlowAt = 0
    }
    let hasStill = still.count == (width / 2) * (height / 2) * 3 && frames >= 6
    let halfW = width / 2
    let w = width
    var changed = 0
    pixels.withUnsafeBufferPointer { p in
      tmpFlowLum.withUnsafeMutableBufferPointer { tl in
        tmpFlowFg.withUnsafeMutableBufferPointer { tf in
          tmpQRGB.withUnsafeMutableBufferPointer { trgb in
            curFlowLum.withUnsafeBufferPointer { cl in
              still.withUnsafeBufferPointer { st in
                for qy in 0..<sh {
                  let fy0 = qy * 4, fy1 = fy0 + 2, hy = qy * 2
                  let r0 = fy0 * w, r1 = fy1 * w
                  let rowOff = qy * sw
                  let sRow = hy * halfW
                  for qx in 0..<sw {
                    let fx0 = qx * 4, fx1 = fx0 + 2
                    let o00 = (r0 + fx0) * 4, o01 = (r0 + fx1) * 4
                    let o10 = (r1 + fx0) * 4, o11 = (r1 + fx1) * 4
                    let b = (Int(p[o00]) + Int(p[o01]) + Int(p[o10]) + Int(p[o11])) >> 2
                    let g = (Int(p[o00 + 1]) + Int(p[o01 + 1]) + Int(p[o10 + 1]) + Int(p[o11 + 1])) >> 2
                    let r = (Int(p[o00 + 2]) + Int(p[o01 + 2]) + Int(p[o10 + 2]) + Int(p[o11 + 2])) >> 2
                    let lum = (b + g + r) / 3
                    let idx = rowOff + qx
                    tl[idx] = lum
                    let c3 = idx * 3
                    trgb[c3] = UInt8(r)
                    trgb[c3 + 1] = UInt8(g)
                    trgb[c3 + 2] = UInt8(b)
                    if abs(lum - cl[idx]) >= 10 { changed += 1 }
                    if hasStill {
                      let si = (sRow + qx * 2) * 3
                      tf[idx] = max(abs(b - Int(st[si])), max(abs(g - Int(st[si + 1])), abs(r - Int(st[si + 2]))))
                    } else {
                      tf[idx] = 255
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    let now = Self.now()
    if curFlowAt == 0 {
      swap(&curFlowLum, &tmpFlowLum)
      swap(&curFlowFg, &tmpFlowFg)
      swap(&curQRGB, &tmpQRGB)
      curFlowAt = now
      return
    }
    guard changed >= 6 else { return }
    swap(&prevFlowLum, &curFlowLum)
    swap(&prevFlowFg, &curFlowFg)
    swap(&prevQRGB, &curQRGB)
    prevFlowAt = curFlowAt
    swap(&curFlowLum, &tmpFlowLum)
    swap(&curFlowFg, &tmpFlowFg)
    swap(&curQRGB, &tmpQRGB)
    curFlowAt = now
    if prevFlowAt > 0 && (curFlowAt - prevFlowAt) > 0.002 && (curFlowAt - prevFlowAt) < 0.25 {
      flowSeq += 1
    }
  }

  /// Shape- and color-agnostic Optical-Flow Convergence detector:
  /// Computes symmetric Horn–Schunck normal optical flow v_n = -(I_t / |∇I|²)∇I with mutually-exclusive
  /// 45° octants, scale-invariant 1/d voting, radial-variance concentricity filtering, bounded stationary
  /// core measurement, and exponential-forgetting OLS time-to-contact prediction.
  private func detectConvergence(_ x: Double, _ y: Double, _ w: Double, _ h: Double) -> [[String: Double]] {
    guard width >= 64, height >= 64, let (xs, ys) = region(x, y, w, h), xs.count >= 32, ys.count >= 32
    else { return [] }
    let sw = width / 4, sh = height / 4
    let count = sw * sh
    updateFlowBuffers()
    let freshFlow = flowSeq > 0 && flowSeq != lastConvSeq
    if freshFlow { lastConvSeq = flowSeq }
    let t = Self.now()
    if freshFlow {
      let rx0 = max(2, xs.lowerBound / 4), rx1 = min(sw - 3, xs.upperBound / 4)
      let ry0 = max(2, ys.lowerBound / 4), ry1 = min(sh - 3, ys.upperBound / 4)
      if rx1 - rx0 > 12 && ry1 - ry0 > 12 {
        if flowVotes.count != count {
          flowVotes = [Float](repeating: 0, count: count)
          flowR = [Float](repeating: 0, count: count)
          flowR2 = [Float](repeating: 0, count: count)
          flowMask = [UInt8](repeating: 0, count: count)
        } else {
          _ = flowVotes.withUnsafeMutableBufferPointer { memset($0.baseAddress!, 0, count * MemoryLayout<Float>.stride) }
          _ = flowR.withUnsafeMutableBufferPointer { memset($0.baseAddress!, 0, count * MemoryLayout<Float>.stride) }
          _ = flowR2.withUnsafeMutableBufferPointer { memset($0.baseAddress!, 0, count * MemoryLayout<Float>.stride) }
          _ = flowMask.withUnsafeMutableBufferPointer { memset($0.baseAddress!, 0, count) }
        }
        curFlowLum.withUnsafeBufferPointer { cur in
          prevFlowLum.withUnsafeBufferPointer { prev in
            flowVotes.withUnsafeMutableBufferPointer { fv in
              flowR.withUnsafeMutableBufferPointer { fr in
                flowR2.withUnsafeMutableBufferPointer { fr2 in
                  flowMask.withUnsafeMutableBufferPointer { fm in
                    for py in ry0..<ry1 {
                      let rowM = (py - 1) * sw, row0 = py * sw, rowP = (py + 1) * sw
                      for px in rx0..<rx1 {
                        let i = row0 + px
                        let it = cur[i] - prev[i]
                        if abs(it) < 8 { continue }
                        // Symmetric temporal-average Horn–Schunck gradient avoids thin-ring aliasing & inversions.
                        let gx = Double((cur[row0 + px + 1] + prev[row0 + px + 1]) - (cur[row0 + px - 1] + prev[row0 + px - 1])) * 0.25
                        let gy = Double((cur[rowP + px] + prev[rowP + px]) - (cur[rowM + px] + prev[rowM + px])) * 0.25
                        let mag = hypot(gx, gy)
                        if mag < 14 { continue }
                        let s: Double = it > 0 ? -1.0 : 1.0
                        let ux = s * gx / mag, uy = s * gy / mag
                        // Mutually-exclusive 45° octants (tan 22.5° = 0.4142): >=5 bits guarantees >180° surround.
                        let ax = abs(ux), ay = abs(uy)
                        let bin: Int
                        if ax >= ay {
                          bin = ay < ax * 0.4142
                            ? (ux >= 0 ? 0 : 4)
                            : (ux >= 0 ? (uy >= 0 ? 1 : 7) : (uy >= 0 ? 3 : 5))
                        } else {
                          bin = ax < ay * 0.4142
                            ? (uy >= 0 ? 2 : 6)
                            : (ux >= 0 ? (uy >= 0 ? 1 : 7) : (uy >= 0 ? 3 : 5))
                        }
                        let oct: UInt8 = 1 << bin
                        var fx = Double(px) + ux * 4.0
                        var fy = Double(py) + uy * 4.0
                        var d = 4
                        while d <= 72 {
                          let cx = Int(fx.rounded()), cy = Int(fy.rounded())
                          guard cx >= rx0 && cx < rx1 && cy >= ry0 && cy < ry1 else { break }
                          let ci = cy * sw + cx
                          // Scale-invariant 1/d weighting so large distant rings never drown out small imminent ones.
                          let df = Float(d)
                          let wt: Float = 16.0 / df
                          fv[ci] += wt
                          fr[ci] += 16.0
                          fr2[ci] += 16.0 * df
                          fm[ci] |= oct
                          let step = d < 14 ? 1 : 2
                          d += step
                          fx += ux * Double(step)
                          fy += uy * Double(step)
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        let hasStill = still.count == (width / 2) * (height / 2) * 3 && frames >= 6
        struct Peak { var score: Float; var x: Double; var y: Double; var meanR: Double }
        var peaks: [Peak] = []
        for py in stride(from: ry0 + 2, to: ry1 - 2, by: 2) {
          let cRow = py * sw
          for px in stride(from: rx0 + 2, to: rx1 - 2, by: 2) {
            if flowVotes[cRow + px] == 0 && flowVotes[cRow + px - 1] == 0 && flowVotes[cRow + px + 1] == 0 {
              continue
            }
            var tot: Float = 0, rSum: Float = 0, r2Sum: Float = 0, wx = 0.0, wy = 0.0
            var mask: UInt8 = 0, coreFg = 0
            for dy in -2...2 {
              let row = (py + dy) * sw
              for dx in -2...2 {
                let idx = row + px + dx
                if hasStill && curFlowFg[idx] >= 22 { coreFg += 1 }
                let v = flowVotes[idx]
                if v > 0 {
                  tot += v
                  rSum += flowR[idx]
                  r2Sum += flowR2[idx]
                  wx += Double(px + dx) * Double(v)
                  wy += Double(py + dy) * Double(v)
                  mask |= flowMask[idx]
                }
              }
            }
            // With 16/d scale-invariant weighting, a full surrounding ring yields tot >= ~70 regardless of R.
            if tot >= 68 && mask.nonzeroBitCount >= 5 && (!hasStill || coreFg >= 10) {
              let meanR = Double(rSum / tot)
              let stdR = sqrt(max(0.0, Double(r2Sum / tot) - meanR * meanR))
              if meanR >= 5 && stdR <= meanR * 0.30 {
                peaks.append(Peak(score: tot, x: wx / Double(tot), y: wy / Double(tot), meanR: meanR))
              }
            }
          }
        }
        peaks.sort { $0.score > $1.score }
        var kept: [Peak] = []
        for p in peaks {
          if kept.contains(where: { hypot(p.x - $0.x, p.y - $0.y) < 7.5 }) { continue }
          kept.append(p)
          if kept.count >= 14 { break }
        }
        let dirs: [(Double, Double)] = [
          (1, 0), (-1, 0), (0, 1), (0, -1),
          (0.707, 0.707), (-0.707, 0.707), (0.707, -0.707), (-0.707, -0.707),
        ]
        var old = sinkTracks.filter {
          if $0.coasting { return t - $0.seen < 0.40 && $0.hitAt > t - 0.08 }
          return t - $0.seen < 0.20 || ($0.converging && $0.hitAt > t - 0.05 && t - $0.seen < 0.40)
        }
        let tMid = (prevFlowAt + curFlowAt) * 0.5
        var nextTracks: [SinkTrack] = []
        for p in kept {
          // Estimate bounded stationary core extent via half-max foreground ray length (rejects outer halo & unbounded bg).
          var measuredCore: Double? = nil
          if hasStill {
            var rayLens: [Double] = []
            let maxD = max(7, min(36, Int(p.meanR.rounded()) - 2))
            for (dx, dy) in dirs {
              var rayPeak = 0
              for d in 3...maxD {
                let sx = Int((p.x + dx * Double(d)).rounded())
                let sy = Int((p.y + dy * Double(d)).rounded())
                guard sx >= 0 && sx < sw && sy >= 0 && sy < sh else { break }
                let idx = sy * sw + sx
                if abs(curFlowLum[idx] - prevFlowLum[idx]) < 14 && curFlowFg[idx] > rayPeak {
                  rayPeak = curFlowFg[idx]
                }
              }
              let fgThresh = max(38, Int(Double(rayPeak) * 0.45))
              var lastSolid = 0, bgStreak = 0
              for d in 3...maxD {
                let sx = Int((p.x + dx * Double(d)).rounded())
                let sy = Int((p.y + dy * Double(d)).rounded())
                guard sx >= 0 && sx < sw && sy >= 0 && sy < sh else { break }
                let idx = sy * sw + sx
                let staticFg = curFlowFg[idx] >= fgThresh && abs(curFlowLum[idx] - prevFlowLum[idx]) < 14
                if staticFg {
                  lastSolid = d
                  bgStreak = 0
                } else {
                  bgStreak += 1
                  // Don't terminate early on small center glyphs (d <= 6); require bounded exit (>= 2 bg px).
                  if d > 6 && lastSolid >= 6 && bgStreak >= 2 { break }
                }
              }
              // Only accept bounded cores (bgStreak >= 2); subtract 0.5 qpx for 2x2 box-filter halo spread.
              if lastSolid >= 6 && bgStreak >= 2 { rayLens.append(max(5.5, Double(lastSolid) - 0.5)) }
            }
            if rayLens.count >= 4 {
              rayLens.sort()
              let mid = rayLens.count / 2
              measuredCore = rayLens.count % 2 == 0 ? (rayLens[mid - 1] + rayLens[mid]) * 0.5 : rayLens[mid]
            }
          }
          let initCore = measuredCore ?? max(6.0, min(p.meanR - 2.0, p.meanR * 0.45))
          let maxDist = min(10.0, max(6.5, initCore * 0.45))
          let match = old.indices.compactMap { i -> (Int, Double)? in
            guard !old[i].coasting else { return nil }
            let dist = hypot(old[i].x - p.x, old[i].y - p.y)
            guard dist < maxDist else { return nil }
            let rPen = old[i].meanR > 0 ? abs(old[i].meanR - p.meanR) * 0.45 + (p.meanR > old[i].meanR + 2.5 ? 6.0 : 0.0) : 0.0
            return (i, dist + rPen)
          }.min { $0.1 < $1.1 }
          var tr: SinkTrack
          if let match {
            let was = old[match.0]
            let stackedNew = was.converging && was.minR > 0
              && p.meanR > was.minR + 5.5 && p.meanR > was.coreR * 1.45
            old.remove(at: match.0)
            if stackedNew {
              // Keep the imminent inner track coasting so it fires on time without re-matching outer peaks.
              if was.hitAt > t - 0.05 {
                var keep = was
                keep.coasting = true
                nextTracks.append(keep)
              }
              tr = SinkTrack(
                id: nextSink, x: p.x, y: p.y, coreR: initCore,
                hasMeasuredCore: measuredCore != nil, born: t, seen: t)
              nextSink += 1
            } else {
              tr = was
              tr.x = was.x * 0.4 + p.x * 0.6
              tr.y = was.y * 0.4 + p.y * 0.6
              // Snap coreR on first bounded measurement, blend gently thereafter, freeze within 5 qpx of rim.
              if let mc = measuredCore, p.meanR >= was.coreR + 5.0 {
                if !was.hasMeasuredCore {
                  tr.coreR = mc
                  tr.hasMeasuredCore = true
                } else {
                  tr.coreR = was.coreR * 0.8 + mc * 0.2
                }
              }
              tr.seen = t
            }
          } else {
            tr = SinkTrack(
              id: nextSink, x: p.x, y: p.y, coreR: initCore,
              hasMeasuredCore: measuredCore != nil, born: t, seen: t)
            nextSink += 1
          }
          if tr.meanR == 0 || p.meanR <= tr.meanR + 2.5 {
            let rimClose = tr.converging && tr.nR >= 6 && p.meanR <= tr.coreR + 2.5
            tr.meanR = p.meanR
            tr.rSeen = t
            tr.minR = tr.minR == 0 ? p.meanR : min(tr.minR, p.meanR)
            tr.maxR = max(tr.maxR, p.meanR)
            if !rimClose {
              if tr.nR == 0 { tr.t0 = tMid }
              let relT = max(0.0, tMid - tr.t0)
              let decay = 0.86
              tr.wN = tr.wN * decay + 1.0
              tr.sumT = tr.sumT * decay + relT
              tr.sumR = tr.sumR * decay + p.meanR
              tr.sumTT = tr.sumTT * decay + relT * relT
              tr.sumTR = tr.sumTR * decay + relT * p.meanR
              tr.nR += 1
              if tr.nR >= 3 {
                let denom = tr.wN * tr.sumTT - tr.sumT * tr.sumT
                if denom > 1e-6 {
                  let slope = (tr.wN * tr.sumTR - tr.sumT * tr.sumR) / denom
                  if slope < -4 && slope > -260 {
                    tr.vr = slope
                    let intercept = (tr.sumR - slope * tr.sumT) / tr.wN
                    let tTouch = (tr.coreR - intercept) / slope
                    if tTouch.isFinite && tTouch > -0.2 && tTouch < 4.0 {
                      tr.hitAt = tr.t0 + tTouch
                    }
                  }
                }
              }
            }
            // Require genuine observed shrinkage (maxR - meanR >= 1.4) so stationary fading objects never trigger.
            if (tr.nR >= 3 && tr.vr < -4 && (tr.maxR - tr.minR) >= 1.6)
              || (p.meanR <= tr.coreR * 1.18 && (tr.maxR - p.meanR) >= 1.2 && tr.nR >= 2)
            {
              tr.converging = true
            }
            if tr.converging && tr.hitAt == 0 {
              if tr.vr < -4 {
                tr.hitAt = tMid + max(0, (p.meanR - tr.coreR) / (-tr.vr))
              } else if p.meanR <= tr.coreR * 1.08 {
                tr.hitAt = tMid
              }
            }
          }
          nextTracks.append(tr)
        }
        sinkTracks = nextTracks + old
      }
    } else {
      sinkTracks = sinkTracks.filter {
        if $0.coasting { return t - $0.seen < 0.40 && $0.hitAt > t - 0.08 }
        return t - $0.seen < 0.22 || ($0.converging && $0.hitAt > t - 0.05 && t - $0.seen < 0.40)
      }
    }
    return sinkTracks.map { tr in
      let pos = outOfWindow(tr.x / Double(sw) * 1000, tr.y / Double(sh) * 1000)
      let rx = tr.coreR / Double(sw) * 1000 * input.frame.width / area.width
      let ry = tr.coreR / Double(sh) * 1000 * input.frame.height / area.height
      let msToHit = tr.converging && tr.hitAt > 0 ? (tr.hitAt - t) * 1000 : 9999
      return [
        "id": Double(tr.id), "cx": pos.0, "cy": pos.1, "rx": rx, "ry": ry,
        "r": tr.coreR, "meanR": tr.meanR, "vr": tr.vr,
        "converging": tr.converging ? 1 : 0, "msToHit": msToHit, "age": (t - tr.born) * 1000,
      ]
    }
  }

  /// Shape-agnostic local temporal-flow follower for smooth holding & dragging along any moving
  /// handle, slider, or trajectory near (x, y) within radius r (quarter-res px).
  private func localFlowAt(_ x: Double, _ y: Double, _ r: Double) -> [String: Double]? {
    guard x.isFinite, y.isFinite, r.isFinite else { return nil }
    updateFlowBuffers()
    let sw = width / 4, sh = height / 4
    guard sw >= 16, sh >= 16, curFlowLum.count == sw * sh, prevFlowLum.count == sw * sh,
      curFlowAt > 0, prevFlowAt > 0, Self.now() - curFlowAt < 0.035
    else { return nil }
    let at = inWindow(x, y)
    let sx = at.0 / 1000 * Double(sw), sy = at.1 / 1000 * Double(sh)
    guard sx.isFinite, sy.isFinite else { return nil }
    let rad = max(10, min(34, Int((r * 1.45).rounded())))
    let hasStill = still.count == (width / 2) * (height / 2) * 3 && frames >= 6
    let x0 = max(0, Int(sx.rounded()) - rad), x1 = min(sw - 1, Int(sx.rounded()) + rad)
    let y0 = max(0, Int(sy.rounded()) - rad), y1 = min(sh - 1, Int(sy.rounded()) + rad)
    guard x0 <= x1, y0 <= y1 else { return nil }
    var wSum = 0.0, wx = 0.0, wy = 0.0, cnt = 0
    let r2 = Double(rad * rad), invRad = 1.0 / Double(rad)
    for py in y0...y1 {
      let dy = Double(py) - sy
      let row = py * sw
      for px in x0...x1 {
        let dx = Double(px) - sx
        let d2 = dx * dx + dy * dy
        if d2 > r2 { continue }
        let idx = row + px
        let dLum = abs(curFlowLum[idx] - prevFlowLum[idx])
        guard dLum >= 12 else { continue }
        // Require appearing foreground (dFg >= 8) so fading tap bursts & trailing edges never anchor the drag.
        if hasStill && (curFlowFg[idx] < 18 || (curFlowFg[idx] - prevFlowFg[idx]) < 8) { continue }
        let wt = Double(dLum) / (1.0 + sqrt(d2) * invRad)
        wSum += wt
        wx += Double(px) * wt
        wy += Double(py) * wt
        cnt += 1
      }
    }
    let minCnt = max(5, Int((r * 0.45).rounded()))
    guard cnt >= minCnt, wSum > 0 else { return nil }
    let pos = outOfWindow((wx / wSum) / Double(sw) * 1000, (wy / wSum) / Double(sh) * 1000)
    return ["cx": pos.0, "cy": pos.1, "count": Double(cnt), "seq": Double(flowSeq)]
  }

  /// Fast 3-level coarse-to-fine truncated-L1 2D image shift estimator between two quarter-res RGB frames.
  /// Returns translation (dx, dy) in quarter-res pixels such that b(x + dx, y + dy) ≈ a(x, y).
  private func estimateShift(
    _ a: [UInt8], _ b: [UInt8], sw: Int, sh: Int,
    rx: Range<Int>, ry: Range<Int>, maxR: Int, mask: [UInt8]?,
    priorDx: Double = 0.0, priorDy: Double = 0.0, usePrior: Bool = false
  ) -> (dx: Double, dy: Double, err: Double) {
    guard a.count == sw * sh * 3, b.count == sw * sh * 3, rx.count > 12, ry.count > 12 else {
      return (0, 0, 999)
    }
    let hasMask = mask != nil && mask!.count == sw * sh
    let pCx = Int(priorDx.rounded()), pCy = Int(priorDy.rounded())
    var bestDx = pCx, bestDy = pCy, bestC = Double.infinity
    return a.withUnsafeBufferPointer { ap in
      b.withUnsafeBufferPointer { bp in
        let runWithMask: (UnsafeBufferPointer<UInt8>?) -> (Double, Double, Double) = { mp in
          @inline(__always) func cost(_ dx: Int, _ dy: Int, _ step: Int) -> Double {
            let x0 = max(rx.lowerBound, rx.lowerBound - dx)
            let x1 = min(rx.upperBound, rx.upperBound - dx)
            let y0 = max(ry.lowerBound, ry.lowerBound - dy)
            let y1 = min(ry.upperBound, ry.upperBound - dy)
            guard x1 - x0 >= 6, y1 - y0 >= 6 else { return 999 }
            var sum = 0, cnt = 0
            var y = y0
            while y < y1 {
              let rowA = y * sw, rowB = (y + dy) * sw
              var x = x0
              while x < x1 {
                let ia = rowA + x
                if mp == nil || mp![ia] < 14 {
                  let ib = rowB + x + dx
                  let oa = ia * 3, ob = ib * 3
                  let d = max(
                    abs(Int(ap[oa]) - Int(bp[ob])),
                    max(abs(Int(ap[oa + 1]) - Int(bp[ob + 1])), abs(Int(ap[oa + 2]) - Int(bp[ob + 2]))))
                  sum += d < 36 ? d : 36
                  cnt += 1
                }
                x += step
              }
              y += step
            }
            guard cnt >= 10 else { return 999 }
            let reg = usePrior ? 0.04 * hypot(Double(dx) - priorDx, Double(dy) - priorDy) : 0.015 * hypot(Double(dx), Double(dy))
            return Double(sum) / Double(cnt) + reg
          }
          if usePrior {
            // Prior-guided local refinement: prevents periodic stripe/grid aliasing while keeping <1ms cost.
            let r = min(maxR, 14)
            for dy in stride(from: pCy - r, through: pCy + r, by: 2) {
              for dx in stride(from: pCx - r, through: pCx + r, by: 2) {
                let c = cost(dx, dy, 4)
                if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
              }
            }
            let fX = bestDx, fY = bestDy
            bestC = Double.infinity
            for dy in (fY - 2)...(fY + 2) {
              for dx in (fX - 2)...(fX + 2) {
                let c = cost(dx, dy, 3)
                if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
              }
            }
          } else if maxR > 10 {
            // Rotation-invariant 3x3 structure-tensor (Noble) 2D corners + exact stride-1 matching:
            // eliminates both 45-degree diagonal stripe aperture pull AND stride-2 odd-shift basin skips!
            let effR = min(maxR, 34)
            let fx0 = max(rx.lowerBound + 2, 2), fx1 = min(rx.upperBound - 2, sw - 2)
            let fy0 = max(ry.lowerBound + 2, 2), fy1 = min(ry.upperBound - 2, sh - 2)
            var corners: [(Int, Int)] = []
            var medCorners: [(Int, Int)] = []
            corners.reserveCapacity(1200); medCorners.reserveCapacity(1200)
            if fx1 > fx0 && fy1 > fy0 {
              var py = fy0
              while py < fy1 {
                var px = fx0
                while px < fx1 {
                  let ia = py * sw + px
                  if mp == nil || mp![ia] < 14 {
                    var sxx = 0.0, syy = 0.0, sxy = 0.0
                    for oy in -1...1 {
                      let rBase = (py + oy) * sw + px
                      for ox in -1...1 {
                        let ic = rBase + ox
                        let oL = (ic - 1) * 3, oR = (ic + 1) * 3
                        let oU = (ic - sw) * 3, oD = (ic + sw) * 3
                        let lumL = 3 * Int(ap[oL]) + 6 * Int(ap[oL + 1]) + Int(ap[oL + 2])
                        let lumR = 3 * Int(ap[oR]) + 6 * Int(ap[oR + 1]) + Int(ap[oR + 2])
                        let lumU = 3 * Int(ap[oU]) + 6 * Int(ap[oU + 1]) + Int(ap[oU + 2])
                        let lumD = 3 * Int(ap[oD]) + 6 * Int(ap[oD + 1]) + Int(ap[oD + 2])
                        let gx = Double(lumR - lumL) * 0.1
                        let gy = Double(lumD - lumU) * 0.1
                        sxx += gx * gx
                        syy += gy * gy
                        sxy += gx * gy
                      }
                    }
                    let tr = sxx + syy + 1.0
                    let noble = (sxx * syy - sxy * sxy) / tr
                    if noble >= 500.0 {
                      corners.append((px, py))
                    } else if noble >= 120.0 {
                      medCorners.append((px, py))
                    }
                  }
                  px += 2
                }
                py += 2
              }
            }
            if corners.count < 25 && !medCorners.isEmpty {
              corners.append(contentsOf: medCorners)
            }
            if corners.count >= 10 {
              let cStride = max(1, (corners.count + 219) / 220)
              var feats: [(Int, Int)] = []
              feats.reserveCapacity(240)
              for i in stride(from: 0, to: corners.count, by: cStride) { feats.append(corners[i]) }
              @inline(__always) func featCost(_ dx: Int, _ dy: Int, _ list: [(Int, Int)]) -> Double {
                var sum = 0, cnt = 0
                var i = 0
                let n = list.count
                while i < n {
                  let (x, y) = list[i]
                  let bx = x + dx, by = y + dy
                  if bx >= rx.lowerBound && bx < rx.upperBound && by >= ry.lowerBound && by < ry.upperBound {
                    let oa = (y * sw + x) * 3, ob = (by * sw + bx) * 3
                    let d = max(
                      abs(Int(ap[oa]) - Int(bp[ob])),
                      max(abs(Int(ap[oa + 1]) - Int(bp[ob + 1])), abs(Int(ap[oa + 2]) - Int(bp[ob + 2]))))
                    sum += d < 40 ? d : 40
                    cnt += 1
                  }
                  i += 1
                }
                guard cnt >= 12 else { return 999 }
                return Double(sum) / Double(cnt) + 0.002 * hypot(Double(dx), Double(dy))
              }
              // Exact stride-1 search over compact 2D corners (~0.6ms) — never skips odd shifts!
              for dy in -effR...effR {
                for dx in -effR...effR {
                  let c = featCost(dx, dy, feats)
                  if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
                }
              }
              // Refine with denser corner subset (up to 600) in 3x3 neighborhood + parabolic sub-pixel fit.
              let dStride = max(1, (corners.count + 599) / 600)
              var dense: [(Int, Int)] = []
              dense.reserveCapacity(min(600, corners.count))
              for i in stride(from: 0, to: corners.count, by: dStride) { dense.append(corners[i]) }
              let mX = bestDx, mY = bestDy
              bestC = Double.infinity
              for dy in max(-effR, mY - 1)...min(effR, mY + 1) {
                for dx in max(-effR, mX - 1)...min(effR, mX + 1) {
                  let c = featCost(dx, dy, dense)
                  if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
                }
              }
              var sdx = Double(bestDx), sdy = Double(bestDy)
              let cL = featCost(bestDx - 1, bestDy, dense), cR = featCost(bestDx + 1, bestDy, dense)
              let denomX = 2.0 * (cL - 2.0 * bestC + cR)
              if denomX > 1e-4 { sdx += max(-0.5, min(0.5, (cL - cR) / denomX)) }
              let cU = featCost(bestDx, bestDy - 1, dense), cD = featCost(bestDx, bestDy + 1, dense)
              let denomY = 2.0 * (cU - 2.0 * bestC + cD)
              if denomY > 1e-4 { sdy += max(-0.5, min(0.5, (cU - cD) / denomY)) }
              return (sdx, sdy, bestC)
            } else {
              for dy in stride(from: -effR, through: effR, by: 3) {
                for dx in stride(from: -effR, through: effR, by: 3) {
                  let c = cost(dx, dy, 3)
                  if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
                }
              }
              let mX = bestDx, mY = bestDy
              bestC = Double.infinity
              for dy in max(-effR, mY - 2)...min(effR, mY + 2) {
                for dx in max(-effR, mX - 2)...min(effR, mX + 2) {
                  let c = cost(dx, dy, 2)
                  if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
                }
              }
            }
          } else {
            // Small per-frame drift: coarse stride 2 (pixel stride 6), then 3x3 refine (pixel stride 4)
            for dy in stride(from: -maxR, through: maxR, by: 2) {
              for dx in stride(from: -maxR, through: maxR, by: 2) {
                let c = cost(dx, dy, 6)
                if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
              }
            }
            let fX = bestDx, fY = bestDy
            bestC = Double.infinity
            for dy in max(-maxR, fY - 1)...min(maxR, fY + 1) {
              for dx in max(-maxR, fX - 1)...min(maxR, fX + 1) {
                let c = cost(dx, dy, 4)
                if c < bestC { bestC = c; bestDx = dx; bestDy = dy }
              }
            }
          }
          var sdx = Double(bestDx), sdy = Double(bestDy)
          let refStep = maxR > 10 ? 3 : 4
          let cL = cost(bestDx - 1, bestDy, refStep), cR = cost(bestDx + 1, bestDy, refStep)
          let denomX = 2.0 * (cL - 2.0 * bestC + cR)
          if denomX > 1e-4 { sdx += max(-0.5, min(0.5, (cL - cR) / denomX)) }
          let cU = cost(bestDx, bestDy - 1, refStep), cD = cost(bestDx, bestDy + 1, refStep)
          let denomY = 2.0 * (cU - 2.0 * bestC + cD)
          if denomY > 1e-4 { sdy += max(-0.5, min(0.5, (cU - cD) / denomY)) }
          return (sdx, sdy, bestC)
        }
        if hasMask, let mask {
          return mask.withUnsafeBufferPointer { mp in runWithMask(mp) }
        }
        return runWithMask(nil)
      }
    }
  }

  /// Sub-second interface-learning shift & avatar-anchor primitive (mode: "snap"|"idle"|"mid"|"step"|"diff").
  private func navShift(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ mode: String) -> [String: Double] {
    updateFlowBuffers()
    let sw = width / 4, sh = height / 4
    guard sw >= 16, sh >= 16, curQRGB.count == sw * sh * 3, let (xs, ys) = region(x, y, w, h)
    else { return ["seq": Double(flowSeq), "dx": 0, "dy": 0, "err": 999] }
    let padX = max(2, xs.count / 40), padY = max(2, ys.count / 40)
    let rx0 = max(2, (xs.lowerBound + padX) / 4), rx1 = min(sw - 2, (xs.upperBound - padX) / 4)
    let ry0 = max(2, (ys.lowerBound + padY) / 4), ry1 = min(sh - 2, (ys.upperBound - padY) / 4)
    guard rx1 - rx0 > 12, ry1 - ry0 > 12 else { return ["seq": Double(flowSeq), "dx": 0, "dy": 0, "err": 999] }
    let rx = rx0..<rx1, ry = ry0..<ry1
    navPlayRx = rx; navPlayRy = ry
    let sxScale = 1000.0 / Double(sw) * input.frame.width / area.width
    let syScale = 1000.0 / Double(sh) * input.frame.height / area.height
    let dt = prevFlowAt > 0 ? max(0.004, curFlowAt - prevFlowAt) : 0.016
    if mode == "snap" {
      navRef = curQRGB
      navMid = []
      navAccumDx = 0.0
      navAccumDy = 0.0
      stripHist.removeAll(keepingCapacity: true)
      lastNavHazards.removeAll(keepingCapacity: true)
      if navIdle.count != sw * sh { navIdle = [UInt8](repeating: 0, count: sw * sh) }
      return ["seq": Double(flowSeq)]
    }
    if mode == "mid" {
      navMid = curQRGB
      return ["seq": Double(flowSeq)]
    }
    if mode == "idle" || mode == "step" {
      if mode == "step" && flowSeq == navLastStepSeq {
        return navLastStepRes
      }
      let s: (dx: Double, dy: Double, err: Double) = prevQRGB.count == curQRGB.count
        ? estimateShift(prevQRGB, curQRGB, sw: sw, sh: sh, rx: rx, ry: ry, maxR: 6, mask: nil)
        : (dx: 0.0, dy: 0.0, err: 999.0)
      if mode == "step" && s.err < 24.0 {
        navAccumDx += s.dx
        navAccumDy += s.dy
      }
      if mode == "idle" && prevQRGB.count == curQRGB.count {
        if navIdle.count != sw * sh { navIdle = [UInt8](repeating: 0, count: sw * sh) }
        if navCandVotes.count != sw * sh { navCandVotes = [Float](repeating: 0, count: sw * sh) }
        let idxDx = Int(s.dx.rounded()), idxDy = Int(s.dy.rounded())
        for py in ry {
          let pyPrev = py - idxDy
          guard pyPrev >= 0 && pyPrev < sh else { continue }
          for px in rx {
            let pxPrev = px - idxDx
            guard pxPrev >= 0 && pxPrev < sw else { continue }
            let iC = (py * sw + px) * 3, iP = (pyPrev * sw + pxPrev) * 3
            let d = max(
              abs(Int(curQRGB[iC]) - Int(prevQRGB[iP])),
              max(abs(Int(curQRGB[iC + 1]) - Int(prevQRGB[iP + 1])), abs(Int(curQRGB[iC + 2]) - Int(prevQRGB[iP + 2]))))
            let di = UInt8(min(255, d))
            if di > navIdle[py * sw + px] { navIdle[py * sw + px] = di }
          }
        }
      }
      let res: [String: Double] = ["dx": s.dx * sxScale, "dy": s.dy * syScale, "err": s.err, "dt": dt, "seq": Double(flowSeq)]
      if mode == "step" { navLastStepSeq = flowSeq; navLastStepRes = res }
      return res
    }
    // mode == "diff" (global blind search during calibration) or "diff:ex,ey" (hypothesis-tested hop odometry).
    guard navRef.count == curQRGB.count else { return ["seq": Double(flowSeq), "dx": 0, "dy": 0, "err": 999] }
    let d: (dx: Double, dy: Double, err: Double)
    if mode.hasPrefix("diff:") {
      let parts = mode.dropFirst(5).split(separator: ",")
      let expX = parts.count >= 2 ? (Double(parts[0]) ?? 0.0) / sxScale : 0.0
      let expY = parts.count >= 2 ? (Double(parts[1]) ?? 0.0) / syScale : 0.0
      let exI = Int(expX.rounded()), eyI = Int(expY.rounded())
      d = navRef.withUnsafeBufferPointer { ap in
        curQRGB.withUnsafeBufferPointer { bp in
          @inline(__always) func denseCost(_ dx: Int, _ dy: Int, _ step: Int) -> Double {
            let x0 = max(rx.lowerBound, rx.lowerBound - dx)
            let x1 = min(rx.upperBound, rx.upperBound - dx)
            let y0 = max(ry.lowerBound, ry.lowerBound - dy)
            let y1 = min(ry.upperBound, ry.upperBound - dy)
            guard x1 - x0 >= 8, y1 - y0 >= 8 else { return 999 }
            var sum = 0, cnt = 0
            var y = y0
            while y < y1 {
              let rowA = y * sw, rowB = (y + dy) * sw
              var x = x0
              while x < x1 {
                let oa = (rowA + x) * 3, ob = (rowB + x + dx) * 3
                let diff = max(
                  abs(Int(ap[oa]) - Int(bp[ob])),
                  max(abs(Int(ap[oa + 1]) - Int(bp[ob + 1])), abs(Int(ap[oa + 2]) - Int(bp[ob + 2]))))
                sum += diff < 36 ? diff : 36
                cnt += 1
                x += step
              }
              y += step
            }
            return cnt >= 12 ? Double(sum) / Double(cnt) : 999
          }
          var mDx = exI, mDy = eyI, mC = Double.infinity
          for dy in (eyI - 3)...(eyI + 3) {
            for dx in (exI - 3)...(exI + 3) {
              let c = denseCost(dx, dy, 4)
              if c < mC { mC = c; mDx = dx; mDy = dy }
            }
          }
          var sDx = 0, sDy = 0, sC = Double.infinity
          for dy in -2...2 {
            for dx in -2...2 {
              let c = denseCost(dx, dy, 4)
              if c < sC { sC = c; sDx = dx; sDy = dy }
            }
          }
          let moved = mC < sC * 0.92 && mC < 26.0
          let bDx = moved ? mDx : sDx, bDy = moved ? mDy : sDy
          let bC = denseCost(bDx, bDy, 3)
          var sdx = Double(bDx), sdy = Double(bDy)
          let cL = denseCost(bDx - 1, bDy, 3), cR = denseCost(bDx + 1, bDy, 3)
          let denX = 2.0 * (cL - 2.0 * bC + cR)
          if denX > 1e-4 { sdx += max(-0.5, min(0.5, (cL - cR) / denX)) }
          let cU = denseCost(bDx, bDy - 1, 3), cD = denseCost(bDx, bDy + 1, 3)
          let denY = 2.0 * (cU - 2.0 * bC + cD)
          if denY > 1e-4 { sdy += max(-0.5, min(0.5, (cU - cD) / denY)) }
          return (sdx, sdy, bC)
        }
      }
    } else {
      // Unbiased coarse-to-fine dense full-playfield match (maxR=40 qpx): immune to periodic
      // tile/stud aliasing (trees & lane boundaries dominate over texture corners) and large step sizes.
      let mask = navIdle.count == sw * sh ? navIdle : nil
      let hasMask = mask != nil && mask!.count == sw * sh
      d = navRef.withUnsafeBufferPointer { ap in
        curQRGB.withUnsafeBufferPointer { bp in
          let runDense: (UnsafeBufferPointer<UInt8>?) -> (Double, Double, Double) = { mp in
            @inline(__always) func dCost(_ dx: Int, _ dy: Int, _ step: Int) -> Double {
              let x0 = max(rx.lowerBound, rx.lowerBound - dx)
              let x1 = min(rx.upperBound, rx.upperBound - dx)
              let y0 = max(ry.lowerBound, ry.lowerBound - dy)
              let y1 = min(ry.upperBound, ry.upperBound - dy)
              guard x1 - x0 >= 8, y1 - y0 >= 8 else { return 999 }
              var sum = 0, cnt = 0
              var y = y0
              while y < y1 {
                let rowA = y * sw, rowB = (y + dy) * sw
                var x = x0
                while x < x1 {
                  let ia = rowA + x
                  if mp == nil || mp![ia] < 14 {
                    let oa = ia * 3, ob = (rowB + x + dx) * 3
                    let diff = max(
                      abs(Int(ap[oa]) - Int(bp[ob])),
                      max(abs(Int(ap[oa + 1]) - Int(bp[ob + 1])), abs(Int(ap[oa + 2]) - Int(bp[ob + 2]))))
                    sum += diff < 36 ? diff : 36
                    cnt += 1
                  }
                  x += step
                }
                y += step
              }
              guard cnt >= 12 else { return 999 }
              return Double(sum) / Double(cnt) + 0.008 * hypot(Double(dx), Double(dy))
            }
            let maxR = 40
            var bDx = 0, bDy = 0, bC = Double.infinity
            for dy in stride(from: -maxR, through: maxR, by: 2) {
              for dx in stride(from: -maxR, through: maxR, by: 2) {
                let c = dCost(dx, dy, 6)
                if c < bC { bC = c; bDx = dx; bDy = dy }
              }
            }
            let cX = bDx, cY = bDy
            bC = Double.infinity
            for dy in max(-maxR, cY - 2)...min(maxR, cY + 2) {
              for dx in max(-maxR, cX - 2)...min(maxR, cX + 2) {
                let c = dCost(dx, dy, 3)
                if c < bC { bC = c; bDx = dx; bDy = dy }
              }
            }
            var sdx = Double(bDx), sdy = Double(bDy)
            let cL = dCost(bDx - 1, bDy, 3), cR = dCost(bDx + 1, bDy, 3)
            let denX = 2.0 * (cL - 2.0 * bC + cR)
            if denX > 1e-4 { sdx += max(-0.5, min(0.5, (cL - cR) / denX)) }
            let cU = dCost(bDx, bDy - 1, 3), cD = dCost(bDx, bDy + 1, 3)
            let denY = 2.0 * (cU - 2.0 * bC + cD)
            if denY > 1e-4 { sdy += max(-0.5, min(0.5, (cU - cD) / denY)) }
            return (sdx, sdy, bC)
          }
          if hasMask, let mask {
            return mask.withUnsafeBufferPointer { mp in runDense(mp) }
          }
          return runDense(nil)
        }
      }
    }
    let mask = mode.hasPrefix("diff:") ? nil : (navIdle.count == sw * sh ? navIdle : nil)
    let outDx = d.dx * sxScale, outDy = d.dy * syScale
    let shiftMag = hypot(outDx, outDy)
    let midX = Double(rx0 + rx1) * 0.5, midY = Double(ry0 + ry1) * 0.5
    var pX = 0.0, pY = 0.0, pDx = 0.0, pDy = 0.0, pConf = 0.0, pVotes = 0.0
    if shiftMag >= 12.0 {
      // Camera followed the hop: find compact foreground avatar pixels in inner playfield that
      // stayed at screen anchor (dStill <= 18), changed relative to shifted world (dMc >= 26),
      // bounced in navMid (dMid >= 14), and stand out from their surrounding ring (rejects road/stripe flashes!).
      let qdx = Int(d.dx.rounded()), qdy = Int(d.dy.rounded())
      let hasMid = navMid.count == curQRGB.count
      let ix0 = rx0 + (rx.count * 22) / 100, ix1 = rx1 - (rx.count * 22) / 100
      let iy0 = ry0 + (ry.count * 22) / 100, iy1 = ry1 - (ry.count * 22) / 100
      var scoreMap = [Double](repeating: 0, count: sw * sh)
      var candPts: [(Int, Int, Double)] = []
      let ringOff: [(Int, Int)] = [(12, 0), (-12, 0), (0, 12), (0, -12), (9, 9), (-9, 9), (9, -9), (-9, -9)]
      for py in iy0..<iy1 {
        let syRef = py - qdy
        guard syRef >= 0 && syRef < sh else { continue }
        for px in ix0..<ix1 {
          let sxRef = px - qdx
          guard sxRef >= 0 && sxRef < sw else { continue }
          let idx = py * sw + px
          if let mask, mask[idx] >= 14 { continue }
          let ic = idx * 3, ir = (syRef * sw + sxRef) * 3
          let dMc = max(
            abs(Int(curQRGB[ic]) - Int(navRef[ir])),
            max(abs(Int(curQRGB[ic + 1]) - Int(navRef[ir + 1])), abs(Int(curQRGB[ic + 2]) - Int(navRef[ir + 2]))))
          guard dMc >= 26 else { continue }
          let dStill = max(
            abs(Int(curQRGB[ic]) - Int(navRef[ic])),
            max(abs(Int(curQRGB[ic + 1]) - Int(navRef[ic + 1])), abs(Int(curQRGB[ic + 2]) - Int(navRef[ic + 2]))))
          guard dStill <= 18 else { continue }
          let dMid = hasMid
            ? max(
              abs(Int(navMid[ic]) - Int(navRef[ic])),
              max(abs(Int(navMid[ic + 1]) - Int(navRef[ic + 1])), abs(Int(navMid[ic + 2]) - Int(navRef[ic + 2]))))
            : 25
          guard dMid >= 14 else { continue }
          // Compact 2D foreground check: avatar differs from >= 6/8 ring pixels at r=12 (rejects 1D roads/stripes where along-lane neighbors match!).
          let cr = Int(curQRGB[ic]), cg = Int(curQRGB[ic + 1]), cb = Int(curQRGB[ic + 2])
          var diffRing = 0, totRing = 0
          for (ox, oy) in ringOff {
            let nx = px + ox, ny = py + oy
            if nx >= 0 && nx < sw && ny >= 0 && ny < sh {
              let io = (ny * sw + nx) * 3
              let dr = max(abs(cr - Int(curQRGB[io])), max(abs(cg - Int(curQRGB[io + 1])), abs(cb - Int(curQRGB[io + 2]))))
              totRing += 1
              if dr >= 22 { diffRing += 1 }
            }
          }
          guard totRing >= 4 && diffRing * 8 >= totRing * 6 else { continue }
          let distCenter = hypot((Double(px) - midX) / Double(rx.count), (Double(py) - midY) / Double(ry.count))
          let wt = Double(dMc) / (1.0 + distCenter * 3.5)
          scoreMap[idx] = wt
          candPts.append((px, py, wt))
        }
      }
      // Fuse candidate pixels across hops via navCandVotes: the real camera-tracked avatar stays at
      // the exact same screen pixel across probeR + probeF (7x boost), while one-off passing cars never repeat!
      if navCandVotes.count != sw * sh { navCandVotes = [Float](repeating: 0, count: sw * sh) }
      for i in 0..<navCandVotes.count { navCandVotes[i] *= 0.5 }
      var voted = [Bool](repeating: false, count: sw * sh)
      for (px, py, _) in candPts {
        for oy in max(iy0, py - 2)...min(iy1 - 1, py + 2) {
          for ox in max(ix0, px - 2)...min(ix1 - 1, px + 2) { voted[oy * sw + ox] = true }
        }
      }
      for i in 0..<voted.count where voted[i] { navCandVotes[i] = min(2.0, navCandVotes[i] + 1.0) }
      for i in 0..<candPts.count {
        let (px, py, wt) = candPts[i]
        let idx = py * sw + px
        let boost = 1.0 + Double(max(0.0, navCandVotes[idx] - 1.0)) * 8.0
        let boosted = wt * boost
        scoreMap[idx] = boosted
        candPts[i] = (px, py, boosted)
      }
      // Pick densest compact 9x9 cluster peak so distant background noise can't pull P off the avatar.
      if candPts.count >= 5 {
        var bestSum = 0.0, bestX = 0, bestY = 0
        for (px, py, _) in candPts {
          var s = 0.0
          for oy in max(iy0, py - 4)...min(iy1 - 1, py + 4) {
            for ox in max(ix0, px - 4)...min(ix1 - 1, px + 4) { s += scoreMap[oy * sw + ox] }
          }
          if s > bestSum { bestSum = s; bestX = px; bestY = py }
        }
        var wSum = 0.0, wx = 0.0, wy = 0.0, cnt = 0
        for oy in max(iy0, bestY - 6)...min(iy1 - 1, bestY + 6) {
          for ox in max(ix0, bestX - 6)...min(ix1 - 1, bestX + 6) {
            let wt = scoreMap[oy * sw + ox]
            if wt > 0 { wSum += wt; wx += Double(ox) * wt; wy += Double(oy) * wt; cnt += 1 }
          }
        }
        if cnt >= 5 && wSum > 0 {
          let pos = outOfWindow((wx / wSum) / Double(sw) * 1000, (wy / wSum) / Double(sh) * 1000)
          pX = pos.0; pY = pos.1; pConf = min(1.0, Double(cnt) / 25.0)
          pVotes = Double(navCandVotes[bestY * sw + bestX])
        }
      }
    } else {
      // Static or partial-follow camera: localize avatar movement directly from appearing/disappearing blobs.
      let hasMid = navMid.count == curQRGB.count
      var aSum = 0.0, ax = 0.0, ay = 0.0, aCnt = 0
      var oSum = 0.0, ox = 0.0, oy = 0.0, oCnt = 0
      for py in ry {
        for px in rx {
          let idx = py * sw + px
          if let mask, mask[idx] >= 14 { continue }
          let ic = idx * 3
          let dAll = max(
            abs(Int(curQRGB[ic]) - Int(navRef[ic])),
            max(abs(Int(curQRGB[ic + 1]) - Int(navRef[ic + 1])), abs(Int(curQRGB[ic + 2]) - Int(navRef[ic + 2]))))
          guard dAll > 24 else { continue }
          if hasMid {
            let dCM = max(
              abs(Int(curQRGB[ic]) - Int(navMid[ic])),
              max(abs(Int(curQRGB[ic + 1]) - Int(navMid[ic + 1])), abs(Int(curQRGB[ic + 2]) - Int(navMid[ic + 2]))))
            let dRM = max(
              abs(Int(navRef[ic]) - Int(navMid[ic])),
              max(abs(Int(navRef[ic + 1]) - Int(navMid[ic + 1])), abs(Int(navRef[ic + 2]) - Int(navMid[ic + 2]))))
            if dCM > dRM + 8 {
              aSum += Double(dAll); ax += Double(px) * Double(dAll); ay += Double(py) * Double(dAll); aCnt += 1
            } else if dRM > dCM + 8 {
              oSum += Double(dAll); ox += Double(px) * Double(dAll); oy += Double(py) * Double(dAll); oCnt += 1
            }
          } else {
            aSum += Double(dAll); ax += Double(px) * Double(dAll); ay += Double(py) * Double(dAll); aCnt += 1
          }
        }
      }
      if aCnt >= 4 && aSum > 0 {
        let pNew = outOfWindow((ax / aSum) / Double(sw) * 1000, (ay / aSum) / Double(sh) * 1000)
        pX = pNew.0; pY = pNew.1; pConf = min(1.0, Double(aCnt) / 20.0)
        if oCnt >= 4 && oSum > 0 {
          let pOld = outOfWindow((ox / oSum) / Double(sw) * 1000, (oy / oSum) / Double(sh) * 1000)
          pDx = pNew.0 - pOld.0; pDy = pNew.1 - pOld.1
        }
      }
    }
    return [
      "dx": outDx, "dy": outDy, "err": d.err,
      "px": pX, "py": pY, "pdx": pDx, "pdy": pDy, "pConf": pConf, "pVotes": pVotes,
      "seq": Double(flowSeq),
    ]
  }

  /// Rectified 1D strip scanner along learned basis vectors (vF, vR) at row offset `rowOff`.
  /// Shadow-invariant albedo contrast + 1D cross-correlation signed velocity + motion-seeded hazard spans.
  private func navScanStrip(
    _ px: Double, _ py: Double, _ fx: Double, _ fy: Double, _ rx: Double, _ ry: Double,
    _ rowOff: Int, _ cols: Double, _ bgDx: Double, _ bgDy: Double, _ hintMed: [Double]? = nil
  ) -> [String: Any] {
    updateFlowBuffers()
    let sw = width / 4, sh = height / 4
    guard sw >= 16, sh >= 16, curQRGB.count == sw * sh * 3 else {
      return ["v": 0.0, "vConf": 0.0, "hazards": [[Double]](), "flicker": 0, "staticOcc": [0.0, 0.0, 0.0, 0.0, 0.0], "med": [0, 0, 0], "bgShare": 0.0, "movingBins": 0, "seq": Double(flowSeq)]
    }
    let hasPrev = prevQRGB.count == curQRGB.count
    let pWin = inWindow(px, py)
    let pQx = pWin.0 / 1000.0 * Double(sw), pQy = pWin.1 / 1000.0 * Double(sh)
    let kx = Double(sw) / 1000.0 * area.width / input.frame.width
    let ky = Double(sh) / 1000.0 * area.height / input.frame.height
    let fQx = fx * kx, fQy = fy * ky, rQx = rx * kx, rQy = ry * ky
    let bQx = bgDx * kx, bQy = bgDy * ky
    let halfSpan = max(3, min(8, Int(cols.rounded())))
    let nBins = halfSpan * 20 + 1
    // Sample lower/ground-base half of the 3D tile (toward +Y on screen) so tall 3D vehicles/trees
    // rising upward (-Y) from adjacent rows don't overhang into this lane's strip.
    let slits: [Double] = fy > 0 ? [0.22, 0.08, -0.06] : [-0.22, -0.08, 0.06]
    var profRGB = [UInt8](repeating: 0, count: nBins * 3)
    var mBins = [UInt8](repeating: 0, count: nBins)
    var valid = [Bool](repeating: false, count: nBins)
    var voidBin = [Bool](repeating: false, count: nBins)
    var validCnt = 0
    @inline(__always) func med3(_ a: Int, _ b: Int, _ c: Int) -> Int {
      max(min(a, b), min(max(a, b), c))
    }
    for j in 0..<nBins {
      let s = Double(j - halfSpan * 10) * 0.1
      var sr = [0, 0, 0], sg = [0, 0, 0], sb = [0, 0, 0], sm = [0, 0, 0]
      var okSlits = 0
      for (k, dr) in slits.enumerated() {
        let rPos = Double(rowOff) + dr
        let qx = Int((pQx + rPos * fQx + s * rQx).rounded())
        let qy = Int((pQy + rPos * fQy + s * rQy).rounded())
        let bx = navPlayRx.isEmpty ? (0..<sw) : navPlayRx
        let by = navPlayRy.isEmpty ? (0..<sh) : navPlayRy
        guard qx >= bx.lowerBound && qx < bx.upperBound && qy >= by.lowerBound && qy < by.upperBound else { continue }
        let idx = (qy * sw + qx) * 3
        let cr = Int(curQRGB[idx]), cg = Int(curQRGB[idx + 1]), cb = Int(curQRGB[idx + 2])
        sr[k] = cr; sg[k] = cg; sb[k] = cb
        if hasPrev {
          let pqx = max(0, min(sw - 1, Int((Double(qx) - bQx).rounded())))
          let pqy = max(0, min(sh - 1, Int((Double(qy) - bQy).rounded())))
          let pidx = (pqy * sw + pqx) * 3
          sm[k] = max(abs(cr - Int(prevQRGB[pidx])), max(abs(cg - Int(prevQRGB[pidx + 1])), abs(cb - Int(prevQRGB[pidx + 2]))))
        }
        okSlits += 1
      }
      if okSlits == 3 {
        let mr = med3(sr[0], sr[1], sr[2]), mg = med3(sg[0], sg[1], sg[2]), mb = med3(sb[0], sb[1], sb[2])
        profRGB[j * 3] = UInt8(mr); profRGB[j * 3 + 1] = UInt8(mg); profRGB[j * 3 + 2] = UInt8(mb)
        mBins[j] = UInt8(min(255, med3(sm[0], sm[1], sm[2])))
        valid[j] = true
        // Exclude pure solid-white outer off-map void beyond +-1.8 tiles from background median.
        if abs(s) > 1.8 && mr >= 248 && mg >= 248 && mb >= 248 {
          voidBin[j] = true
        } else {
          validCnt += 1
        }
      }
    }
    guard validCnt >= 15 else {
      return ["v": 0.0, "vConf": 0.0, "hazards": [[Double]](), "flicker": 0, "staticOcc": [0.0, 0.0, 0.0, 0.0, 0.0], "med": [0, 0, 0], "bgShare": 0.0, "movingBins": 0, "seq": Double(flowSeq)]
    }
    // Update 18-frame ring buffer FIRST so we have 60-160ms motion mask mLong BEFORE estimating lane background!
    var hist = stripHist[rowOff] ?? []
    if hist.last?.seq != flowSeq && flowSeq > 0 {
      hist.append(StripSample(seq: flowSeq, at: curFlowAt, rgb: profRGB, m: mBins))
      if hist.count > 18 { hist.removeFirst() }
      stripHist[rowOff] = hist
    }
    var vel = 0.0, vConf = 0.0
    var hasLong = false
    var mLong = mBins
    var longMovCnt = 0
    for j in 0..<nBins where valid[j] && !voidBin[j] && mBins[j] > 20 { longMovCnt += 1 }
    if let ref = hist.dropLast().reversed().first(where: { curFlowAt - $0.at >= 0.055 && curFlowAt - $0.at <= 0.16 })
      ?? hist.dropLast().reversed().first(where: { curFlowAt - $0.at >= 0.032 && curFlowAt - $0.at <= 0.16 })
    {
      hasLong = true
      longMovCnt = 0
      for j in 0..<nBins where valid[j] && !voidBin[j] {
        let o = j * 3
        let d = max(
          abs(Int(profRGB[o]) - Int(ref.rgb[o])),
          max(abs(Int(profRGB[o + 1]) - Int(ref.rgb[o + 1])), abs(Int(profRGB[o + 2]) - Int(ref.rgb[o + 2]))))
        let dm = UInt8(min(255, max(Int(mBins[j]), d)))
        mLong[j] = dm
        if dm > 22 { longMovCnt += 1 }
      }
      let dtH = curFlowAt - ref.at
      if longMovCnt >= 3 {
        // Match ONLY actively-changing edge bins (mLong > 20) so flat-colored long vehicle interiors
        // never create a zero-shift aperture bias!
        func sad(_ d: Int) -> (Double, Int) {
          var sum = 0.0, cnt = 0
          for j in 0..<nBins where valid[j] && !voidBin[j] {
            if mLong[j] <= 20 { continue }
            let jp = j - d
            guard jp >= 0 && jp < nBins && valid[jp] && !voidBin[jp] else { continue }
            let o1 = j * 3, o0 = jp * 3
            let diff = max(
              abs(Int(profRGB[o1]) - Int(ref.rgb[o0])),
              max(abs(Int(profRGB[o1 + 1]) - Int(ref.rgb[o0 + 1])), abs(Int(profRGB[o1 + 2]) - Int(ref.rgb[o0 + 2]))))
            sum += Double(min(diff, 64))
            cnt += 1
          }
          return cnt >= 3 ? (sum / Double(cnt), cnt) : (999.0, 0)
        }
        let maxD = max(2, min(14, Int((11.0 * dtH * 10.0).rounded())))
        var bestD = 0, bestS = Double.infinity, bestCnt = 0
        for d in -maxD...maxD {
          if d == 0 { continue }
          let (sc, cn) = sad(d)
          if sc < bestS { bestS = sc; bestD = d; bestCnt = cn }
        }
        if bestCnt >= 3 && bestS < 34.0 {
          var sd = Double(bestD)
          let sL = sad(bestD - 1).0, sR = sad(bestD + 1).0
          let den = 2.0 * (sL - 2.0 * bestS + sR)
          if den > 1e-3 { sd += max(-0.5, min(0.5, (sL - sR) / den)) }
          vel = (sd * 0.1) / dtH
          vConf = min(1.0, Double(bestCnt) / 8.0) * max(0.0, 1.0 - bestS / 40.0)
        }
      }
    }
    // Background estimation: if a learned lane/road surface hintMed matches >=15% of non-void bins,
    // lock to those matching bins (prevents long convoy trailers covering >50% of a lane from inverting med!).
    var medR = 0.0, medG = 0.0, medB = 0.0
    var usedHint = false
    if let h = hintMed, h.count == 3 {
      var hrs: [Int] = [], hgs: [Int] = [], hbs: [Int] = []
      hrs.reserveCapacity(validCnt); hgs.reserveCapacity(validCnt); hbs.reserveCapacity(validCnt)
      for j in 0..<nBins where valid[j] && !voidBin[j] {
        let cr = Int(profRGB[j * 3]), cg = Int(profRGB[j * 3 + 1]), cb = Int(profRGB[j * 3 + 2])
        if max(abs(Double(cr) - h[0]), max(abs(Double(cg) - h[1]), abs(Double(cb) - h[2]))) <= 26.0 {
          hrs.append(cr); hgs.append(cg); hbs.append(cb)
        }
      }
      if hrs.count >= max(8, Int(Double(validCnt) * 0.14)) {
        hrs.sort(); hgs.sort(); hbs.sort()
        let mi = hrs.count / 2
        medR = Double(hrs[mi]); medG = Double(hgs[mi]); medB = Double(hbs[mi])
        usedHint = true
      }
    }
    if !usedHint {
      // Compute median over temporally-static non-void bins first (fallback to all non-void bins).
      var rs: [Int] = [], gs: [Int] = [], bs: [Int] = []
      rs.reserveCapacity(validCnt); gs.reserveCapacity(validCnt); bs.reserveCapacity(validCnt)
      for j in 0..<nBins where valid[j] && !voidBin[j] && mLong[j] <= 18 {
        rs.append(Int(profRGB[j * 3])); gs.append(Int(profRGB[j * 3 + 1])); bs.append(Int(profRGB[j * 3 + 2]))
      }
      if rs.count < 12 {
        rs.removeAll(keepingCapacity: true); gs.removeAll(keepingCapacity: true); bs.removeAll(keepingCapacity: true)
        for j in 0..<nBins where valid[j] && !voidBin[j] {
          rs.append(Int(profRGB[j * 3])); gs.append(Int(profRGB[j * 3 + 1])); bs.append(Int(profRGB[j * 3 + 2]))
        }
      }
      rs.sort(); gs.sort(); bs.sort()
      let midI = rs.count / 2
      medR = Double(rs[midI]); medG = Double(gs[midI]); medB = Double(bs[midI])
    }
    let bDot = max(1.0, medR * medR + medG * medG + medB * medB)
    var devs: [Int] = []
    devs.reserveCapacity(validCnt)
    var bgMatchCnt = 0
    for j in 0..<nBins where valid[j] && !voidBin[j] {
      let cr = Double(profRGB[j * 3]), cg = Double(profRGB[j * 3 + 1]), cb = Double(profRGB[j * 3 + 2])
      let alpha = max(0.55, min(1.35, (cr * medR + cg * medG + cb * medB) / bDot))
      let dAlb = max(abs(cr - alpha * medR), max(abs(cg - alpha * medG), abs(cb - alpha * medB)))
      devs.append(Int(dAlb))
      if max(abs(cr - medR), max(abs(cg - medG), abs(cb - medB))) <= 24.0 { bgMatchCnt += 1 }
    }
    let bgShare = Double(bgMatchCnt) / Double(max(1, validCnt))
    devs.sort()
    let mad = Double(devs[devs.count / 2])
    let albThresh = usedHint ? 24.0 : max(22.0, 2.2 * mad)
    var anom = [Bool](repeating: false, count: nBins)
    for j in 0..<nBins where valid[j] && !voidBin[j] {
      let cr = Double(profRGB[j * 3]), cg = Double(profRGB[j * 3 + 1]), cb = Double(profRGB[j * 3 + 2])
      let alpha = max(0.55, min(1.35, (cr * medR + cg * medG + cb * medB) / bDot))
      let dAlb = max(abs(cr - alpha * medR), max(abs(cg - alpha * medG), abs(cb - alpha * medB)))
      let dAbs = max(abs(cr - medR), max(abs(cg - medG), abs(cb - medB)))
      anom[j] = dAlb > albThresh || dAbs > (usedHint ? 32.0 : 55.0)
    }
    // Extract contiguous hazard segments: include strongly-moving bins (mLong > 26) so
    // road-colored vehicles (e.g. dark-grey cars on dark-grey asphalt) never lose their bumpers!
    var segs: [(Int, Int)] = []
    var curStart = -1, gap = 0
    for j in 0..<nBins {
      if valid[j] && !voidBin[j] && (anom[j] || (hasLong && mLong[j] > 26)) {
        if curStart < 0 { curStart = j }
        gap = 0
      } else if curStart >= 0 {
        gap += 1
        if gap > 2 {
          segs.append((curStart, j - gap))
          curStart = -1; gap = 0
        }
      }
    }
    if curStart >= 0 { segs.append((curStart, nBins - 1 - gap)) }
    let prevHaz = lastNavHazards[rowOff] ?? []
    var hazards: [[Double]] = []
    var allAnom: [[Double]] = []
    var hazTuples: [(Double, Double)] = []
    let dtStep = prevFlowAt > 0 ? max(0.008, min(0.08, curFlowAt - prevFlowAt)) : 0.016
    for (s0, s1) in segs {
      guard s1 - s0 >= 2 else { continue }
      let leftT = Double(s0 - halfSpan * 10) * 0.1
      let rightT = Double(s1 - halfSpan * 10) * 0.1
      allAnom.append([leftT, rightT])
      let m0 = max(0, s0 - 2), m1 = min(nBins - 1, s1 + 2)
      var seeded = false
      for k in m0...m1 where mLong[k] > 16 { seeded = true; break }
      if !seeded && !prevHaz.isEmpty && abs(vel) > 0.4 {
        let shift = vel * dtStep
        seeded = prevHaz.contains { (pl, pr) in rightT >= pl + shift - 0.35 && leftT <= pr + shift + 0.35 }
      }
      if seeded {
        hazards.append([leftT, rightT])
        hazTuples.append((leftT, rightT))
      }
    }
    lastNavHazards[rowOff] = hazTuples
    let flicker = (longMovCnt >= 2 && abs(vel) < 0.4 && vConf < 0.25 && hazards.isEmpty) ? 1 : 0
    var staticOcc: [Double] = []
    for c in -2...2 {
      let lo = max(0, (c + halfSpan) * 10 - 2)
      let hi = min(nBins - 1, (c + halfSpan) * 10 + 2)
      var lit = 0, tot = 0
      for k in lo...hi where valid[k] {
        tot += 1
        if anom[k] { lit += 1 }
      }
      staticOcc.append(tot > 0 ? Double(lit) / Double(tot) : 0.0)
    }
    return [
      "v": vel, "vConf": vConf, "hazards": hazards, "allAnom": allAnom, "hasLong": hasLong ? 1 : 0, "flicker": flicker,
      "staticOcc": staticOcc, "med": [Int(medR), Int(medG), Int(medB)], "bgShare": bgShare,
      "movingBins": longMovCnt, "seq": Double(flowSeq),
    ]
  }
  /// Without a colour, a shape is anything unlike the region's most common colour.
  private func objects(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ options: [String: Any], tag: String = "")
    -> [[String: Double]]
  {
    guard let (xs, ys) = region(x, y, w, h), xs.count > 2, ys.count > 2 else { return [] }
    let near = (options["near"] as? NSNumber)?.intValue ?? 40
    let least = (options["min"] as? NSNumber)?.intValue ?? 6
    let asked = (options["color"] as? [NSNumber])?.map(\.intValue)
    let moving = options["moving"] as? Bool == true && still.count == (width / 2) * (height / 2) * 3
    let cols = xs.count / 2, rows = ys.count / 2
    var on = [Bool](repeating: false, count: cols * rows)
    pixels.withUnsafeBufferPointer { p in
      if moving {
        let half = width / 2, x0 = xs.lowerBound / 2, y0 = ys.lowerBound / 2
        let matchColor = asked?.count == 3 ? asked! : nil
        for r in 0..<rows {
          for c in 0..<cols {
            let hx = x0 + c, hy = y0 + r
            guard hx < half, hy < height / 2 else { continue }
            let i = (hy * half + hx) * 3, o = (hy * 2 * width + hx * 2) * 4
            let changed =
              abs(Int(p[o]) - Int(still[i])) > near || abs(Int(p[o + 1]) - Int(still[i + 1])) > near
              || abs(Int(p[o + 2]) - Int(still[i + 2])) > near
            if let want = matchColor {
              on[r * cols + c] =
                changed && abs(Int(p[o + 2]) - want[0]) <= near
                && abs(Int(p[o + 1]) - want[1]) <= near && abs(Int(p[o]) - want[2]) <= near
            } else {
              on[r * cols + c] = changed
            }
          }
        }
        return
      }
      func at(_ c: Int, _ r: Int) -> Int { ((ys.lowerBound + r * 2) * width + xs.lowerBound + c * 2) * 4 }
      var base = asked?.count == 3 ? asked! : [0, 0, 0]
      if asked?.count != 3 {
        var counts: [Int: Int] = [:]
        for r in stride(from: 0, to: rows, by: 3) {
          for c in stride(from: 0, to: cols, by: 3) {
            let o = at(c, r)
            let shade = ((Int(p[o + 2]) >> 4) << 8) | ((Int(p[o + 1]) >> 4) << 4) | (Int(p[o]) >> 4)
            counts[shade, default: 0] += 1
          }
        }
        let top = counts.max { $0.value < $1.value }?.key ?? 0
        base = [(top >> 8) * 16 + 8, ((top >> 4) & 15) * 16 + 8, (top & 15) * 16 + 8]
      }
      for r in 0..<rows {
        for c in 0..<cols {
          let o = at(c, r)
          let same =
            abs(Int(p[o + 2]) - base[0]) <= near && abs(Int(p[o + 1]) - base[1]) <= near
            && abs(Int(p[o]) - base[2]) <= near
          on[r * cols + c] = same == (asked?.count == 3)
        }
      }
    }
    let t = Self.now(), name = tag + [x, y, w, h].map { String(Int($0)) }.joined(separator: ",") + "\(asked ?? [])\(moving)\(least)"
    var old = (things[name] ?? []).filter { t - $0.seen < 0.15 }
    let prevOld = old
    struct RawBlob { var n: Int; var sx: Int; var sy: Int; var x0: Int; var x1: Int; var y0: Int; var y1: Int }
    var rawBlobs: [RawBlob] = []
    var stack: [Int] = []
    for start in on.indices where on[start] {
      var n = 0, sx = 0, sy = 0, x0 = cols, x1 = 0, y0 = rows, y1 = 0
      on[start] = false
      stack.append(start)
      while let i = stack.popLast() {
        let c = i % cols, r = i / cols
        n += 1
        sx += c
        sy += r
        x0 = min(x0, c)
        x1 = max(x1, c)
        y0 = min(y0, r)
        y1 = max(y1, r)
        if c > 0, on[i - 1] { on[i - 1] = false; stack.append(i - 1) }
        if c + 1 < cols, on[i + 1] { on[i + 1] = false; stack.append(i + 1) }
        if r > 0, on[i - cols] { on[i - cols] = false; stack.append(i - cols) }
        if r + 1 < rows, on[i + cols] { on[i + cols] = false; stack.append(i + cols) }
      }
      guard n >= least else { continue }
      rawBlobs.append(RawBlob(n: n, sx: sx, sy: sy, x0: x0, x1: x1, y0: y0, y1: y1))
      if rawBlobs.count >= 256 { break }
    }
    if rawBlobs.count > 80 {
      rawBlobs.sort { $0.n > $1.n }
      rawBlobs = Array(rawBlobs.prefix(80))
    }
    var out: [Thing] = []
    func place(_ c: Double, _ r: Double) -> (Double, Double) {
      outOfWindow(
        (Double(xs.lowerBound) + c * 2) / Double(width) * 1000,
        (Double(ys.lowerBound) + r * 2) / Double(height) * 1000)
    }
    for b in rawBlobs {
      let mid = place(Double(b.sx) / Double(b.n), Double(b.sy) / Double(b.n))
      let low = place(Double(b.x0), Double(b.y0)), high = place(Double(b.x1 + 1), Double(b.y1 + 1))
      let curW = high.0 - low.0, curH = high.1 - low.1
      var thing = Thing(
        id: 0, x: mid.0, y: mid.1, left: low.0, right: high.0, top: low.1, bottom: high.1,
        bornX: mid.0, bornY: mid.1, maxW: curW, maxH: curH, n: b.n, born: t, seen: t)
      let match = old.indices.map { i -> (Int, Double) in
        let o = old[i], past = t - o.seen
        let px = o.x + o.vx * past, py = o.y + o.vy * past
        var d = hypot(px - mid.0, py - mid.1)
        if abs(o.vy) > 60 && abs(o.vy) >= abs(o.vx) {
          let lead = o.vy > 0 ? (o.bottom + o.vy * past) - thing.bottom : (o.top + o.vy * past) - thing.top
          d = min(d, hypot(px - mid.0, lead))
        } else if abs(o.vx) > 60 && abs(o.vx) > abs(o.vy) {
          let lead = o.vx > 0 ? (o.right + o.vx * past) - thing.right : (o.left + o.vx * past) - thing.left
          d = min(d, hypot(lead, py - mid.1))
        }
        return (i, d)
      }.min { $0.1 < $1.1 }
      if let match, match.1 < 30 {
        let was = old.remove(at: match.0), past = t - was.seen
        let oldW = was.right - was.left, oldH = was.bottom - was.top
        thing.id = was.id
        thing.born = was.born
        thing.bornX = was.bornX
        thing.bornY = was.bornY
        thing.maxW = max(was.maxW, curW)
        thing.maxH = max(was.maxH, curH)
        thing.vx = was.vx
        thing.vy = was.vy
        thing.ax = was.ax
        thing.ay = was.ay
        thing.vw = was.vw
        thing.vh = was.vh
        if past > 0.002 {
          var dx = mid.0 - was.x
          var dy = mid.1 - was.y
          let rawDx = dx, rawDy = dy
          let dt = thing.top - was.top, db = thing.bottom - was.bottom
          let dl = thing.left - was.left, dr = thing.right - was.right
          // Skip velocity/accel updates on pixel-identical duplicate capture frames (110 Hz vs 60 Hz display)
          // so vy/ay don't sawtooth on alternating frames.
          if dx == 0 && dy == 0 && dt == 0 && db == 0 && dl == 0 && dr == 0 {
            thing.seen = was.seen
          } else {
            let share = t - was.born < 0.05 ? 0.7 : 0.45
            let vertDom = abs(dy) >= abs(dx) || abs(was.vy) >= abs(was.vx)
            let horizDom = abs(dx) >= abs(dy) || abs(was.vx) >= abs(was.vy)
            let splitX = oldW > 0 && curW < oldW * 0.70
            let splitY = oldH > 0 && curH < oldH * 0.70
            if vertDom {
              if abs(dt) < 1.5 && abs(db) > 2 {
                dy = db
              } else if abs(db) < 1.5 && abs(dt) > 2 {
                dy = dt
              } else if abs(was.vy) > 60 && abs(db - dt) > 4 {
                let lead = was.vy > 0 ? db : dt
                let trail = was.vy > 0 ? dt : db
                if dt * was.vy > 0 && db * was.vy > 0 && abs(lead) > abs(trail)
                  && abs(lead) <= abs(was.vy) * past * 2.5 + 25
                {
                  dy = lead
                } else {
                  let exp = was.vy * past
                  dy = abs(db - exp) <= abs(dt - exp) ? db : dt
                }
              }
              if dy != rawDy && !splitX && abs(rawDy) >= 1.5 && rawDy * dy > 0 && abs(rawDy) >= abs(rawDx) {
                let ratio = dy / rawDy
                if ratio > 0 && ratio <= 3.5 { dx = rawDx * ratio }
              }
            }
            if horizDom && !(vertDom && dy != rawDy && abs(rawDy) >= abs(rawDx)) {
              if abs(dl) < 1.5 && abs(dr) > 2 {
                dx = dr
              } else if abs(dr) < 1.5 && abs(dl) > 2 {
                dx = dl
              } else if abs(was.vx) > 60 && abs(dr - dl) > 4 {
                let lead = was.vx > 0 ? dr : dl
                let trail = was.vx > 0 ? dl : dr
                if dl * was.vx > 0 && dr * was.vx > 0 && abs(lead) > abs(trail)
                  && abs(lead) <= abs(was.vx) * past * 2.5 + 25
                {
                  dx = lead
                } else {
                  let exp = was.vx * past
                  dx = abs(dr - exp) <= abs(dl - exp) ? dr : dl
                }
              }
              if dx != rawDx && !splitY && abs(rawDx) >= 1.5 && rawDx * dx > 0 && abs(rawDx) > abs(rawDy) {
                let ratio = dx / rawDx
                if ratio > 0 && ratio <= 3.5 { dy = rawDy * ratio }
              }
            }
            let newVx = splitX ? was.vx : (was.vx + share * (dx / past - was.vx))
            let newVy = splitY ? was.vy : (was.vy + share * (dy / past - was.vy))
            thing.vx = newVx
            thing.vy = newVy
            if t - was.born > 0.05 {
              if !splitX {
                thing.ax = was.ax + 0.35 * (max(-4000, min(4000, (newVx - was.vx) / past)) - was.ax)
              }
              if !splitY {
                thing.ay = was.ay + 0.35 * (max(-4000, min(4000, (newVy - was.vy) / past)) - was.ay)
              }
            }
            thing.vw = was.vw + share * ((curW - oldW) / past - was.vw)
            thing.vh = was.vh + share * ((curH - oldH) / past - was.vh)
          }
        }
      } else {
        thing.id = nextThing
        nextThing += 1
        // Inherit motion history when a merged chord blob splits into separate lanes.
        for p in prevOld {
          let past = t - p.seen
          if abs(p.vy) > 60 && abs(p.vy) >= abs(p.vx) {
            let pLead = p.vy > 0 ? p.bottom + p.vy * past : p.top + p.vy * past
            let cLead = p.vy > 0 ? thing.bottom : thing.top
            let pLo = p.left + p.vx * past - 12, pHi = p.right + p.vx * past + 12
            if abs(pLead - cLead) < 30 && thing.right >= pLo && thing.left <= pHi {
              thing.born = p.born
              thing.bornY = p.bornY
              thing.vy = p.vy
              thing.ay = p.ay
              break
            }
          } else if abs(p.vx) > 60 && abs(p.vx) > abs(p.vy) {
            let pLead = p.vx > 0 ? p.right + p.vx * past : p.left + p.vx * past
            let cLead = p.vx > 0 ? thing.right : thing.left
            let pLo = p.top + p.vy * past - 12, pHi = p.bottom + p.vy * past + 12
            if abs(pLead - cLead) < 30 && thing.bottom >= pLo && thing.top <= pHi {
              thing.born = p.born
              thing.bornX = p.bornX
              thing.vx = p.vx
              thing.ax = p.ax
              break
            }
          }
        }
      }
      out.append(thing)
    }
    things[name] = out + old
    return out.map {
      [
        "id": Double($0.id), "x": $0.left, "y": $0.top, "w": $0.right - $0.left,
        "h": $0.bottom - $0.top, "cx": $0.x, "cy": $0.y, "left": $0.left, "right": $0.right,
        "top": $0.top, "bottom": $0.bottom, "sx": $0.bornX, "sy": $0.bornY,
        "maxW": $0.maxW, "maxH": $0.maxH, "vw": $0.vw, "vh": $0.vh,
        "n": Double($0.n), "vx": $0.vx, "vy": $0.vy, "ax": $0.ax, "ay": $0.ay,
        "age": (t - $0.born) * 1000,
      ]
    }
  }
  /// The window as the rule sees it, with the numbers a rule uses along its edges.
  private func picture(_ bytes: [UInt8]) -> String? {
    guard bytes.count == width * height * 4,
      let c = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue),
      let data = c.data
    else { return nil }
    bytes.withUnsafeBytes { _ = memcpy(data, $0.baseAddress!, bytes.count) }
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(cgContext: c, flipped: false)
    let ink: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .bold), .foregroundColor: NSColor.yellow,
      .backgroundColor: NSColor.black.withAlphaComponent(0.7),
    ]
    for step in stride(from: 25, to: 1000, by: 25) {
      let at = inWindow(Double(step), Double(step))
      let x = at.0 / 1000 * CGFloat(width), y = CGFloat(height) - at.1 / 1000 * CGFloat(height)
      c.setFillColor(NSColor.yellow.withAlphaComponent(step % 50 == 0 ? 0.34 : 0.12).cgColor)
      c.fill(CGRect(x: x, y: 0, width: 1, height: CGFloat(height)))
      c.fill(CGRect(x: 0, y: y, width: CGFloat(width), height: 1))
      if step % 50 == 0 {
        ("x" + String(step) as NSString).draw(at: CGPoint(x: x + 1, y: CGFloat(height) - 13), withAttributes: ink)
        ("y" + String(step) as NSString).draw(at: CGPoint(x: 1, y: y + 1), withAttributes: ink)
      }
    }
    guard let image = c.makeImage(), let jpeg = try? Snapshot.jpegData(image, quality: 0.72) else { return nil }
    return "data:image/jpeg;base64," + jpeg.base64EncodedString()
  }
  private func install() {
    let objects: @convention(block) (Double, Double, Double, Double, [String: Any]?) -> [[String: Double]] = {
      [unowned self] in self.objects($0, $1, $2, $3, $4 ?? [:])
    }
    js.setObject(objects, forKeyedSubscript: "objects" as NSString)
    let once: @convention(block) (JSValue) -> Bool = { [unowned self] in used.insert($0.toString()).inserted }
    js.setObject(once, forKeyedSubscript: "once" as NSString)
    // A misspelt field would otherwise turn into NaN and press the wrong thing without a word.
    js.evaluateScript(
      """
      (() => { const list = objects;
        const strict = { get(o, k) {
          if (typeof k === "symbol" || k in o || k === "toJSON") return o[k];
          throw Error("objects() has no field " + k + ". It has " + Object.keys(o).join(", "));
        } };
        objects = (...a) => list(...a).map((o) => new Proxy(o, strict)); })();
      """)
    let px: @convention(block) (Double, Double) -> [Int] = { [unowned self] x, y in
      let at = inWindow(x, y)
      guard let o = offset(at.0, at.1) else { return [0, 0, 0] }
      return [Int(pixels[o + 2]), Int(pixels[o + 1]), Int(pixels[o])]
    }
    let find: @convention(block) (Double, Double, Double, Double, [Int], Int) -> [String: Double] = {
      [unowned self] x, y, w, h, color, near in
      guard color.count == 3, let (xs, ys) = region(x, y, w, h) else { return ["n": 0] }
      var n = 0, sx = 0, sy = 0
      var x0 = Int.max, x1 = 0, y0 = Int.max, y1 = 0
      pixels.withUnsafeBufferPointer { p in
        for row in ys {
          for col in xs {
            let o = (row * width + col) * 4
            guard abs(Int(p[o + 2]) - color[0]) <= near, abs(Int(p[o + 1]) - color[1]) <= near,
              abs(Int(p[o]) - color[2]) <= near
            else { continue }
            n += 1
            sx += col
            sy += row
            x0 = min(x0, col)
            x1 = max(x1, col)
            y0 = min(y0, row)
            y1 = max(y1, row)
          }
        }
      }
      guard n > 0 else { return ["n": 0] }
      let kx = 1000 / Double(width), ky = 1000 / Double(height)
      let middle = outOfWindow(Double(sx) / Double(n) * kx, Double(sy) / Double(n) * ky)
      let low = outOfWindow(Double(x0) * kx, Double(y0) * ky)
      let high = outOfWindow(Double(x1 + 1) * kx, Double(y1 + 1) * ky)
      return [
        "n": Double(n), "x": middle.0, "y": middle.1, "left": low.0, "right": high.0, "top": low.1,
        "bottom": high.1,
      ]
    }
    let motion: @convention(block) (Double, Double, Double, Double) -> Double = {
      [unowned self] x, y, w, h in
      guard before.count == pixels.count, let (xs, ys) = region(x, y, w, h), !xs.isEmpty, !ys.isEmpty
      else { return 0 }
      var moved = 0
      for row in ys {
        for col in xs {
          let o = (row * width + col) * 4 + 1
          if abs(Int(pixels[o]) - Int(before[o])) > 18 { moved += 1 }
        }
      }
      return Double(moved) / Double(xs.count * ys.count)
    }
    /// Fraction (0..1) of 12 points around ellipse (cx, cy, rx, ry) differing from the static background.
    let ring: @convention(block) (Double, Double, Double, Double) -> Double = {
      [unowned self] cx, cy, rx, ry in
      guard width > 2, height > 2, still.count == (width / 2) * (height / 2) * 3,
        rx > 1, ry > 1
      else { return 0 }
      let half = width / 2, halfH = height / 2
      var lit = 0, valid = 0
      pixels.withUnsafeBufferPointer { p in
        for k in 0..<12 {
          let ang = Double(k) * (.pi * 2 / 12)
          let at = inWindow(cx + cos(ang) * rx, cy + sin(ang) * ry)
          guard (0...1000).contains(at.0), (0...1000).contains(at.1) else { continue }
          let col = min(width - 1, max(0, Int(at.0 / 1000 * Double(width))))
          let row = min(height - 1, max(0, Int(at.1 / 1000 * Double(height))))
          let hx = min(half - 1, col / 2), hy = min(halfH - 1, row / 2)
          let o = (row * width + col) * 4, i = (hy * half + hx) * 3
          valid += 1
          if abs(Int(p[o]) - Int(still[i])) > 32 || abs(Int(p[o + 1]) - Int(still[i + 1])) > 32
            || abs(Int(p[o + 2]) - Int(still[i + 2])) > 32
          {
            lit += 1
          }
        }
      }
      return valid > 0 ? Double(lit) / Double(valid) : 0
    }
    let converge: @convention(block) (Double, Double, Double, Double) -> [[String: Double]] = {
      [unowned self] x, y, w, h in
      detectConvergence(x, y, w, h)
    }
    let flowAt: @convention(block) (Double, Double, Double) -> [String: Double]? = {
      [unowned self] x, y, r in
      localFlowAt(x, y, r)
    }
    let shift: @convention(block) (Double, Double, Double, Double, String) -> [String: Double] = {
      [unowned self] x, y, w, h, mode in
      navShift(x, y, w, h, mode)
    }
    let scanStrip: @convention(block) (Double, Double, Double, Double, Double, Double, Int, Double, Double, Double, Any?) -> [String: Any] = {
      [unowned self] px, py, fx, fy, rx, ry, rowOff, cols, bgDx, bgDy, hintArg in
      let hint = (hintArg as? [NSNumber])?.map(\.doubleValue)
      return navScanStrip(px, py, fx, fy, rx, ry, rowOff, cols, bgDx, bgDy, hint)
    }
    let click: @convention(block) (Double, Double) -> Void = { [unowned self] x, y in
      guard ended == nil else { return }
      let at = inWindow(x, y)
      if let ev = onEvent {
        ev(Self.now(), "click", x, y, "")
      } else {
        guard !checkTakeoverOnQueue() else { return }
        guard cachedKeyboardOK else {
          skipped += 1
          return
        }
        input.click(at.0, at.1, checkKeyboard: false)
        recordMouse(at)
        onClick?(CGPoint(x: area.minX + area.width * x / 1000, y: area.minY + area.height * y / 1000))
      }
      mousePos = at
      act()
      clicks += 1
    }
    let move: @convention(block) (Double, Double) -> Void = { [unowned self] x, y in
      guard ended == nil else { return }
      let at = inWindow(x, y)
      if let ev = onEvent {
        ev(Self.now(), mouseHeld ? "drag" : "move", x, y, "")
      } else {
        guard !checkTakeoverOnQueue() else { return }
        input.move(at.0, at.1, dragged: mouseHeld, number: mouseNumber)
        recordMouse(at)
      }
      mousePos = at
      if mouseHeld {
        act()
        let now = Self.now()
        if onEvent == nil && now - lastDragNotify >= 0.04 {
          lastDragNotify = now
          onClick?(CGPoint(x: area.minX + area.width * x / 1000, y: area.minY + area.height * y / 1000))
        }
      }
    }
    let down: @convention(block) (Double, Double) -> Void = { [unowned self] x, y in
      guard ended == nil else { return }
      let at = inWindow(x, y)
      mousePos = at
      if !mouseHeld {
        if onEvent == nil, checkTakeoverOnQueue() { return }
        mouseNumber = Int64.random(in: 1000...30000)
        mouseHeld = true
        if let ev = onEvent {
          ev(Self.now(), "down", x, y, "")
        } else {
          input.down(at.0, at.1, number: mouseNumber)
          recordMouse(at)
          onClick?(CGPoint(x: area.minX + area.width * x / 1000, y: area.minY + area.height * y / 1000))
        }
        act()
        clicks += 1
      } else {
        if let ev = onEvent {
          ev(Self.now(), "drag", x, y, "")
        } else {
          guard !checkTakeoverOnQueue() else { return }
          input.move(at.0, at.1, dragged: true, number: mouseNumber)
          recordMouse(at)
        }
        act()
      }
    }
    let up: @convention(block) (Double, Double) -> Void = { [unowned self] x, y in
      guard mouseHeld else { return }
      let at = (x.isFinite && y.isFinite) ? inWindow(x, y) : mousePos
      mouseHeld = false
      if let ev = onEvent {
        ev(Self.now(), "up", x.isFinite ? x : mousePos.0, y.isFinite ? y : mousePos.1, "")
      } else {
        input.up(at.0, at.1, number: mouseNumber)
      }
    }
    let key: @convention(block) (String, Double) -> Void = { [unowned self] name, ms in
      guard ended == nil, let code = NativePointer.virtualKeyCode(for: name) else { return }
      if onEvent == nil {
        guard input.hasKeyboard else {
          skipped += 1
          act()
          return
        }
      }
      guard held.insert(code).inserted else { return }
      let tok = nextHoldToken
      nextHoldToken += 1
      holdToken[code] = tok
      let hold = ms.isFinite ? max(16, min(3000, ms)) : 30
      if let ev = onEvent {
        ev(Self.now(), "key_down", 0, 0, name)
        offlineKeyReleases.append((code, name, Self.now() + hold / 1000))
      } else {
        input.key(code, down: true)
        queue.asyncAfter(deadline: .now() + hold / 1000) { [self] in
          if holdToken[code] == tok, held.remove(code) != nil {
            holdToken.removeValue(forKey: code)
            input.key(code, down: false)
          }
        }
      }
      act()
      keys += 1
      presses[name, default: 0] += 1
    }
    let release: @convention(block) (String) -> Void = { [unowned self] name in
      guard let code = NativePointer.virtualKeyCode(for: name) else { return }
      holdToken.removeValue(forKey: code)
      if held.remove(code) != nil {
        if let ev = onEvent {
          offlineKeyReleases.removeAll { $0.code == code }
          ev(Self.now(), "key_up", 0, 0, name)
        } else {
          input.key(code, down: false)
        }
      }
    }
    let note: @convention(block) (String) -> Void = { [unowned self] text in
      notes.append(["ms": Int((Self.now() - began) * 1000), "text": String(text.prefix(200))])
      if notes.count > 80 { notes.removeFirst() }
    }
    let stop: @convention(block) (String) -> Void = { [unowned self] in finish(String($0.prefix(200))) }
    let all: [(String, Any)] = [
      ("px", px), ("find", find), ("motion", motion), ("ring", ring), ("converge", converge),
      ("flowAt", flowAt), ("shift", shift), ("scanStrip", scanStrip), ("click", click),
      ("move", move), ("down", down), ("up", up),
      ("key", key), ("release", release), ("note", note), ("stop", stop),
    ]
    for (name, block) in all { js.setObject(block, forKeyedSubscript: name as NSString) }
    // Compensate physical capture + CGEventPost + compositor latency (~16 ms) on live macOS streams.
    js.setObject(16.0, forKeyedSubscript: "lead_ms" as NSString)
    // A rule that never returns would freeze the view, so JavaScriptCore ends it.
    typealias Limit = @convention(c) (
      JSContextGroupRef?, Double, UnsafeRawPointer?, UnsafeRawPointer?
    ) -> Void
    if let f = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "JSContextGroupSetExecutionTimeLimit") {
      unsafeBitCast(f, to: Limit.self)(JSContextGetGroup(js.jsGlobalContextRef), 0.25, nil, nil)
    }
    js.exceptionHandler = { [weak self] _, e in self?.finish("The rule failed: \(e?.toString() ?? "")") }
  }
  /// Replaces the rule while the window is being watched.
  func use(_ rule: String) {
    queue.async { [self] in
      let body = rule.contains("tick") ? rule : "function tick(t){\n\(rule)\n}"
      tick = js.evaluateScript("(function(){\n\(body)\n;return tick;})()")
      if tick?.isObject != true { finish("The rule has no tick function.") }
    }
  }
  private func run() {
    guard ended == nil, let tick, width > 0 else { return }
    let t = Self.now()
    ticked = t
    tick.call(withArguments: [(t - began) * 1000])
    slowest = max(slowest, Self.now() - t)
  }
  func stream(_ s: SCStream, didOutputSampleBuffer b: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, ended == nil, let image = CMSampleBufferGetImageBuffer(b) else { return }
    CVPixelBufferLockBaseAddress(image, .readOnly)
    let w = CVPixelBufferGetWidth(image), h = CVPixelBufferGetHeight(image)
    let row = CVPixelBufferGetBytesPerRow(image)
    if let raw = CVPixelBufferGetBaseAddress(image) {
      swap(&before, &pixels)
      if pixels.count != w * h * 4 { pixels = [UInt8](repeating: 0, count: w * h * 4) }
      pixels.withUnsafeMutableBytes { out in
        for y in 0..<h { memcpy(out.baseAddress! + y * w * 4, raw + y * row, w * 4) }
      }
      width = w
      height = h
      frames += 1
      if before.count == pixels.count {
        var changed = 0
        for o in stride(from: 1, to: pixels.count, by: 28)
        where abs(Int(pixels[o]) - Int(before[o])) > 18 { changed += 1 }
        if changed * 28 > pixels.count / 2500 { lock.withLock { moved = Self.now() } }
      }
    }
    CVPixelBufferUnlockBaseAddress(image, .readOnly)
    learnStill()
    if looking || (ruleNeedsFollow && frames % 2 == 0) { follow() }
    let t = Self.now()
    if t - (shots.last?.at ?? 0) > 0.35 {
      shots.append((t, pixels))
      if shots.count > 3 { shots.removeFirst() }
    }
    run()
  }
  /// Deterministic offline frame stepping for zero-focus physics benchmarks and regression tests.
  func prepareOffline(rule: String, startAt: Double = 100.0, leadMs: Double = 0.0) {
    Self.syntheticNow = startAt
    began = startAt
    lock.withLock {
      moved = began
      acted = began
      actions = 0
    }
    install()
    js.setObject(leadMs, forKeyedSubscript: "lead_ms" as NSString)
    let body = rule.contains("tick") ? rule : "function tick(t){\n\(rule)\n}"
    tick = js.evaluateScript("(function(){\n\(body)\n;return tick;})()")
    if tick?.isObject != true { finish("The rule has no tick function.") }
  }
  func stepOffline(_ bgra: [UInt8], width w: Int, height h: Int, at t: Double) {
    Self.syntheticNow = t
    if !offlineKeyReleases.isEmpty {
      var remaining: [(code: CGKeyCode, name: String, at: Double)] = []
      for item in offlineKeyReleases {
        if t >= item.at {
          if held.remove(item.code) != nil {
            holdToken.removeValue(forKey: item.code)
            onEvent?(t, "key_up", 0, 0, item.name)
          }
        } else {
          remaining.append(item)
        }
      }
      offlineKeyReleases = remaining
    }
    swap(&before, &pixels)
    pixels = bgra
    width = w
    height = h
    frames += 1
    learnStill()
    if looking || (ruleNeedsFollow && frames % 2 == 0) { follow() }
    run()
  }
  func start(_ window: SCWindow, rule: String) async throws {
    began = Self.now()
    lock.withLock {
      moved = began
      acted = began
      actions = 0
    }
    queue.sync { install() }
    ruleNeedsFollow = looking || !rule.contains("scanStrip")
    use(rule)
    let c = SCStreamConfiguration()
    let scale = min(1, 1200 / max(window.frame.width, window.frame.height))
    c.width = max(16, Int(window.frame.width * scale))
    c.height = max(16, Int(window.frame.height * scale))
    c.pixelFormat = kCVPixelFormatType_32BGRA
    c.minimumFrameInterval = CMTime(value: 1, timescale: 120)
    c.queueDepth = 2
    c.showsCursor = false
    let s = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: c, delegate: nil)
    try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    try await s.startCapture()
    stream = s
    // A still window sends no pictures, and a missed click has to be noticed all the same.
    let t = DispatchSource.makeTimerSource(queue: queue)
    t.schedule(deadline: .now() + 0.03, repeating: 0.03)
    t.setEventHandler { [weak self] in
      guard let self, Self.now() - self.ticked > 0.03 else { return }
      self.run()
    }
    t.resume()
    timer = t
  }
  func close() async -> Packet {
    finish("Stopped.")
    timer?.cancel()
    try? await stream?.stopCapture()
    return queue.sync {
      if mouseHeld {
        mouseHeld = false
        input.up(mousePos.0, mousePos.1, number: mouseNumber)
      }
      for code in held { input.key(code, down: false) }
      held = []
      holdToken = [:]
      let seconds = max(0.001, Self.now() - began)
      let movedReport = report
      var packet: Packet = [
        "ended": ended ?? "", "ms": Int(seconds * 1000), "frames": frames,
        "fps": Int(Double(frames) / seconds), "clicks": clicks, "keys": keys,
        "moving_objects": movedReport, "presses": presses, "keys_skipped_while_another_window_had_the_keyboard": skipped,
        "pictures": (shots.suffix(2).map(\.pixels) + [pixels]).compactMap(picture),
        "slowest_rule_ms": (slowest * 10000).rounded() / 10, "notes": notes,
      ]
      if looking || movedReport.count < 2 {
        let boxes = regions
        if !boxes.isEmpty { packet["regions"] = boxes }
      }
      if looking && !lookConv.isEmpty {
        packet["converging_targets"] = Array(lookConv.values.prefix(8))
      }
      return packet
    }
  }
}

extension Watcher {
  private static func sameAnchorFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    if abs(a.minX - b.minX) <= 2, abs(a.minY - b.minY) <= 2,
      abs(a.width - b.width) <= 2, abs(a.height - b.height) <= 2
    {
      return true
    }
    return abs(a.minX - b.minX) <= 2 && abs(a.width - b.width) <= 2
      && abs(a.maxY - b.maxY) <= 2 && abs(a.minY - b.minY) <= 180
  }

  /// Runs a rule on the locked (or topmost) window until it ends, time is up or the task moves on.
  @MainActor static func play(
    rule: String, seconds: Double, at point: CGPoint?, area: CGRect, preferredPID: pid_t?,
    anchorPID: pid_t? = nil, anchorFrame: CGRect? = nil,
    onClick: (@MainActor @Sendable (CGPoint) -> Void)? = nil
  ) async throws -> Packet {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    let own = ProcessInfo.processInfo.processIdentifier
    let rows =
      CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [Packet] ?? []
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let wanted = anchorPID ?? (front == own ? preferredPID : front)
    let anchored: CGWindowID? =
      anchorFrame.flatMap { want in
        rows.first { row in
          guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
            let owner = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owner != own,
            anchorPID == nil || owner == anchorPID,
            let box = row[kCGWindowBounds as String] as? NSDictionary,
            let r = CGRect(dictionaryRepresentation: box), r.width >= 200, r.height >= 150
          else { return false }
          return Self.sameAnchorFrame(r, want)
        }.flatMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
      }
    let same =
      anchorFrame != nil || anchorPID != nil
      ? nil
      : last.flatMap { l in
        ProcessInfo.processInfo.systemUptime - l.at < 60
          && rows.contains { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == l.id } ? l.id : nil
      }
    let id =
      anchored ?? same ?? rows.first { row in
        guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
          let owner = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, owner != own,
          let box = row[kCGWindowBounds as String] as? NSDictionary,
          let r = CGRect(dictionaryRepresentation: box), r.width >= 200, r.height >= 150
        else { return false }
        if let anchorPID, owner != anchorPID { return false }
        return point.map(r.contains) ?? (owner == wanted && r.intersects(area))
      }.flatMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
    let all = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let window = all.windows.first(where: { $0.windowID == id }),
      let pid = window.owningApplication?.processID
    else { throw SightError.window }
    let watcher = Watcher(WindowInput(id: window.windowID, pid: pid, frame: window.frame), area: window.frame)
    if let onClick { watcher.onClick = { p in Task { @MainActor in onClick(p) } } }
    let looking = rule.isEmpty
    last = (window.windowID, ProcessInfo.processInfo.systemUptime)
    defer { last = (window.windowID, ProcessInfo.processInfo.systemUptime) }
    let mark = InputGate.instructions
    watcher.looking = looking
    let started = ProcessInfo.processInfo.systemUptime
    let least = started + min(seconds, 3.0)
    do {
      try await watcher.start(window, rule: looking ? "function tick(){}" : rule)
      let end = started + seconds
      var ticks = 0
      var lostKeyboardStreak = 0
      while watcher.ended == nil {
        try await Task.sleep(for: .milliseconds(20))
        ticks += 1
        let nowFront = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let idle = watcher.idle
        let stillLimit = idle.acted ? 7.5 : 12.0
        let quietLimit = idle.acted ? 10.0 : 12.0
        var sameWindow = true
        if ticks % 5 == 0 {
          switch watcher.keyboardFocus {
          case .ours:
            watcher.setCachedKeyboard(true)
            lostKeyboardStreak = 0
          case .other:
            watcher.setCachedKeyboard(false)
            if anchorPID != nil {
              lostKeyboardStreak += 1
              if lostKeyboardStreak >= 2 { sameWindow = false }
            }
          case .unknown:
            // Transient AX IPC timeout while Chrome's canvas is busy: don't abort immediately
            // (app-level switch is already caught every 20 ms by nowFront != pid).
            break
          }
        }
        if InputGate.closed || InputGate.instructions != mark {
          watcher.finish("The person has something to say.")
        } else if watcher.pointerTakenOver() {
          watcher.finish("The person moved the pointer.")
        } else if anchorPID != nil, !sameWindow || (nowFront != nil && nowFront != pid && nowFront != own) {
          watcher.finish("The chosen window is no longer in front.")
        } else if !looking && idle.still > stillLimit && idle.quiet > stillLimit {
          watcher.finish("Nothing in the window has moved for \(Int(stillLimit)) seconds. It may be paused, over or waiting for a real click or key press.")
        } else if !looking && idle.quiet > quietLimit {
          watcher.finish("The rule hasn't clicked or pressed anything for \(Int(quietLimit)) seconds, so what it looks for isn't there. Check its positions and colours against the picture.")
        } else if looking, ProcessInfo.processInfo.systemUptime > least, watcher.tracked >= 3 {
          watcher.finish("Seen enough movement.")
        } else if looking, ProcessInfo.processInfo.systemUptime > started + 2.2, idle.still > 1.8, watcher.tracked == 0 {
          watcher.finish("Window is still.")
        } else if ProcessInfo.processInfo.systemUptime > end {
          watcher.finish("Time is up.")
        }
      }
    } catch {
      _ = await watcher.close()
      throw error
    }
    return await watcher.close()
  }
}
