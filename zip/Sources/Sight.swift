import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit
import Vision

struct LabelBox: Identifiable, Equatable, Sendable {
  var id: Int
  var text: String
  var rect: CGRect  // top-left units 0...1
  static func resolve(_ reply: String, in boxes: [LabelBox]) -> LabelBox? {
    let marker = reply.trimmingCharacters(in: .whitespacesAndNewlines)
    guard marker.count < 6, marker.allSatisfy({ $0.isNumber }), let n = Int(marker), n > 0 else {
      return nil
    }
    return boxes.first { $0.id == n }
  }
}
enum SightError: Error, LocalizedError {
  case window, file, noText, noTarget, moved, denied, unsafe, unavailable, activation
  var errorDescription: String? {
    switch self {
    case .window: return "Choose one visible window again. Zip can’t read that window."
    case .file: return "Choose a readable PNG, HEIC or JPEG image."
    case .noText: return "No readable labels found. Try Ask, or enlarge the window first."
    case .noTarget: return "I couldn’t find a matching label. Try a more specific name."
    case .moved: return "This window moved or changed. Refresh it and point again."
    case .denied:
      return
        "Desktop control needs Accessibility access. Enable Zip in System Settings → Privacy & Security → Accessibility, then try again."
    case .unsafe:
      return
        "Zip couldn’t verify a matching accessible button. Use the highlight to click it yourself."
    case .unavailable:
      return
        "On-device dictation is unavailable for this language. Try macOS Dictation or type instead."
    case .activation:
      return "Enable microphone and Speech Recognition access for Zip in System Settings."
    }
  }
}
struct CaptureTarget {
  let filter: SCContentFilter
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  var isDisplay: Bool = false
  var displayID: CGDirectDisplayID? = nil
  var latest: CGRect? {
    guard
      let data = CGWindowListCopyWindowInfo([.optionIncludingWindow, .excludeDesktopElements], id)
        as? [[String: Any]],
      let row = data.first, row[kCGWindowOwnerPID as String] as? pid_t == pid,
      row[kCGWindowIsOnscreen as String] as? Bool == true,
      let d = row[kCGWindowBounds as String] as? NSDictionary
    else { return nil }
    return CGRect(dictionaryRepresentation: d)
  }
  func check() throws {
    if isDisplay {
      guard displayID.map({ CGDisplayBounds($0).equalTo(bounds) }) ?? true else {
        throw SightError.moved
      }
      return
    }
    guard let f = latest, f.equalTo(bounds) else { throw SightError.moved }
  }
  func global(_ label: LabelBox) -> CGRect {
    let r = label.rect
    return CGRect(
      x: bounds.minX + r.minX * bounds.width, y: bounds.minY + r.minY * bounds.height,
      width: r.width * bounds.width, height: r.height * bounds.height)
  }
}
struct Snapshot: Identifiable {
  let id = UUID()
  let name: String
  let jpeg: Data
  let source: CaptureTarget?
  var autoCaptured: Bool = false
  var preview: NSImage { NSImage(data: jpeg)! }
  static func jpegData(_ cg: CGImage, quality: CGFloat = 0.86) throws -> Data {
    guard
      let data = NSBitmapImageRep(cgImage: cg).representation(
        using: .jpeg, properties: [.compressionFactor: quality])
    else { throw SightError.file }
    return data
  }
  static func load(_ url: URL) throws -> Snapshot {
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { throw SightError.file }
    let options =
      [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 1600,
      ] as CFDictionary
    guard let image = CGImageSourceCreateThumbnailAtIndex(src, 0, options) else {
      throw SightError.file
    }
    return Snapshot(name: url.lastPathComponent, jpeg: try jpegData(image), source: nil)
  }
  @MainActor static func take(_ filter: SCContentFilter) async throws -> Snapshot {
    let windows = filter.includedWindows
    guard windows.count == 1, let win = windows.first, let app = win.owningApplication,
      app.processID != ProcessInfo.processInfo.processIdentifier
    else { throw SightError.window }
    var target = CaptureTarget(
      filter: filter, id: win.windowID, pid: app.processID, bounds: win.frame)
    if let frame = target.latest {
      target = CaptureTarget(filter: filter, id: win.windowID, pid: app.processID, bounds: frame)
    }
    let area = filter.contentRect.size
    guard area.width > 1, area.height > 1 else { throw SightError.window }
    let scale = min(1600 / max(area.width, area.height), CGFloat(filter.pointPixelScale))
    let config = SCStreamConfiguration()
    config.width = Int(area.width * scale)
    config.height = Int(area.height * scale)
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    config.capturesAudio = false
    let image = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    let aligned =
      abs(area.width - target.bounds.width) < 3 && abs(area.height - target.bounds.height) < 3
    return Snapshot(
      name: app.applicationName, jpeg: try jpegData(image), source: aligned ? target : nil)
  }
  @MainActor static func captureFrontWindow(pid: pid_t) async -> Snapshot? {
    guard CGPreflightScreenCaptureAccess(), pid != ProcessInfo.processInfo.processIdentifier,
      let content = try? await SCShareableContent.excludingDesktopWindows(
        true, onScreenWindowsOnly: true),
      let rows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    for row in rows {
      guard row[kCGWindowOwnerPID as String] as? pid_t == pid,
        row[kCGWindowLayer as String] as? Int == 0,
        row[kCGWindowAlpha as String] as? Double ?? 1 > 0,
        let box = row[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: box), rect.width >= 120, rect.height >= 80,
        let wid = row[kCGWindowNumber as String] as? CGWindowID,
        let matched = content.windows.first(where: { $0.windowID == wid })
      else { continue }
      let filter = SCContentFilter(desktopIndependentWindow: matched)
      if let shot = try? await Snapshot.take(filter) {
        return Snapshot(
          name: shot.name, jpeg: shot.jpeg, source: shot.source, autoCaptured: true)
      }
      return nil
    }
    return nil
  }
  @MainActor private static var cachedDisplay:
    (id: CGDirectDisplayID, filter: SCContentFilter, at: Double)?
  @MainActor static func displayFilter(for wanted: CGDirectDisplayID?) async throws -> (
    CGDirectDisplayID, SCContentFilter
  ) {
    let now = ProcessInfo.processInfo.systemUptime
    if let cached = cachedDisplay, now - cached.at < 15, wanted == nil || cached.id == wanted {
      return (cached.id, cached.filter)
    }
    let content = try await SCShareableContent.excludingDesktopWindows(
      false, onScreenWindowsOnly: true)
    guard
      let display = content.displays.first(where: { $0.displayID == wanted })
        ?? content.displays.first
    else { throw SightError.window }
    let excluded = content.applications.filter {
      $0.processID == ProcessInfo.processInfo.processIdentifier
    }
    let filter = SCContentFilter(
      display: display, excludingApplications: excluded, exceptingWindows: [])
    cachedDisplay = (display.displayID, filter, now)
    return (display.displayID, filter)
  }
  @MainActor static func captureDisplay(
    maxDim: CGFloat = 1152, quality: CGFloat = 0.68, roi: CGRect? = nil
  ) async throws -> Snapshot {
    let mouse = NSEvent.mouseLocation
    let mainID =
      NSScreen.main?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
      as? CGDirectDisplayID
    let wanted =
      NSScreen.screens.first(where: { $0.frame.contains(mouse) })?.deviceDescription[
        NSDeviceDescriptionKey("NSScreenNumber")
      ] as? CGDirectDisplayID ?? mainID
    let (displayID, filter) = try await displayFilter(for: wanted)
    var frontPID: pid_t = 0
    if let rows = CGWindowListCopyWindowInfo(
      [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    {
      for row in rows {
        guard row[kCGWindowLayer as String] as? Int == 0,
          row[kCGWindowAlpha as String] as? Double ?? 1 > 0,
          let owner = row[kCGWindowOwnerPID as String] as? pid_t,
          owner != ProcessInfo.processInfo.processIdentifier,
          let box = row[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: box), rect.width >= 120, rect.height >= 80
        else { continue }
        frontPID = owner
        break
      }
    }
    let area = filter.contentRect.size
    guard area.width > 1, area.height > 1 else { throw SightError.window }
    let config = SCStreamConfiguration()
    if let roi, roi.width > 1, roi.height > 1 {
      let sx = area.width * max(0, min(1000, roi.minX)) / 1000
      let sy = area.height * max(0, min(1000, roi.minY)) / 1000
      let sw = max(8, min(area.width - sx, area.width * roi.width / 1000))
      let sh = max(8, min(area.height - sy, area.height * roi.height / 1000))
      config.sourceRect = CGRect(x: sx, y: sy, width: sw, height: sh)
      let scale = min(maxDim / max(sw, sh), CGFloat(filter.pointPixelScale))
      config.width = max(16, Int(sw * scale))
      config.height = max(16, Int(sh * scale))
    } else {
      let scale = min(maxDim / max(area.width, area.height), CGFloat(filter.pointPixelScale))
      config.width = max(16, Int(area.width * scale))
      config.height = max(16, Int(area.height * scale))
    }
    config.showsCursor = false
    config.capturesAudio = false
    let image = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    return Snapshot(
      name: "Whole screen", jpeg: try jpegData(image, quality: quality),
      source: CaptureTarget(
        filter: filter, id: 0, pid: frontPID, bounds: CGDisplayBounds(displayID),
        isDisplay: true, displayID: displayID),
      autoCaptured: false)
  }
  static func read(_ data: Data) throws -> [LabelBox] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.minimumTextHeight = 0.007
    try VNImageRequestHandler(data: data, options: [:]).perform([req])
    var boxes: [LabelBox] = []
    for obs in req.results ?? [] {
      guard let top = obs.topCandidates(1).first, top.confidence > 0.28 else { continue }
      let r = obs.boundingBox
      let rect = CGRect(x: r.minX, y: 1 - r.maxY, width: r.width, height: r.height)
      boxes.append(LabelBox(id: boxes.count + 1, text: String(top.string.prefix(96)), rect: rect))
      if boxes.count >= 160 { break }
    }
    guard !boxes.isEmpty else { throw SightError.noText }
    return boxes
  }
}

final class WindowPicker: NSObject, SCContentSharingPickerObserver {
  var onSelect: ((SCContentFilter?) -> Void)?
  override init() {
    super.init()
    SCContentSharingPicker.shared.add(self)
  }
  func open() {
    let picker = SCContentSharingPicker.shared
    var config = SCContentSharingPickerConfiguration()
    config.allowedPickerModes = [.singleWindow]
    config.excludedBundleIDs = [
      Bundle.main.bundleIdentifier ?? "dev.zip.mac", "dev.zip.connecttest",
    ]
    config.allowsChangingSelectedContent = false
    picker.defaultConfiguration = config
    picker.isActive = true
    picker.present(using: .window)
  }
  func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
    DispatchQueue.main.async { self.onSelect?(nil) }
  }
  func contentSharingPicker(
    _ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?
  ) { DispatchQueue.main.async { self.onSelect?(filter) } }
  func contentSharingPickerStartDidFailWithError(_ error: Error) {
    DispatchQueue.main.async { self.onSelect?(nil) }
  }
}
@MainActor final class Guide {
  private var panel: NSPanel?
  private var timer: Task<Void, Never>?
  func dismiss() {
    timer?.cancel()
    panel?.orderOut(nil)
    panel = nil
  }
  func show(_ target: CaptureTarget, _ box: LabelBox) throws {
    dismiss()
    try target.check()
    let r = target.global(box)
    guard let height = NSScreen.screens.first?.frame.height else { throw SightError.window }
    let region = CGRect(x: r.minX, y: height - r.maxY, width: r.width, height: r.height).insetBy(
      dx: -11, dy: -8)
    let p = NSPanel(
      contentRect: region, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
      defer: false)
    p.ignoresMouseEvents = true
    p.hidesOnDeactivate = false
    p.level = .floating
    p.isOpaque = false
    p.backgroundColor = .clear
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    let v = NSView(frame: NSRect(origin: .zero, size: region.size))
    v.wantsLayer = true
    v.layer?.cornerRadius = 10
    v.layer?.borderColor = NSColor.systemBlue.cgColor
    v.layer?.borderWidth = 3
    v.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.12).cgColor
    v.layer?.shadowColor = NSColor.systemBlue.cgColor
    v.layer?.shadowRadius = 12
    v.layer?.shadowOpacity = 0.55
    v.layer?.shadowOffset = .zero
    p.contentView = v
    NSRunningApplication(processIdentifier: target.pid)?.activate(options: [])
    p.alphaValue = 0
    p.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.14
      p.animator().alphaValue = 1
    }
    panel = p
    timer = Task { @MainActor in
      for _ in 0..<35 {
        try? await Task.sleep(for: .milliseconds(140))
        if Task.isCancelled { return }
        if (try? target.check()) == nil { break }
      }
      self.dismiss()
    }
  }
}

