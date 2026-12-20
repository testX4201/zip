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
  var preview: NSImage { NSImage(data: jpeg)! }
  static func jpegData(_ cg: CGImage) throws -> Data {
    guard
      let data = NSBitmapImageRep(cgImage: cg).representation(
        using: .jpeg, properties: [.compressionFactor: 0.86])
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
    p.contentView = v
    NSRunningApplication(processIdentifier: target.pid)?.activate(options: [])
    p.orderFrontRegardless()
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
    p.orderFrontRegardless()
    panel = p
    timer = Task { @MainActor in
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { self.dismiss() }
    }
  }
}