enum AccessibleButton {
  static func normalized(_ text: String) -> String {
    text.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
  }
}

extension Guide {
  func mark(_ m: Packet, source: CaptureTarget?) {
    dismiss()
    guard let screen = NSScreen.screens.first else { return }
    let b = source?.bounds ?? CGRect(origin: .zero, size: screen.frame.size)
    let px = b.minX + b.width * (m["x"] as? Double ?? 500) / 1000
    let py = screen.frame.height - (b.minY + b.height * (m["y"] as? Double ?? 500) / 1000)
    let text = String((m["text"] as? String ?? "").prefix(150))
    let label = m["action"] as? String == "label"
    let w =
      label
      ? max(115, min(490, CGFloat(text.count) * 10.3 + 48))
      : max(10, b.width * (m["w"] as? Double ?? 80) / 1000)
    let h = label ? CGFloat(55) : max(8, b.height * (m["h"] as? Double ?? 60) / 1000)
    let r = CGRect(x: px - (label ? w / 2 : 0), y: py - (label ? h / 2 : h), width: w, height: h)
    let p = NSPanel(
      contentRect: r, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
      defer: false)
    p.hidesOnDeactivate = false
    p.ignoresMouseEvents = true
    p.level = .floating
    p.isOpaque = false
    p.backgroundColor = .clear
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    let view = NSTextField(labelWithString: text)
    view.font = NSFont.systemFont(ofSize: 18, weight: .semibold)
    view.textColor = .white
    view.alignment = .center
    view.lineBreakMode = .byTruncatingTail
    view.translatesAutoresizingMaskIntoConstraints = false
    let v = NSView(frame: CGRect(origin: .zero, size: r.size))
    v.wantsLayer = true
    v.layer?.cornerRadius = label ? h / 2 : 8
    v.layer?.borderWidth = 2
    v.layer?.borderColor = NSColor.systemBlue.cgColor
    v.layer?.backgroundColor =
      (label
      ? NSColor(calibratedRed: 0.07, green: 0.15, blue: 0.42, alpha: 0.93)
      : NSColor.systemBlue.withAlphaComponent(0.15)).cgColor
    v.layer?.shadowColor = NSColor.systemBlue.cgColor
    v.layer?.shadowRadius = 10
    v.layer?.shadowOpacity = 0.48
    v.layer?.shadowOffset = .zero
    v.addSubview(view)
    NSLayoutConstraint.activate([
      view.centerXAnchor.constraint(equalTo: v.centerXAnchor),
      view.centerYAnchor.constraint(equalTo: v.centerYAnchor),
      view.widthAnchor.constraint(lessThanOrEqualTo: v.widthAnchor, constant: -16),
    ])
    if m["action"] as? String == "line" {
      let line = CAShapeLayer()
      let path = CGMutablePath()
      path.move(to: CGPoint(x: 0, y: h))
      path.addLine(to: CGPoint(x: w, y: 0))
      line.path = path
      line.lineWidth = 4
      line.strokeColor = NSColor.systemBlue.cgColor
      v.layer?.backgroundColor = NSColor.clear.cgColor
      v.layer?.borderWidth = 0
      v.layer?.addSublayer(line)
    }
    p.contentView = v
    p.alphaValue = 0
    p.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.14
      p.animator().alphaValue = 1
    }
    panel = p
    timer = Task { @MainActor in
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { self.dismiss() }
    }
  }
}

private final class PulseView: NSView {
  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
  init(label: String?) {
    super.init(frame: NSRect(x: 0, y: 0, width: 172, height: label == nil ? 78 : 116))
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    for index in 0..<2 {
      let ring = CAShapeLayer()
      let size: CGFloat = index == 0 ? 30 : 18
      let center = CGPoint(x: bounds.midX, y: bounds.height - 38)
      ring.path = CGPath(
        ellipseIn: CGRect(
          x: center.x - size / 2, y: center.y - size / 2, width: size, height: size),
        transform: nil)
      ring.fillColor = NSColor.systemBlue.withAlphaComponent(index == 0 ? 0.16 : 0.26).cgColor
      ring.strokeColor = (index == 0 ? NSColor.systemBlue : NSColor.cyan).cgColor
      ring.lineWidth = index == 0 ? 3.2 : 2.2
      ring.shadowColor = NSColor.cyan.cgColor
      ring.shadowRadius = 9
      ring.shadowOpacity = 0.78
      ring.shadowOffset = .zero
      let grow = CABasicAnimation(keyPath: "transform.scale")
      grow.fromValue = 0.46 + CGFloat(index) * 0.14
      grow.toValue = 1.45
      grow.duration = 0.92
      grow.repeatCount = 1
      grow.timingFunction = CAMediaTimingFunction(name: .easeOut)
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = 1
      fade.toValue = 0
      fade.beginTime = 0.23
      fade.duration = 0.74
      fade.fillMode = .forwards
      fade.isRemovedOnCompletion = false
      ring.add(grow, forKey: "zip.pulse.grow")
      ring.add(fade, forKey: "zip.pulse.fade")
      layer?.addSublayer(ring)
    }
    if let label, !label.isEmpty {
      let field = NSTextField(labelWithString: String(label.prefix(72)))
      field.font = .systemFont(ofSize: 12, weight: .semibold)
      field.textColor = .white
      field.alignment = .center
      field.lineBreakMode = .byTruncatingTail
      field.frame = CGRect(x: 8, y: 4, width: bounds.width - 16, height: 30)
      field.wantsLayer = true
      field.layer?.cornerRadius = 15
      field.layer?.backgroundColor = NSColor(calibratedWhite: 0.02, alpha: 0.82).cgColor
      field.layer?.borderColor = NSColor.white.withAlphaComponent(0.2).cgColor
      field.layer?.borderWidth = 0.7
      addSubview(field)
    }
  }
}

extension Guide {
  func pulse(x: Double, y: Double, label: String? = nil, source: CaptureTarget?) {
    guard let screen = NSScreen.screens.first else { return }
    let b = source?.bounds ?? CGRect(origin: .zero, size: screen.frame.size)
    let px = b.minX + b.width * x / 1000
    let py = screen.frame.height - (b.minY + b.height * y / 1000)
    let view = PulseView(label: label)
    let rect = CGRect(
      x: px - view.bounds.width / 2, y: py - view.bounds.height + 34,
      width: view.bounds.width, height: view.bounds.height)
    let p = NSPanel(
      contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
      defer: false)
    p.ignoresMouseEvents = true
    p.hidesOnDeactivate = false
    p.level = .floating
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = false
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    p.contentView = view
    p.alphaValue = 0
    p.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup { context in
      context.duration = 0.11
      p.animator().alphaValue = 1
    }
    Task { @MainActor [weak p] in
      try? await Task.sleep(for: .milliseconds(920))
      guard let p else { return }
      NSAnimationContext.runAnimationGroup(
        { context in
          context.duration = 0.13
          p.animator().alphaValue = 0
        },
        completionHandler: {
          Task { @MainActor in p.orderOut(nil) }
        })
    }
  }
}

enum ClipboardPaste {
  @MainActor static func paste(_ text: String) async throws {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    let pb = NSPasteboard.general
    let previous = pb.string(forType: .string)
    pb.clearContents()
    pb.setString(text, forType: .string)
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: true)
    down?.flags = .maskCommand
    let up = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false)
    up?.flags = .maskCommand
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
    try await Task.sleep(for: .milliseconds(90))
    if let previous {
      pb.clearContents()
      pb.setString(previous, forType: .string)
    }
  }
}

enum ReflexEngine {
  @MainActor static func click(at point: CGPoint) {
    let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
  }

  @MainActor static func run(
    mode: String, roi: CGRect, count: Int, maxMs: Int, trigger: String, target: CaptureTarget
  ) async throws -> Packet {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    let (displayID, filter) = try await Snapshot.displayFilter(for: target.displayID)
    let bounds = CGDisplayBounds(displayID)
    let rx = bounds.minX + bounds.width * max(0, min(1000, roi.minX)) / 1000
    let ry = bounds.minY + bounds.height * max(0, min(1000, roi.minY)) / 1000
    let rw = max(16, min(bounds.width - (rx - bounds.minX), bounds.width * roi.width / 1000))
    let rh = max(16, min(bounds.height - (ry - bounds.minY), bounds.height * roi.height / 1000))
    let config = SCStreamConfiguration()
    config.sourceRect = CGRect(x: rx - bounds.minX, y: ry - bounds.minY, width: rw, height: rh)
    let sw = mode == "color_wait" ? 32 : min(320, Int(rw / 2))
    let sh = mode == "color_wait" ? 32 : min(220, Int(rh / 2))
    config.width = max(16, sw)
    config.height = max(16, sh)
    config.showsCursor = false
    config.capturesAudio = false

    let start = ProcessInfo.processInfo.systemUptime
    let deadline = start + Double(maxMs) / 1000.0
    var clicks = 0
    var latencies: [Int] = []
    var lastHit: CGPoint?
    var misses = 0
    let own = ProcessInfo.processInfo.processIdentifier

    if mode == "color_wait" {
      for _ in 0..<max(1, count) {
        try Task.checkCancellation()
        var triggered = false
        while ProcessInfo.processInfo.systemUptime < deadline {
          try Task.checkCancellation()
          if NSWorkspace.shared.frontmostApplication?.processIdentifier == own { break }
          let t0 = ProcessInfo.processInfo.systemUptime
          let img = try await SCScreenshotManager.captureImage(
            contentFilter: filter, configuration: config)
          if let avg = sampleAverageRGB(img) {
            let isGreen = avg.g > 150 && avg.g > avg.r + 35 && avg.g > avg.b + 25
            if isGreen {
              let pt = CGPoint(x: rx + rw / 2, y: ry + rh / 2)
              click(at: pt)
              let ms = Int((ProcessInfo.processInfo.systemUptime - t0) * 1000)
              latencies.append(ms)
              clicks += 1
              triggered = true
              break
            }
          }
          try await Task.sleep(for: .milliseconds(6))
        }
        if !triggered { break }
        try await Task.sleep(for: .milliseconds(160))
      }
      let avg = latencies.isEmpty ? 0 : latencies.reduce(0, +) / latencies.count
      return [
        "mode": mode, "clicks": clicks, "avg_ms": avg,
        "min_ms": latencies.min() ?? 0, "max_ms": latencies.max() ?? 0,
        "total_ms": Int((ProcessInfo.processInfo.systemUptime - start) * 1000),
      ]
    }

    // bullseye_track: fast high-contrast circular target detector inside game arena ROI
    while clicks < count && ProcessInfo.processInfo.systemUptime < deadline {
      try Task.checkCancellation()
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == own { break }
      let t0 = ProcessInfo.processInfo.systemUptime
      let img = try await SCScreenshotManager.captureImage(
        contentFilter: filter, configuration: config)
      if let norm = findBrightTargetCentroid(img) {
        let pt = CGPoint(x: rx + norm.x * rw, y: ry + norm.y * rh)
        if let prev = lastHit, hypot(pt.x - prev.x, pt.y - prev.y) < 14 {
          misses += 1
          if misses > 14 { break }
          try await Task.sleep(for: .milliseconds(10))
          continue
        }
        misses = 0
        click(at: pt)
        lastHit = pt
        clicks += 1
        latencies.append(Int((ProcessInfo.processInfo.systemUptime - t0) * 1000))
        try await Task.sleep(for: .milliseconds(14))
      } else {
        misses += 1
        if clicks > 0 && misses > 18 { break }
        if misses > 45 { break }
        try await Task.sleep(for: .milliseconds(12))
      }
    }
    let avg = latencies.isEmpty ? 0 : latencies.reduce(0, +) / latencies.count
    return [
      "mode": mode, "clicks": clicks, "avg_ms": avg,
      "min_ms": latencies.min() ?? 0, "max_ms": latencies.max() ?? 0,
      "total_ms": Int((ProcessInfo.processInfo.systemUptime - start) * 1000),
    ]
  }

  private static func sampleAverageRGB(_ cg: CGImage) -> (r: Int, g: Int, b: Int)? {
    let w = cg.width
    let h = cg.height
    guard w > 0, h > 0 else { return nil }
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    guard
      let ctx = CGContext(
        data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    var sr = 0
    var sg = 0
    var sb = 0
    let step = max(1, (w * h) / 64)
    var n = 0
    var i = 0
    while i < w * h {
      let o = i * 4
      sr += Int(buf[o])
      sg += Int(buf[o + 1])
      sb += Int(buf[o + 2])
      n += 1
      i += step
    }
    guard n > 0 else { return nil }
    return (sr / n, sg / n, sb / n)
  }

  private static func findBrightTargetCentroid(_ cg: CGImage) -> CGPoint? {
    let w = cg.width
    let h = cg.height
    guard w > 8, h > 8 else { return nil }
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    guard
      let ctx = CGContext(
        data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    // Estimate background color from outer border pixels
    var br = 0
    var bg = 0
    var bb = 0
    var bn = 0
    for x in stride(from: 2, to: w - 2, by: 4) {
      for y in [2, h - 3] {
        let o = (y * w + x) * 4
        br += Int(buf[o])
        bg += Int(buf[o + 1])
        bb += Int(buf[o + 2])
        bn += 1
      }
    }
    guard bn > 0 else { return nil }
    br /= bn
    bg /= bn
    bb /= bn
    // Find bright high-contrast pixels inside interior (skip top 14% header text area)
    let yMin = Int(Double(h) * 0.16)
    let yMax = Int(Double(h) * 0.94)
    let xMin = Int(Double(w) * 0.04)
    let xMax = Int(Double(w) * 0.96)
    var sx = 0.0
    var sy = 0.0
    var cnt = 0
    for y in yMin..<yMax {
      for x in xMin..<xMax {
        let o = (y * w + x) * 4
        let r = Int(buf[o])
        let g = Int(buf[o + 1])
        let b = Int(buf[o + 2])
        // Crisp white/light bullseye ring against colored background
        if r > 205 && g > 205 && b > 205 && (abs(r - br) + abs(g - bg) + abs(b - bb) > 120) {
          sx += Double(x)
          sy += Double(y)
          cnt += 1
        }
      }
    }
    // Require compact cluster (not full white page)
    let area = (yMax - yMin) * (xMax - xMin)
    guard cnt >= 18 && cnt < area / 4 else { return nil }
    return CGPoint(x: (sx / Double(cnt)) / Double(w), y: (sy / Double(cnt)) / Double(h))
  }
}

@MainActor final class CaptionOverlay {
  private var panel: NSPanel?
  private var fadeTask: Task<Void, Never>?
  private var currentText = ""

  func dismiss() {
    fadeTask?.cancel()
    fadeTask = nil
    panel?.orderOut(nil)
    panel = nil
    currentText = ""
  }

  func show(
    _ text: String, timingMs: Int? = nil, persistent: Bool = false, below topAnchorY: CGFloat? = nil
  ) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let screen = NSScreen.main ?? NSScreen.screens.first else {
      dismiss()
      return
    }
    currentText = trimmed
    fadeTask?.cancel()

    let area = screen.visibleFrame
    let maxW: CGFloat = min(460, area.width - 40)
    let display = String(trimmed.prefix(340))
    let suffix = timingMs.map { "  · \($0) ms" } ?? ""
    let full = display + suffix

    let p =
      panel
      ?? {
        let win = NSPanel(
          contentRect: CGRect(x: 0, y: 0, width: 320, height: 42),
          styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = true
        win.hidesOnDeactivate = false
        win.ignoresMouseEvents = true
        win.level = .floating
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        win.appearance = NSAppearance(named: .darkAqua)
        panel = win
        return win
      }()

    let label = NSTextField(wrappingLabelWithString: full)
    label.font = .systemFont(ofSize: 13.5, weight: .medium)
    label.textColor = .white
    label.maximumNumberOfLines = 4
    label.lineBreakMode = .byTruncatingTail
    label.preferredMaxLayoutWidth = maxW - 32
    let fitted = label.fittingSize
    let w = min(maxW, max(190, ceil(fitted.width) + 32))
    let h = min(110, max(36, ceil(fitted.height) + 18))

    let container = NSVisualEffectView(frame: CGRect(x: 0, y: 0, width: w, height: h))
    container.material = .hudWindow
    container.blendingMode = .behindWindow
    container.state = .active
    container.wantsLayer = true
    container.layer?.cornerRadius = 17
    container.layer?.masksToBounds = true
    container.layer?.borderWidth = 0.75
    container.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
    container.layer?.backgroundColor = NSColor(calibratedRed: 0.04, green: 0.07, blue: 0.13, alpha: 0.62).cgColor

    let accent = NSView(frame: CGRect(x: 10, y: 10, width: 3, height: h - 20))
    accent.wantsLayer = true
    accent.layer?.cornerRadius = 1.5
    accent.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.9).cgColor
    container.addSubview(accent)

    label.frame = CGRect(x: 20, y: 9, width: w - 30, height: h - 18)
    container.addSubview(label)
    p.contentView = container

    let yTop = topAnchorY ?? (area.maxY - 56)
    let frame = CGRect(
      x: round(area.midX - w / 2),
      y: round(max(area.minY + 18, yTop - h)),
      width: w,
      height: h)
    p.setFrame(frame, display: true)
    p.alphaValue = 1
    p.orderFrontRegardless()

    if !persistent {
      fadeTask = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(9))
        guard let self, !Task.isCancelled, let p = self.panel else { return }
        NSAnimationContext.runAnimationGroup(
          { ctx in
            ctx.duration = 0.35
            p.animator().alphaValue = 0
          },
          completionHandler: {
            Task { @MainActor in self.dismiss() }
          })
      }
    }
  }
}
