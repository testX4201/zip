import AVFoundation
import AppKit
import ApplicationServices
import CoreMedia
import CoreText
import CoreVideo
import ImageIO
import ScreenCaptureKit
import Speech
import SwiftUI
import VideoToolbox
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
enum PermissionIssue: Equatable {
  case screenRecording
  case accessibility
  var title: String {
    switch self {
    case .screenRecording: return "Screen Recording needed"
    case .accessibility: return "Accessibility needed"
    }
  }
  var tccService: String {
    switch self {
    case .screenRecording: return "ScreenCapture"
    case .accessibility: return "Accessibility"
    }
  }
  var settingsURL: URL? {
    switch self {
    case .screenRecording:
      return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
    case .accessibility:
      return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
    }
  }
}

enum Permissions {
  static var isTestBundle: Bool { Bundle.main.bundleIdentifier == "dev.zip.test" }
  static var hasScreenRecording: Bool { isTestBundle || CGPreflightScreenCaptureAccess() }
  static var hasAccessibility: Bool { isTestBundle || AXIsProcessTrusted() }
  static var buildToken: String {
    guard let url = Bundle.main.executableURL,
      let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    else { return Bundle.main.bundleIdentifier ?? "dev.zip.mac" }
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    let mtime = Int64(((attrs[.modificationDate] as? Date) ?? .distantPast).timeIntervalSince1970)
    return "\(mtime):\(size)"
  }
  static func openSettings(for issue: PermissionIssue) {
    guard !isTestBundle, let url = issue.settingsURL else { return }
    NSWorkspace.shared.open(url)
  }
  static func resetAndOpenSettings(for issue: PermissionIssue) {
    guard !isTestBundle else { return }
    let bundleID = Bundle.main.bundleIdentifier ?? "dev.zip.mac"
    let service = issue.tccService
    DispatchQueue.global(qos: .userInitiated).async {
      let proc = Process()
      proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
      proc.arguments = ["reset", service, bundleID]
      proc.standardOutput = Pipe()
      proc.standardError = Pipe()
      try? proc.run()
      proc.waitUntilExit()
      DispatchQueue.main.async {
        openSettings(for: issue)
      }
    }
  }
  @MainActor static func relaunchSelf() {
    guard !isTestBundle else { return }
    let appPath = Bundle.main.bundleURL.path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/bin/sh")
    proc.arguments = ["-c", "sleep 0.35 && /usr/bin/open -n \"$1\"", "_", appPath]
    try? proc.run()
    NSApp.terminate(nil)
  }
}

/// What macOS allows, kept up to date when Zip opens and after a refusal. Asking takes long
/// enough that doing it while drawing made every keystroke lag by 30 ms.
@MainActor final class Access: ObservableObject {
  static let shared = Access()
  @Published private(set) var screen = true
  @Published private(set) var control = true
  var missing: PermissionIssue? { !screen ? .screenRecording : !control ? .accessibility : nil }
  func refresh() {
    let now = (Permissions.hasScreenRecording, Permissions.hasAccessibility)
    if screen != now.0 { screen = now.0 }
    if control != now.1 { control = now.1 }
  }
}

enum SightError: Error, LocalizedError {
  case window, file, noText, noTarget, moved, denied, unsafe, unavailable, activation, screenRecording
  var errorDescription: String? {
    switch self {
    case .window: return "Choose one visible window again. Zip can’t read that window."
    case .file: return "Choose a readable PNG, HEIC or JPEG image."
    case .noText: return "No readable labels found. Try Ask, or enlarge the window first."
    case .noTarget: return "I couldn’t find a matching label. Try a more specific name."
    case .moved: return "This window moved or changed. Refresh it and point again."
    case .denied:
      return
        "Desktop clicks and typing need Accessibility access for this build of Zip. Click Reset & Open Settings, toggle Zip on, then try again."
    case .unsafe:
      return
        "Zip couldn’t verify a matching accessible button. Use the highlight to click it yourself."
    case .unavailable:
      return
        "On-device dictation is unavailable for this language. Try macOS Dictation or type instead."
    case .activation:
      return "Enable microphone and Speech Recognition access for Zip in System Settings."
    case .screenRecording:
      return
        "Screen Recording isn’t active for this build of Zip. Click Reset & Open Settings to clear the stale entry, toggle Zip on, then click Reopen Zip."
    }
  }
}
struct CaptureTarget {
  let filter: SCContentFilter?
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  var isDisplay: Bool = false
  var displayID: CGDirectDisplayID? = nil
  static func mainDisplayFallback(preferredPID: pid_t = 0) -> CaptureTarget {
    var displayID = CGMainDisplayID()
    if preferredPID > 0,
      let best = CaptureTarget.focusedWindowBounds(forPID: preferredPID)
        ?? (CGWindowListCopyWindowInfo(
          [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]).flatMap({
          CaptureTarget.selectPageWindow(forPID: preferredPID, from: $0)
        })
    {
      let center = CGPoint(x: best.midX, y: best.midY)
      var count: UInt32 = 0
      var found: CGDirectDisplayID = 0
      if CGGetDisplaysWithPoint(center, 1, &found, &count) == .success && count > 0 {
        displayID = found
      }
    }
    let bounds = CGDisplayBounds(displayID)
    return CaptureTarget(
      filter: nil, id: 0, pid: preferredPID, bounds: bounds,
      isDisplay: true, displayID: displayID)
  }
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
  var rawImage: CGImage? = nil
  var preview: NSImage { NSImage(data: jpeg)! }
  static func jpegData(_ cg: CGImage, quality: CGFloat = 0.86) throws -> Data {
    guard
      let data = NSBitmapImageRep(cgImage: cg).representation(
        using: .jpeg, properties: [.compressionFactor: quality])
    else { throw SightError.file }
    return data
  }
  /// Draws an unobtrusive global 0..1000 coordinate ruler & hairline grid on a copy of `cg`
  /// (never mutating rawImage used for OCR). Works for both full-screen captures (`roi == nil`)
  /// and zoomed ROI crops (`roi = global 0..1000 CGRect`), always labeling GLOBAL coordinates.
  static func withCoordinateGrid(_ cg: CGImage, roi: CGRect? = nil) -> CGImage {
    let w = cg.width, h = cg.height
    guard w >= 64, h >= 64,
      let ctx = CGContext(
        data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return cg }
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)

    let rx = roi.map { max(0.0, min(1000.0, Double($0.minX))) } ?? 0.0
    let ry = roi.map { max(0.0, min(1000.0, Double($0.minY))) } ?? 0.0
    let rw = roi.map { max(1.0, min(1000.0 - rx, Double($0.width))) } ?? 1000.0
    let rh = roi.map { max(1.0, min(1000.0 - ry, Double($0.height))) } ?? 1000.0

    func niceStep(_ span: Double) -> Int {
      if span <= 35 { return 5 }
      if span <= 85 { return 10 }
      if span <= 170 { return 20 }
      if span <= 280 { return 25 }
      if span <= 560 { return 50 }
      return 100
    }
    let stepX = roi == nil ? 100 : niceStep(rw)
    let stepY = roi == nil ? 100 : niceStep(rh)
    let lineAlpha: CGFloat = roi == nil ? 0.22 : 0.30
    let fontSize: CGFloat = max(10, min(13, CGFloat(min(w, h)) / 68.0))
    let ink: [NSAttributedString.Key: Any] = [
      .font: NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .bold),
      .foregroundColor: NSColor(calibratedRed: 1.0, green: 0.92, blue: 0.15, alpha: 0.98),
      .backgroundColor: NSColor.black.withAlphaComponent(0.74),
    ]
    let lineColor = NSColor(calibratedRed: 0.0, green: 0.94, blue: 1.0, alpha: lineAlpha).cgColor
    let tickColor = NSColor(calibratedRed: 1.0, green: 0.92, blue: 0.15, alpha: 0.55).cgColor
    let lineW: CGFloat = max(1, (CGFloat(w) / 1400.0).rounded())

    // Minor edge ticks at half-step on full-screen captures
    if roi == nil {
      ctx.setFillColor(tickColor)
      for t in stride(from: 50, to: 1000, by: 100) {
        let px = CGFloat(Double(t) / 1000.0) * CGFloat(w)
        ctx.fill(CGRect(x: px, y: CGFloat(h) - 8, width: lineW, height: 8))
        ctx.fill(CGRect(x: px, y: 0, width: lineW, height: 8))
        let py = CGFloat(h) * (1.0 - CGFloat(Double(t) / 1000.0))
        ctx.fill(CGRect(x: 0, y: py, width: 8, height: lineW))
        ctx.fill(CGRect(x: CGFloat(w) - 8, y: py, width: 8, height: lineW))
      }
    }

    let firstX = (Int(floor(rx / Double(stepX))) + 1) * stepX
    var gx = firstX
    while Double(gx) < rx + rw - 0.5 {
      let frac = (Double(gx) - rx) / rw
      let px = CGFloat(frac) * CGFloat(w)
      ctx.setFillColor(lineColor)
      ctx.fill(CGRect(x: px, y: 0, width: lineW, height: CGFloat(h)))
      let lbl = ("x\(gx)" as NSString)
      let sz = lbl.size(withAttributes: ink)
      let lx = max(2, min(CGFloat(w) - sz.width - 2, px + 2))
      lbl.draw(at: CGPoint(x: lx, y: CGFloat(h) - sz.height - 1), withAttributes: ink)
      lbl.draw(at: CGPoint(x: lx, y: 1), withAttributes: ink)
      gx += stepX
    }

    let firstY = (Int(floor(ry / Double(stepY))) + 1) * stepY
    var gy = firstY
    while Double(gy) < ry + rh - 0.5 {
      let frac = (Double(gy) - ry) / rh
      let py = CGFloat(h) * (1.0 - CGFloat(frac))
      ctx.setFillColor(lineColor)
      ctx.fill(CGRect(x: 0, y: py, width: CGFloat(w), height: lineW))
      let lbl = ("y\(gy)" as NSString)
      let sz = lbl.size(withAttributes: ink)
      let ly = max(sz.height + 2, min(CGFloat(h) - sz.height * 2 - 2, py - sz.height / 2))
      lbl.draw(at: CGPoint(x: 2, y: ly), withAttributes: ink)
      lbl.draw(at: CGPoint(x: CGFloat(w) - sz.width - 2, y: ly), withAttributes: ink)
      gy += stepY
    }
    return ctx.makeImage() ?? cg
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
      app.processID != ProcessInfo.processInfo.processIdentifier,
      !PrivacyShield.isSensitiveApp(bundleID: app.bundleIdentifier, name: app.applicationName)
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
    let captured = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    let secureRects = PrivacyShield.secureFieldRects(
      pid: app.processID, displayBounds: target.bounds)
    let image = PrivacyShield.maskRects(
      secureRects, on: captured, displayBounds: target.bounds, roi: nil)
    let aligned =
      abs(area.width - target.bounds.width) < 3 && abs(area.height - target.bounds.height) < 3
    return Snapshot(
      name: app.applicationName, jpeg: try jpegData(image), source: aligned ? target : nil)
  }
  @MainActor static func captureFrontWindow(pid: pid_t) async -> Snapshot? {
    if let deniedAt = screenCaptureDeniedAt, ProcessInfo.processInfo.systemUptime - deniedAt < 60 {
      return nil
    }
    if let running = NSRunningApplication(processIdentifier: pid),
      PrivacyShield.isSensitiveApp(
        bundleID: running.bundleIdentifier ?? "", name: running.localizedName ?? "")
    {
      return nil
    }
    guard CGPreflightScreenCaptureAccess(), pid != ProcessInfo.processInfo.processIdentifier,
      let content = try? await SCShareableContent.excludingDesktopWindows(
        true, onScreenWindowsOnly: true),
      let rows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    let focusedBounds = CaptureTarget.focusedWindowBounds(forPID: pid)
    var candidates: [(win: SCWindow, isFocused: Bool, area: CGFloat)] = []
    for row in rows {
      let owner = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
      guard owner == pid,
        (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
        (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0.01,
        let box = row[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: box), rect.width >= 120, rect.height >= 80,
        let widNum = row[kCGWindowNumber as String] as? NSNumber,
        let matched = content.windows.first(where: { $0.windowID == CGWindowID(widNum.uint32Value) })
      else { continue }
      let isFocused =
        focusedBounds.map {
          abs($0.minX - rect.minX) <= 3 && abs($0.width - rect.width) <= 3
            && abs($0.maxY - rect.maxY) <= 3
        } ?? false
      candidates.append((matched, isFocused, rect.width * rect.height))
    }
    candidates.sort { a, b in
      if a.isFocused != b.isFocused { return a.isFocused }
      return a.area > b.area
    }
    for candidate in candidates {
      let filter = SCContentFilter(desktopIndependentWindow: candidate.win)
      if let shot = try? await Snapshot.take(filter) {
        return Snapshot(
          name: shot.name, jpeg: shot.jpeg, source: shot.source, autoCaptured: true)
      }
    }
    return nil
  }
  @MainActor private static var cachedDisplay:
    (id: CGDirectDisplayID, filter: SCContentFilter, at: Double, sensitivePIDs: Set<pid_t>)?
  @MainActor private static var screenCaptureDeniedAt: Double?
  @MainActor static func resetScreenCaptureBackoff() {
    screenCaptureDeniedAt = nil
  }
  @MainActor static func ensureScreenRecordingAccess(interactive: Bool = true) throws {
    if Permissions.isTestBundle { return }
    if CGPreflightScreenCaptureAccess() {
      screenCaptureDeniedAt = nil
      return
    }
    if !interactive {
      throw SightError.screenRecording
    }
    if let deniedAt = screenCaptureDeniedAt, ProcessInfo.processInfo.systemUptime - deniedAt < 60 {
      throw SightError.screenRecording
    }
    let build = Permissions.buildToken
    if ZipPreferences.store.string(forKey: "dev.zip.promptedScreenBuild") != build {
      ZipPreferences.store.set(build, forKey: "dev.zip.promptedScreenBuild")
      _ = CGRequestScreenCaptureAccess()
    }
    screenCaptureDeniedAt = ProcessInfo.processInfo.systemUptime
    throw SightError.screenRecording
  }
  @MainActor static func displayFilter(
    for wanted: CGDirectDisplayID?, interactive: Bool = true
  ) async throws -> (
    CGDirectDisplayID, SCContentFilter
  ) {
    try ensureScreenRecordingAccess(interactive: interactive)
    let now = ProcessInfo.processInfo.systemUptime
    let activeSensitive = PrivacyShield.activeSensitivePIDs()
    if let cached = cachedDisplay, now - cached.at < 15,
      cached.sensitivePIDs == activeSensitive,
      wanted == nil || cached.id == wanted
    {
      return (cached.id, cached.filter)
    }
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: true)
      screenCaptureDeniedAt = nil
    } catch {
      screenCaptureDeniedAt = now
      throw SightError.screenRecording
    }
    guard
      let display = content.displays.first(where: { $0.displayID == wanted })
        ?? content.displays.first
    else { throw SightError.window }
    let ownPID = ProcessInfo.processInfo.processIdentifier
    let excluded = content.applications.filter {
      $0.processID == ownPID
        || PrivacyShield.sensitiveBundleIDs.contains($0.bundleIdentifier)
        || PrivacyShield.isSensitiveApp(bundleID: $0.bundleIdentifier, name: $0.applicationName)
    }
    let filter = SCContentFilter(
      display: display, excludingApplications: excluded, exceptingWindows: [])
    cachedDisplay = (display.displayID, filter, now, activeSensitive)
    return (display.displayID, filter)
  }
  @MainActor static func captureDisplay(
    maxDim: CGFloat = 1440, quality: CGFloat = 0.78, roi: CGRect? = nil, interactive: Bool = true,
    displayID pinnedDisplayID: CGDirectDisplayID? = nil, preferredPID: pid_t? = nil,
    grid: Bool = false
  ) async throws -> Snapshot {
    let mainID =
      NSScreen.main?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
      as? CGDirectDisplayID
    let rows =
      CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    var wanted: CGDirectDisplayID? = pinnedDisplayID
    if wanted == nil, let pref = preferredPID, pref > 0,
      let best = CaptureTarget.focusedWindowBounds(forPID: pref)
        ?? rows.flatMap({ CaptureTarget.selectPageWindow(forPID: pref, from: $0) })
    {
      let center = CGPoint(x: best.midX, y: best.midY)
      wanted = NSScreen.screens.compactMap {
        $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
      }.first { CGDisplayBounds($0).contains(center) }
    }
    if wanted == nil {
      let mouse = NSEvent.mouseLocation
      wanted =
        NSScreen.screens.first(where: { $0.frame.contains(mouse) })?.deviceDescription[
          NSDeviceDescriptionKey("NSScreenNumber")
        ] as? CGDirectDisplayID ?? mainID
    }
    let (displayID, filter) = try await displayFilter(for: wanted, interactive: interactive)
    let displayRect = CGDisplayBounds(displayID)
    var frontPID: pid_t = preferredPID ?? 0
    if let rows {
      for row in rows {
        guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
          (row[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0.01,
          let owner = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
          owner != ProcessInfo.processInfo.processIdentifier,
          let box = row[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: box), rect.width >= 120, rect.height >= 80,
          displayRect.intersects(rect)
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
      config.scalesToFit = true
      let scale = min(maxDim / max(sw, sh), CGFloat(filter.pointPixelScale))
      config.width = max(160, Int(sw * scale))
      config.height = max(100, Int(sh * scale))
    } else {
      let aspect = max(area.width, area.height) / max(1, min(area.width, area.height))
      let effMaxDim = aspect > 2.2 ? max(maxDim, 2048) : maxDim
      let scale = min(effMaxDim / max(area.width, area.height), CGFloat(filter.pointPixelScale))
      config.width = max(16, Int(area.width * scale))
      config.height = max(16, Int(area.height * scale))
    }
    config.showsCursor = false
    config.capturesAudio = false
    let capturedImage: CGImage
    if roi == nil,
      let ringImage = ScreenWatch.shared.latestFrame(forDisplay: displayID, maxAgeMs: 140),
      ringImage.width >= Int(Double(config.width) * 0.85),
      ringImage.width <= Int(Double(config.width) * 1.15)
    {
      capturedImage = ringImage
    } else {
      capturedImage = try await SCScreenshotManager.captureImage(
        contentFilter: filter, configuration: config)
    }
    let secureRects =
      frontPID > 0
      ? PrivacyShield.secureFieldRects(pid: frontPID, displayBounds: displayRect)
      : []
    let maskedImage = PrivacyShield.maskRects(
      secureRects, on: capturedImage, displayBounds: displayRect, roi: roi)
    let outImage = grid ? withCoordinateGrid(maskedImage, roi: roi) : maskedImage
    return Snapshot(
      name: "Whole screen", jpeg: try jpegData(outImage, quality: quality),
      source: CaptureTarget(
        filter: filter, id: 0, pid: frontPID, bounds: displayRect,
        isDisplay: true, displayID: displayID),
      autoCaptured: false, rawImage: maskedImage)
  }
  static let ocrQueue = DispatchQueue(label: "dev.zip.vision.ocr", qos: .userInitiated)
  static func read(_ cg: CGImage, fast: Bool = false, minHeight: Float = 0.003) throws -> [LabelBox] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = fast ? .fast : .accurate
    req.usesLanguageCorrection = false
    req.minimumTextHeight = minHeight
    try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    return try extractBoxes(req)
  }
  static func read(_ data: Data, fast: Bool = false, minHeight: Float = 0.003) throws -> [LabelBox] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = fast ? .fast : .accurate
    req.usesLanguageCorrection = false
    req.minimumTextHeight = minHeight
    try VNImageRequestHandler(data: data, options: [:]).perform([req])
    return try extractBoxes(req)
  }
  private static func extractBoxes(_ req: VNRecognizeTextRequest) throws -> [LabelBox] {
    var boxes: [LabelBox] = []
    for obs in req.results ?? [] {
      guard let top = obs.topCandidates(1).first, top.confidence > 0.25 else { continue }
      let r = obs.boundingBox
      let rect = CGRect(x: r.minX, y: 1 - r.maxY, width: r.width, height: r.height)
      let clean = PrivacyShield.redact(top.string)
      boxes.append(LabelBox(id: boxes.count + 1, text: String(clean.prefix(96)), rect: rect))
      if boxes.count >= 200 { break }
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

private final class ZipCursorView: NSView {
  static let tip = CGPoint(x: 50, y: 72)
  static let canvasSize = CGSize(width: 290, height: 114)
  private let arrowContainer = CALayer()
  private let penHalo = CAShapeLayer()
  private let pillLayer = CALayer()
  private let pillText = NSTextField(labelWithString: "Zip")
  private var lastDisplayText = ""

  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
  init() {
    super.init(frame: NSRect(origin: .zero, size: Self.canvasSize))
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor

    let t = Self.tip
    let haloSize: CGFloat = 16
    penHalo.frame = CGRect(
      x: t.x - haloSize / 2, y: t.y - haloSize / 2, width: haloSize, height: haloSize)
    penHalo.path = CGPath(
      ellipseIn: CGRect(x: 0, y: 0, width: haloSize, height: haloSize), transform: nil)
    penHalo.fillColor = NSColor.cyan.withAlphaComponent(0.32).cgColor
    penHalo.strokeColor = NSColor.cyan.cgColor
    penHalo.lineWidth = 2.0
    penHalo.shadowColor = NSColor.cyan.cgColor
    penHalo.shadowRadius = 8
    penHalo.shadowOpacity = 0.88
    penHalo.shadowOffset = .zero
    penHalo.opacity = 0
    layer?.addSublayer(penHalo)

    arrowContainer.frame = bounds
    arrowContainer.anchorPoint = CGPoint(x: t.x / bounds.width, y: t.y / bounds.height)
    arrowContainer.position = t
    let arrow = CAShapeLayer()
    let path = CGMutablePath()
    path.move(to: t)
    path.addLine(to: CGPoint(x: t.x, y: t.y - 23.5))
    path.addLine(to: CGPoint(x: t.x + 6.4, y: t.y - 17.0))
    path.addLine(to: CGPoint(x: t.x + 11.2, y: t.y - 25.0))
    path.addLine(to: CGPoint(x: t.x + 14.4, y: t.y - 23.2))
    path.addLine(to: CGPoint(x: t.x + 9.8, y: t.y - 15.6))
    path.addLine(to: CGPoint(x: t.x + 18.0, y: t.y - 15.2))
    path.closeSubpath()
    arrow.path = path
    arrow.fillColor = NSColor(calibratedRed: 0.10, green: 0.49, blue: 1.0, alpha: 1.0).cgColor
    arrow.strokeColor = NSColor.white.cgColor
    arrow.lineWidth = 2.2
    arrow.lineJoin = .round
    arrow.lineCap = .round
    arrow.shadowColor = NSColor.black.withAlphaComponent(0.65).cgColor
    arrow.shadowRadius = 5
    arrow.shadowOpacity = 0.7
    arrow.shadowOffset = CGSize(width: 0, height: -2)
    arrowContainer.addSublayer(arrow)
    layer?.addSublayer(arrowContainer)

    pillLayer.cornerRadius = 11
    pillLayer.backgroundColor =
      NSColor(calibratedRed: 0.06, green: 0.39, blue: 0.96, alpha: 0.94).cgColor
    pillLayer.borderWidth = 1.0
    pillLayer.borderColor = NSColor.white.withAlphaComponent(0.38).cgColor
    pillLayer.shadowColor = NSColor.black.cgColor
    pillLayer.shadowRadius = 7
    pillLayer.shadowOpacity = 0.38
    pillLayer.shadowOffset = CGSize(width: 0, height: -2)
    layer?.addSublayer(pillLayer)

    pillText.font = .systemFont(ofSize: 11, weight: .semibold)
    pillText.textColor = .white
    pillText.lineBreakMode = .byTruncatingTail
    pillText.alignment = .left
    addSubview(pillText)
    updateLabel(nil)
  }

  func updateLabel(_ raw: String?, preserveIfNil: Bool = false) {
    if preserveIfNil && (raw == nil || raw!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      && !lastDisplayText.isEmpty
    {
      return
    }
    let cleaned = (raw ?? "")
      .components(separatedBy: .whitespacesAndNewlines)
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    let display: String
    if cleaned.isEmpty || cleaned.lowercased() == "working" || cleaned.lowercased() == "working…" {
      display = "Zip"
    } else {
      display = "Zip · " + String(cleaned.prefix(26))
    }
    if display == lastDisplayText { return }
    lastDisplayText = display
    pillText.stringValue = display
    let measured = (display as NSString).size(withAttributes: [
      .font: NSFont.systemFont(ofSize: 11, weight: .semibold)
    ])
    let pillW = min(218, max(44, ceil(measured.width) + 26))
    let pillFrame = CGRect(x: 68, y: 28, width: pillW, height: 22)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    pillLayer.frame = pillFrame
    CATransaction.commit()
    pillText.frame = CGRect(
      x: pillFrame.minX + 10, y: pillFrame.minY + 3.5, width: pillW - 16, height: 15)
  }

  func setPenDown(_ active: Bool) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    penHalo.opacity = active ? 1.0 : 0.0
    CATransaction.commit()
  }

  func ripple(strong: Bool = true) {
    let t = Self.tip
    for i in 0..<(strong ? 2 : 1) {
      let ring = CAShapeLayer()
      let base: CGFloat = i == 0 ? 28 : 16
      ring.frame = CGRect(x: t.x - base / 2, y: t.y - base / 2, width: base, height: base)
      ring.path = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: base, height: base), transform: nil)
      ring.fillColor =
        NSColor(calibratedRed: 0.14, green: 0.56, blue: 1.0, alpha: i == 0 ? 0.20 : 0.34).cgColor
      ring.strokeColor = (i == 0 ? NSColor(calibratedRed: 0.22, green: 0.64, blue: 1.0, alpha: 1) : NSColor.white).cgColor
      ring.lineWidth = i == 0 ? 2.6 : 1.8
      layer?.insertSublayer(ring, below: arrowContainer)

      let grow = CABasicAnimation(keyPath: "transform.scale")
      grow.fromValue = 0.28
      grow.toValue = strong ? (i == 0 ? 2.35 : 1.65) : 1.45
      grow.duration = strong ? 0.44 : 0.30
      grow.timingFunction = CAMediaTimingFunction(name: .easeOut)

      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = 0.98
      fade.toValue = 0.0
      fade.duration = strong ? 0.44 : 0.30
      fade.fillMode = .forwards
      fade.isRemovedOnCompletion = false

      CATransaction.begin()
      CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
      ring.add(grow, forKey: "zip.cursor.grow")
      ring.add(fade, forKey: "zip.cursor.fade")
      CATransaction.commit()
    }
    if strong {
      let tap = CAKeyframeAnimation(keyPath: "transform.scale")
      tap.values = [1.0, 0.80, 1.04, 1.0]
      tap.keyTimes = [0, 0.38, 0.76, 1.0]
      tap.duration = 0.18
      arrowContainer.add(tap, forKey: "zip.cursor.tap")
    }
  }
}

@MainActor final class ZipCursor {
  private var panel: NSPanel?
  private var cursorView: ZipCursorView?
  private var hideTimer: Task<Void, Never>?
  private var glideTask: Task<Void, Never>?
  private var isVisible = false
  private var sessionActive = false
  private var currentGlobal: CGPoint?

  private func origin(forGlobal point: CGPoint) -> NSPoint {
    let mainH = NSScreen.screens.first?.frame.height ?? 900
    return NSPoint(
      x: round(point.x - ZipCursorView.tip.x),
      y: round((mainH - point.y) - ZipCursorView.tip.y))
  }

  private func ensurePanel(at startPoint: CGPoint) -> (NSPanel, ZipCursorView) {
    if let panel, let cursorView { return (panel, cursorView) }
    let view = ZipCursorView()
    let rect = NSRect(origin: origin(forGlobal: startPoint), size: ZipCursorView.canvasSize)
    let p = NSPanel(
      contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
      defer: false)
    p.ignoresMouseEvents = true
    p.hidesOnDeactivate = false
    p.isReleasedWhenClosed = false
    p.level = .screenSaver
    p.isOpaque = false
    p.backgroundColor = .clear
    p.hasShadow = false
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    p.contentView = view
    p.alphaValue = 0
    self.panel = p
    self.cursorView = view
    return (p, view)
  }

  private func displayBounds(containing point: CGPoint) -> CGRect? {
    NSScreen.screens.compactMap {
      $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
    }.map { CGDisplayBounds($0) }.first { $0.contains(point) }
  }

  func beginSession(label: String? = nil, near target: CGPoint? = nil) {
    sessionActive = true
    hideTimer?.cancel()
    hideTimer = nil
    if let target, let existing = currentGlobal,
      let wantBounds = displayBounds(containing: target),
      !wantBounds.contains(existing)
    {
      currentGlobal = nil
    }
    wake(label: label, near: target)
  }

  func setStatus(_ label: String?) {
    guard isVisible else { return }
    cursorView?.updateLabel(label)
    panel?.orderFrontRegardless()
  }

  func endSession() {
    sessionActive = false
    guard isVisible else { return }
    scheduleAutoHide(seconds: 0.65)
  }

  private func defaultStartPoint(near target: CGPoint? = nil) -> CGPoint {
    if let existing = currentGlobal { return existing }
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    if let target {
      let screenBounds = displayBounds(containing: target) ?? mainBounds
      return CGPoint(x: screenBounds.midX, y: screenBounds.minY + min(110, screenBounds.height * 0.14))
    }
    return CGPoint(x: mainBounds.midX, y: mainBounds.minY + min(110, mainBounds.height * 0.14))
  }

  func wake(label: String? = nil, near target: CGPoint? = nil) {
    guard Bundle.main.bundleIdentifier != "dev.zip.test" else { return }
    hideTimer?.cancel()
    hideTimer = nil
    let start = defaultStartPoint(near: target)
    let (p, v) = ensurePanel(at: start)
    v.updateLabel(label, preserveIfNil: true)
    if !isVisible {
      currentGlobal = start
      p.setFrameOrigin(origin(forGlobal: start))
      p.alphaValue = 0
      p.orderFrontRegardless()
      isVisible = true
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.14
        p.animator().alphaValue = 1
      }
    } else {
      currentGlobal = start
      p.setFrameOrigin(origin(forGlobal: start))
      p.orderFrontRegardless()
    }
    if !sessionActive { scheduleAutoHide(seconds: 6.0) }
  }

  func glide(
    toGlobal point: CGPoint, kind: String = "move", label: String? = nil, fast: Bool = false,
    penDown: Bool = false
  ) async {
    guard Bundle.main.bundleIdentifier != "dev.zip.test" else { return }
    hideTimer?.cancel()
    hideTimer = nil
    glideTask?.cancel()
    glideTask = nil

    let firstShow = !isVisible
    let startPoint = firstShow ? defaultStartPoint(near: point) : (currentGlobal ?? defaultStartPoint(near: point))
    let (p, v) = ensurePanel(at: startPoint)
    v.updateLabel(label, preserveIfNil: true)
    v.setPenDown(penDown)
    if firstShow {
      currentGlobal = startPoint
      p.setFrameOrigin(origin(forGlobal: startPoint))
      p.alphaValue = 1
      p.orderFrontRegardless()
      isVisible = true
    } else {
      p.alphaValue = 1
      p.orderFrontRegardless()
    }

    let dx = point.x - startPoint.x
    let dy = point.y - startPoint.y
    let dist = hypot(dx, dy)

    if dist >= 3.0 {
      let dur: Double = fast ? min(0.10, max(0.05, Double(dist) / 5200.0)) : min(0.19, max(0.09, Double(dist) / 3600.0))
      let steps = max(3, Int((dur * 60.0).rounded()))
      let stepNs = UInt64((dur / Double(steps)) * 1_000_000_000)
      let arcMag = fast ? min(10.0, dist * 0.03) : min(24.0, max(6.0, dist * 0.06))
      let nx = -dy / dist
      let ny = dx / dist
      let ctrl = CGPoint(
        x: (startPoint.x + point.x) * 0.5 + nx * arcMag,
        y: (startPoint.y + point.y) * 0.5 + ny * arcMag)
      for i in 1...steps {
        if Task.isCancelled { return }
        let rawT = Double(i) / Double(steps)
        let u = 1.0 - pow(1.0 - rawT, 3.0)
        let inv = 1.0 - u
        let pt = CGPoint(
          x: inv * inv * startPoint.x + 2 * inv * u * ctrl.x + u * u * point.x,
          y: inv * inv * startPoint.y + 2 * inv * u * ctrl.y + u * u * point.y)
        currentGlobal = pt
        p.setFrameOrigin(origin(forGlobal: pt))
        p.orderFrontRegardless()
        if i < steps { try? await Task.sleep(nanoseconds: stepNs) }
      }
    }
    guard !Task.isCancelled else { return }
    currentGlobal = point
    p.setFrameOrigin(origin(forGlobal: point))
    let lower = kind.lowercased()
    if lower.contains("click") || lower == "reflex" {
      v.ripple(strong: true)
    } else if lower == "type" || lower == "paste" || lower == "scroll" {
      v.ripple(strong: false)
    }
    if !sessionActive { scheduleAutoHide(seconds: fast ? 2.5 : 4.5) }
  }

  func move(
    toGlobal point: CGPoint, kind: String = "move", label: String? = nil, fast: Bool = false,
    continuous: Bool = false, penDown: Bool = false
  ) {
    guard Bundle.main.bundleIdentifier != "dev.zip.test" else { return }
    hideTimer?.cancel()
    hideTimer = nil
    glideTask?.cancel()
    glideTask = nil

    let firstShow = !isVisible
    let startPoint = firstShow ? defaultStartPoint(near: point) : (currentGlobal ?? defaultStartPoint(near: point))

    let (p, v) = ensurePanel(at: startPoint)
    v.updateLabel(label, preserveIfNil: true)
    v.setPenDown(penDown)
    if firstShow {
      currentGlobal = startPoint
      p.setFrameOrigin(origin(forGlobal: startPoint))
      p.alphaValue = 1
      p.orderFrontRegardless()
      isVisible = true
    } else {
      p.alphaValue = 1
      p.orderFrontRegardless()
    }

    let lower = kind.lowercased()
    let fireImpact = {
      if lower.contains("click") || lower == "reflex" {
        v.ripple(strong: true)
      } else if lower == "type" || lower == "paste" || lower == "scroll" {
        v.ripple(strong: false)
      }
    }

    let dx = point.x - startPoint.x
    let dy = point.y - startPoint.y
    let dist = hypot(dx, dy)

    if continuous || dist < 3.0 {
      currentGlobal = point
      p.setFrameOrigin(origin(forGlobal: point))
      if !continuous { fireImpact() }
      if !sessionActive { scheduleAutoHide(seconds: (fast || continuous) ? 2.5 : 4.5) }
      return
    }

    // True 60fps curved quadratic-Bezier glide (never drops/snaps frames like NSWindow.animator().setFrame)
    let dur: Double = fast ? 0.045 : min(0.20, max(0.10, Double(dist) / 3600.0))
    let steps = max(3, Int((dur * 60.0).rounded()))
    let stepNs = UInt64((dur / Double(steps)) * 1_000_000_000)
    // Gentle human arc perpendicular to travel vector
    let arcMag = fast ? 0.0 : min(26.0, max(6.0, dist * 0.06))
    let nx = dist > 0 ? (-dy / dist) : 0
    let ny = dist > 0 ? (dx / dist) : 0
    let ctrl = CGPoint(
      x: (startPoint.x + point.x) * 0.5 + nx * arcMag,
      y: (startPoint.y + point.y) * 0.5 + ny * arcMag)

    glideTask = Task { @MainActor [weak self] in
      guard let self else { return }
      for i in 1...steps {
        if Task.isCancelled { return }
        let rawT = Double(i) / Double(steps)
        let u = 1.0 - pow(1.0 - rawT, 3.0)  // smooth cubic ease-out
        let inv = 1.0 - u
        let gx = inv * inv * startPoint.x + 2 * inv * u * ctrl.x + u * u * point.x
        let gy = inv * inv * startPoint.y + 2 * inv * u * ctrl.y + u * u * point.y
        let pt = CGPoint(x: gx, y: gy)
        self.currentGlobal = pt
        p.setFrameOrigin(self.origin(forGlobal: pt))
        p.orderFrontRegardless()
        if i < steps { try? await Task.sleep(nanoseconds: stepNs) }
      }
      guard !Task.isCancelled else { return }
      self.currentGlobal = point
      p.setFrameOrigin(self.origin(forGlobal: point))
      fireImpact()
      if !self.sessionActive { self.scheduleAutoHide(seconds: fast ? 2.5 : 4.5) }
    }
  }

  func move(
    normalizedX x: Double, y: Double, source: CaptureTarget?, kind: String = "click",
    label: String? = nil, fast: Bool = false, continuous: Bool = false, penDown: Bool = false
  ) {
    guard let screen = NSScreen.screens.first else { return }
    let b = source?.bounds ?? CGRect(origin: .zero, size: screen.frame.size)
    let gx = b.minX + b.width * max(0, min(1000, x)) / 1000
    let gy = b.minY + b.height * max(0, min(1000, y)) / 1000
    move(
      toGlobal: CGPoint(x: gx, y: gy), kind: kind, label: label, fast: fast,
      continuous: continuous, penDown: penDown)
  }

  private func scheduleAutoHide(seconds: Double) {
    hideTimer?.cancel()
    hideTimer = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(Int(seconds * 1000)))
      guard !Task.isCancelled else { return }
      self?.hide()
    }
  }

  func hide() {
    sessionActive = false
    hideTimer?.cancel()
    hideTimer = nil
    glideTask?.cancel()
    glideTask = nil
    cursorView?.setPenDown(false)
    guard let p = panel, isVisible else { return }
    isVisible = false
    NSAnimationContext.runAnimationGroup(
      { ctx in
        ctx.duration = 0.20
        p.animator().alphaValue = 0
      },
      completionHandler: {
        Task { @MainActor in
          if !self.isVisible { p.orderOut(nil) }
        }
      })
  }
}

enum ZipSyntheticInput {
  static let marker: Int64 = 0x5A49_5021
  static func tag(_ event: CGEvent?) {
    event?.setIntegerValueField(.eventSourceUserData, value: marker)
  }
}

/// While the person types to Zip, its box has the keyboard. Real keys and clicks wait here, so they
/// can't end up in that box or take the keyboard away from it.
@MainActor enum InputGate {
  private(set) static var closed = false
  /// Goes up with each instruction, so a burst can tell that it is out of date.
  private(set) static var instructions = 0
  static func close() { closed = true }
  static func open(instruction: Bool = false) {
    if instruction { instructions += 1 }
    closed = false
  }
  /// False when a new instruction arrived since `mark` and the rest shouldn't happen.
  static func pass(_ mark: Int) async throws -> Bool {
    while closed { try await Task.sleep(for: .milliseconds(15)) }
    try Task.checkCancellation()
    return instructions == mark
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
    ZipSyntheticInput.tag(down)
    let up = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false)
    up?.flags = .maskCommand
    ZipSyntheticInput.tag(up)
    down?.post(tap: .cghidEventTap)
    try await Task.sleep(for: .milliseconds(10))
    up?.post(tap: .cghidEventTap)
    let waitMs = text.count > 200 ? 180 : 110
    try await Task.sleep(for: .milliseconds(waitMs))
    if let previous {
      pb.clearContents()
      pb.setString(previous, forType: .string)
    }
  }

  @MainActor static func pasteImageBase64(_ pngBase64: String) async throws {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    guard let data = Data(base64Encoded: pngBase64), let img = NSImage(data: data) else {
      throw Problem.malformed
    }
    let pb = NSPasteboard.general
    let previous = pb.string(forType: .string)
    pb.clearContents()
    pb.setData(data, forType: .png)
    if let tiff = img.tiffRepresentation {
      pb.setData(tiff, forType: .tiff)
    }
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: true)
    down?.flags = .maskCommand
    ZipSyntheticInput.tag(down)
    let up = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false)
    up?.flags = .maskCommand
    ZipSyntheticInput.tag(up)
    down?.post(tap: .cghidEventTap)
    try await Task.sleep(for: .milliseconds(12))
    up?.post(tap: .cghidEventTap)
    try await Task.sleep(for: .milliseconds(220))
    if let previous {
      pb.clearContents()
      pb.setString(previous, forType: .string)
    }
  }
}

/// Real physical macOS cursor & keyboard executor running directly inside the Accessibility-trusted
/// Zip.app main process so CGEvents never lose TCC trust across helper boundaries.
enum NativePointer {
  static func interpolateArc(from start: CGPoint, to end: CGPoint, steps: Int, curved: Bool)
    -> [CGPoint]
  {
    let n = max(1, steps)
    if n == 1 { return [end] }
    let dx = end.x - start.x
    let dy = end.y - start.y
    let dist = hypot(dx, dy)
    let arcMag = (curved && dist > 28) ? min(24.0, max(5.0, dist * 0.055)) : 0.0
    let nx = dist > 0 ? (-dy / dist) : 0
    let ny = dist > 0 ? (dx / dist) : 0
    let ctrl = CGPoint(
      x: (start.x + end.x) * 0.5 + nx * arcMag,
      y: (start.y + end.y) * 0.5 + ny * arcMag)
    var pts: [CGPoint] = []
    pts.reserveCapacity(n)
    for i in 1...n {
      let rawT = Double(i) / Double(n)
      let u = 1.0 - pow(1.0 - rawT, 3.0)
      let inv = 1.0 - u
      let gx = inv * inv * start.x + 2 * inv * u * ctrl.x + u * u * end.x
      let gy = inv * inv * start.y + 2 * inv * u * ctrl.y + u * u * end.y
      pts.append(CGPoint(x: gx.rounded(), y: gy.rounded()))
    }
    pts[n - 1] = CGPoint(x: end.x.rounded(), y: end.y.rounded())
    return pts
  }

  static func virtualKeyCode(for raw: String) -> CGKeyCode? {
    let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let map: [String: CGKeyCode] = [
      "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
      "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
      "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
      "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
      "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
      ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
      "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
      "command": 55, "cmd": 55, "meta": 55, "shift": 56, "option": 58, "alt": 58,
      "control": 59, "ctrl": 59,
      "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
      "f10": 109, "f12": 111, "home": 115, "pageup": 116, "page_up": 116,
      "forwarddelete": 117, "f4": 118, "end": 119, "f2": 120,
      "pagedown": 121, "page_down": 121, "f1": 122,
      "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
      "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126,
    ]
    return map[key]
  }

  static func modifierFlags(for list: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for raw in list {
      switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      case "cmd", "command", "meta", "super", "primary": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "option", "opt": flags.insert(.maskAlternate)
      case "ctrl", "control": flags.insert(.maskControl)
      default: break
      }
    }
    return flags
  }

  private static func parseChord(_ raw: String) -> (keyCode: CGKeyCode?, flags: CGEventFlags) {
    let parts = raw.split(separator: "+").map {
      String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }.filter { !$0.isEmpty }
    guard !parts.isEmpty else { return (nil, []) }
    if parts.count == 1 {
      return (virtualKeyCode(for: parts[0]), [])
    }
    let mods = Array(parts.dropLast())
    let main = parts.last ?? ""
    return (virtualKeyCode(for: main), modifierFlags(for: mods))
  }

  private static func clamp(_ pt: CGPoint, in bounds: CGRect) -> CGPoint {
    let x = max(bounds.minX, min(bounds.maxX - 1, pt.x.rounded()))
    let y = max(bounds.minY, min(bounds.maxY - 1, pt.y.rounded()))
    return CGPoint(x: x, y: y)
  }

  /// An exact screen position can be on another display than the one being captured. Squeezing it
  /// into that display would move the click.
  private static func clampToDisplay(_ pt: CGPoint, _ fallback: CGRect) -> CGPoint {
    if fallback.contains(pt) { return clamp(pt, in: fallback) }
    let home = CaptureTarget.displays().first { $0.bounds.contains(pt) }?.bounds
    return clamp(pt, in: home ?? fallback)
  }

  private static func resolvePoint(_ dict: Packet, bounds: CGRect, xKey: String = "x", yKey: String = "y")
    -> CGPoint?
  {
    if xKey == "x", yKey == "y",
      let sx = (dict["screen_x"] as? NSNumber)?.doubleValue,
      let sy = (dict["screen_y"] as? NSNumber)?.doubleValue
    {
      return clampToDisplay(CGPoint(x: sx, y: sy), bounds)
    }
    if xKey == "x2", yKey == "y2",
      let sx = (dict["screen_x2"] as? NSNumber)?.doubleValue,
      let sy = (dict["screen_y2"] as? NSNumber)?.doubleValue
    {
      return clampToDisplay(CGPoint(x: sx, y: sy), bounds)
    }
    if let nx = (dict[xKey] as? NSNumber)?.doubleValue,
      let ny = (dict[yKey] as? NSNumber)?.doubleValue
    {
      let gx = bounds.minX + bounds.width * max(0, min(1000, nx)) / 1000.0
      let gy = bounds.minY + bounds.height * max(0, min(1000, ny)) / 1000.0
      return clamp(CGPoint(x: gx, y: gy), in: bounds)
    }
    return nil
  }

  static func resolvePoints(_ raw: Any?, bounds: CGRect) -> [CGPoint] {
    guard let list = raw as? [Any] else { return [] }
    var out: [CGPoint] = []
    out.reserveCapacity(list.count)
    for item in list {
      if let dict = item as? Packet, let pt = resolvePoint(dict, bounds: bounds) {
        out.append(pt)
      } else if let pair = item as? [Any], pair.count >= 2,
        let nx = (pair[0] as? NSNumber)?.doubleValue,
        let ny = (pair[1] as? NSNumber)?.doubleValue
      {
        let gx = bounds.minX + bounds.width * max(0, min(1000, nx)) / 1000.0
        let gy = bounds.minY + bounds.height * max(0, min(1000, ny)) / 1000.0
        out.append(clamp(CGPoint(x: gx, y: gy), in: bounds))
      }
    }
    return out
  }

  @MainActor private static var heldButton: String?
  @MainActor private static var heldPoint: CGPoint?
  @MainActor private static var savedBeforeHold: CGPoint?

  static func restorePhysicalCursor(to saved: CGPoint) {
    CGWarpMouseCursorPosition(saved)
    CGAssociateMouseAndMouseCursorPosition(1)
  }

  @MainActor static func releaseHeldButtons(cursor: ZipCursor) {
    guard let btn = heldButton else { return }
    heldButton = nil
    let spec = mouseButtonSpec(btn)
    let pt = heldPoint ?? currentCursor()
    heldPoint = nil
    let saved = savedBeforeHold
    savedBeforeHold = nil
    let src = CGEventSource(stateID: .hidSystemState)
    src?.localEventsSuppressionInterval = 0.0
    postMouse(src: src, type: spec.up, at: pt, button: spec.button, clickState: 1)
    if let saved { restorePhysicalCursor(to: saved) }
    cursor.move(toGlobal: pt, kind: "move", label: nil, fast: true, continuous: true, penDown: false)
  }

  private static func currentCursor() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
  }

  private static func postMouse(
    src: CGEventSource?, type: CGEventType, at pt: CGPoint, button: CGMouseButton,
    flags: CGEventFlags = [], clickState: Int64 = 0, delta: CGPoint? = nil,
    eventNumber: Int64 = 0, tap: CGEventTapLocation = .cghidEventTap
  ) {
    guard let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: button)
    else { return }
    if !flags.isEmpty { ev.flags = flags }
    if clickState > 0 { ev.setIntegerValueField(.mouseEventClickState, value: clickState) }
    if eventNumber > 0 { ev.setIntegerValueField(.mouseEventNumber, value: eventNumber) }
    if let d = delta {
      ev.setIntegerValueField(.mouseEventDeltaX, value: Int64(d.x.rounded()))
      ev.setIntegerValueField(.mouseEventDeltaY, value: Int64(d.y.rounded()))
    }
    ZipSyntheticInput.tag(ev)
    ev.post(tap: tap)
  }

  /// Private WindowServer fields (ported from Freefall's EventPoster.swift) so split-window/pid events carry the exact window ID.
  static let windowUnderPointerField = CGEventField(rawValue: 91)!
  static let windowThatCanHandleField = CGEventField(rawValue: 92)!

  static func targetWindowID(pid: pid_t, at p: CGPoint) -> CGWindowID? {
    guard pid > 0,
      let info = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    var fallback: CGWindowID?
    for w in info {
      guard (w[kCGWindowOwnerPID as String] as? pid_t) == pid,
        (w[kCGWindowLayer as String] as? Int) == 0,
        let id = w[kCGWindowNumber as String] as? CGWindowID,
        let b = w[kCGWindowBounds as String] as? [String: CGFloat]
      else { continue }
      let r = CGRect(
        x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
      if r.contains(p) { return id }
      if fallback == nil { fallback = id }
    }
    return fallback
  }

  /// Session chords that lock, log out, or force-quit macOS even when posted to one app (ported from Freefall's Executor.swift).
  static func isRefusedSessionChord(keyCode: CGKeyCode, flags: CGEventFlags) -> Bool {
    let hasCmd = flags.contains(.maskCommand)
    let hasCtrl = flags.contains(.maskControl)
    let hasOpt = flags.contains(.maskAlternate)
    let hasShift = flags.contains(.maskShift)
    if keyCode == 12 && hasCmd && (hasCtrl || hasShift) { return true }
    if keyCode == 53 && hasCmd && hasOpt { return true }
    return false
  }

  private static let genericControlWords: Set<String> = [
    "the", "a", "an", "on", "in", "at", "to", "of", "for", "from", "by", "with", "and", "or",
    "button", "click", "link", "icon", "press", "tap", "select", "choose", "open",
    "field", "tab", "menu", "item", "control", "this", "that", "here", "there",
  ]

  private static let controlWordSynonyms: [String: Set<String>] = [
    "close": ["x", "dismiss"],
    "x": ["close", "dismiss"],
    "dismiss": ["close", "x"],
    "trash": ["delete", "remove", "bin"],
    "bin": ["delete", "remove", "trash"],
    "delete": ["trash", "bin", "remove"],
    "remove": ["delete", "trash", "bin"],
    "settings": ["preferences", "options", "gear"],
    "preferences": ["settings", "options", "gear"],
    "plus": ["add", "new", "create"],
    "add": ["plus", "new", "create"],
    "search": ["find", "magnifier"],
    "find": ["search", "magnifier"],
  ]

  private static func meaningfulLabelTokens(_ raw: String) -> (tokens: Set<String>, compact: String) {
    let low = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !low.isEmpty else { return ([], "") }
    let parts = low
      .split(whereSeparator: { !($0.isLetter || $0.isNumber) })
      .map(String.init)
      .filter { !$0.isEmpty && !genericControlWords.contains($0) }
    var tokens = Set(parts)
    for chunk in low.split(whereSeparator: \.isWhitespace) where chunk.contains("-") {
      let joined = chunk.filter { $0.isLetter || $0.isNumber }
      if joined.count >= 3 && !genericControlWords.contains(joined) {
        tokens.insert(joined)
      }
    }
    return (tokens, parts.joined())
  }

  /// Returns true ONLY when both `expected` and `actual` are clear, non-generic control labels
  /// sharing zero meaningful word, synonym, or substring overlap (e.g., "Save" vs "Delete").
  static func labelsConflict(expected: String, actual: String) -> Bool {
    let exp = meaningfulLabelTokens(expected)
    let act = meaningfulLabelTokens(actual)
    guard !exp.tokens.isEmpty, !act.tokens.isEmpty else { return false }
    if !exp.compact.isEmpty && !act.compact.isEmpty && min(exp.compact.count, act.compact.count) >= 3
    {
      if exp.compact.contains(act.compact) || act.compact.contains(exp.compact) {
        return false
      }
    }
    for w in exp.tokens {
      let expanded = controlWordSynonyms[w]?.union([w]) ?? [w]
      for h in act.tokens {
        if expanded.contains(h) { return false }
        if min(w.count, h.count) >= 3 && (w.contains(h) || h.contains(w)) {
          return false
        }
      }
    }
    return true
  }

  /// Native AX-first single press for pure AppKit buttons/tabs/checkboxes (zero physical pointer movement).
  /// Skips AXWebArea so web & cross-origin widgets still receive genuine OS pointer events.
  static func tryNativeAXPress(pid: pid_t, at pt: CGPoint) -> Bool {
    guard pid > 0, AXIsProcessTrusted() else { return false }
    let app = AXUIElementCreateApplication(pid)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(pt.x), Float(pt.y), &hit) == .success,
      let el = hit
    else { return false }
    let pressRoles: Set<String> = [
      "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem",
      "AXMenuButton", "AXPopUpButton", "AXDisclosureTriangle", "AXTab",
    ]
    var cur: AXUIElement? = el
    for _ in 0..<4 {
      guard let node = cur else { break }
      var roleRef: CFTypeRef?
      let role =
        AXUIElementCopyAttributeValue(node, kAXRoleAttribute as CFString, &roleRef) == .success
        ? (roleRef as? String ?? "") : ""
      if role == "AXWebArea" { return false }
      if pressRoles.contains(role) {
        var actionsRef: CFArray?
        if AXUIElementCopyActionNames(node, &actionsRef) == .success,
          let actions = actionsRef as? [String], actions.contains(kAXPressAction as String)
        {
          return AXUIElementPerformAction(node, kAXPressAction as CFString) == .success
        }
      }
      var parentRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parentRef) == .success,
        let p = parentRef, CFGetTypeID(p) == AXUIElementGetTypeID()
      {
        cur = (p as! AXUIElement)
      } else {
        break
      }
    }
    return false
  }

  private static func mouseButtonSpec(_ name: String?) -> (
    button: CGMouseButton, down: CGEventType, up: CGEventType, drag: CGEventType
  ) {
    switch (name ?? "left").lowercased() {
    case "right": return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
    case "middle", "center": return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
    default: return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
    }
  }

  @MainActor private static func activateAppIfNamed(_ appName: String?) async {
    guard let raw = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return
    }
    let lower = raw.lowercased()
    let bundleHints: [String: String] = [
      "google chrome": "com.google.Chrome",
      "chrome": "com.google.Chrome",
      "safari": "com.apple.Safari",
      "arc": "company.thebrowser.Browser",
      "brave browser": "com.brave.Browser",
      "brave": "com.brave.Browser",
      "microsoft edge": "com.microsoft.edgemac",
      "vivaldi": "com.vivaldi.Vivaldi",
    ]
    let targetBundle = bundleHints[lower]
    let running = NSWorkspace.shared.runningApplications.first { app in
      if let b = targetBundle, app.bundleIdentifier == b { return true }
      if app.bundleIdentifier?.lowercased() == lower { return true }
      if app.localizedName?.lowercased() == lower { return true }
      return false
    }
    guard let app = running, !app.isTerminated else { return }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { return }
    NSApp.yieldActivation(to: app)
    _ = app.activate(options: [])
    for _ in 0..<12 {
      try? await Task.sleep(for: .milliseconds(18))
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
        return
      }
    }
  }

  @MainActor private static func dragGlide(
    src: CGEventSource?, from start: CGPoint, to target: CGPoint, kind: String, label: String?,
    fast: Bool, curved: Bool, penDown: Bool, dragSpec: (CGMouseButton, CGEventType),
    flags: CGEventFlags, cursor: ZipCursor, source: CaptureTarget,
    eventNumber: Int64 = 0, tap: CGEventTapLocation = .cghidEventTap
  ) async throws {
    let dist = hypot(target.x - start.x, target.y - start.y)
    let dur = fast ? min(0.24, max(0.09, dist / 2800.0)) : min(0.40, max(0.13, dist / 2000.0))
    let steps = dist < 3.0 ? 1 : max(2, Int((dur * 60.0).rounded()))
    let stepMs = max(6, Int((dur * 1000.0 / Double(steps)).rounded()))
    let points = interpolateArc(from: start, to: target, steps: steps, curved: curved)
    var prev = start
    let own = ProcessInfo.processInfo.processIdentifier

    for (idx, pt) in points.enumerated() {
      try Task.checkCancellation()
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
        throw JobError("Paused · Zip was frontmost.")
      }
      let delta = CGPoint(x: pt.x - prev.x, y: pt.y - prev.y)
      postMouse(
        src: src, type: dragSpec.1, at: pt, button: dragSpec.0, flags: flags, delta: delta,
        eventNumber: eventNumber, tap: tap)
      cursor.move(
        toGlobal: pt, kind: kind, label: label, fast: true, continuous: true, penDown: penDown)
      prev = pt
      if idx + 1 < points.count {
        try await Task.sleep(for: .milliseconds(stepMs))
      }
    }
    try source.verify(["screen_x": target.x, "screen_y": target.y])
  }

  @MainActor static func performBatch(
    _ request: Packet, source: CaptureTarget, cursor: ZipCursor, enterHUD: ((CGRect?) -> Void)?
  ) async throws -> Packet {
    try Task.checkCancellation()
    guard AXIsProcessTrusted() else { throw SightError.denied }
    guard let steps = request["steps"] as? [Packet], !steps.isEmpty else {
      throw Problem.malformed
    }
    let bounds = source.bounds
    var allPoints: [CGPoint] = []
    for st in steps {
      if let p1 = resolvePoint(st, bounds: bounds) { allPoints.append(p1) }
      if let p2 = resolvePoint(st, bounds: bounds, xKey: "x2", yKey: "y2") { allPoints.append(p2) }
      allPoints.append(contentsOf: resolvePoints(st["points"], bounds: bounds))
      if let rawStrokes = st["strokes"] as? [Packet] {
        for s in rawStrokes {
          allPoints.append(contentsOf: resolvePoints(s["points"], bounds: bounds))
        }
      }
    }
    if !allPoints.isEmpty, let screen = NSScreen.screens.first {
      let minX = allPoints.map(\.x).min() ?? 0
      let maxX = allPoints.map(\.x).max() ?? 0
      let minY = allPoints.map(\.y).min() ?? 0
      let maxY = allPoints.map(\.y).max() ?? 0
      enterHUD?(
        CGRect(
          x: minX - 4, y: screen.frame.height - maxY - 4,
          width: max(8, maxX - minX + 8), height: max(8, maxY - minY + 8)))
    } else {
      enterHUD?(nil)
    }

    await activateAppIfNamed(request["app"] as? String)
    let own = ProcessInfo.processInfo.processIdentifier
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
      try await source.activateWindow(fast: true)
    }

    let savedCursor = currentCursor()
    let endsWithHover = steps.last(where: {
      let a = ($0["action"] as? String ?? "").lowercased()
      return a != "wait" && a != "sleep"
    }).map { ($0["action"] as? String ?? "").lowercased() == "move" } ?? false
    defer {
      releaseHeldButtons(cursor: cursor)
      if !endsWithHover { restorePhysicalCursor(to: savedCursor) }
    }

    let mark = InputGate.instructions
    let anchorPID = (request["anchor_pid"] as? NSNumber).map { pid_t($0.int32Value) }
    var expectedFrontPID: pid_t? = anchorPID ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
    if expectedFrontPID == own { expectedFrontPID = nil }
    let anchorFrame: CGRect? = (request["anchor_frame"] as? Packet).flatMap { f in
      guard let x = (f["x"] as? NSNumber)?.doubleValue,
        let y = (f["y"] as? NSNumber)?.doubleValue,
        let w = (f["width"] as? NSNumber)?.doubleValue,
        let h = (f["height"] as? NSNumber)?.doubleValue, w > 0, h > 0
      else { return nil }
      return CGRect(x: x, y: y, width: w, height: h)
    }
    var results: [Packet] = []
    results.reserveCapacity(steps.count)
    var prevAction = ""
    var prevWasFocusSwitch = false
    for (idx, rawStep) in steps.enumerated() {
      guard try await InputGate.pass(mark) else {
        return ["ok": true, "interrupted": true, "count": idx, "results": results]
      }
      if let anchorPID {
        let frontNow = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if frontNow != anchorPID && frontNow != own {
          return ["ok": false, "lock_lost": true, "count": idx, "results": results]
        }
        if (idx == 0 || prevAction == "wait"), let want = anchorFrame,
          let cur = CaptureTarget.focusedWindowBounds(forPID: anchorPID)
        {
          let same = abs(cur.minX - want.minX) <= 2 && abs(cur.width - want.width) <= 2
            && abs(cur.maxY - want.maxY) <= 2 && abs(cur.minY - want.minY) <= 180
          let childDialog = cur.width < want.width - 10 && cur.height < want.height - 10
            && (cur.width * cur.height) < (want.width * want.height * 0.65)
            && cur.minX >= want.minX - 4 && cur.minY >= want.minY - 4
            && cur.maxX <= want.maxX + 4 && cur.maxY <= want.maxY + 4
          if !same && !childDialog {
            return ["ok": false, "lock_lost": true, "count": idx, "results": results]
          }
        }
      }
      var step = rawStep
      if step["fast"] == nil { step["fast"] = true }
      let act = (step["action"] as? String ?? "click").lowercased()
      if anchorPID == nil && idx > 0 {
        let isKeyStep =
          act == "type" || act == "paste" || act == "press" || act == "key_hold"
          || act == "key_repeat"
        if prevWasFocusSwitch {
          let curPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
          if let curPID, curPID != own { expectedFrontPID = curPID }
        } else if isKeyStep, let expected = expectedFrontPID,
          let frontApp = NSWorkspace.shared.frontmostApplication,
          frontApp.processIdentifier != expected, frontApp.processIdentifier != own
        {
          return [
            "ok": false,
            "focus_stolen": true,
            "stolen_by": frontApp.localizedName ?? "another window",
            "count": idx,
            "results": results,
          ]
        }
      }
      if idx > 0 {
        // Brief settle when transitioning from a click to keyboard/paste so focus updates cleanly
        let wasMouse = prevAction.contains("click") || prevAction == "drag" || prevAction == "mouse_up"
        let isKey = act == "paste" || act == "type" || act == "press" || act == "key_hold" || act == "key_repeat"
        if wasMouse && isKey {
          try await Task.sleep(for: .milliseconds(12))
          if anchorPID == nil {
            let curPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
            if let curPID, curPID != own { expectedFrontPID = curPID }
          }
        } else if act != "wait" && prevAction != "wait" {
          try await Task.sleep(for: .milliseconds(4))
        }
      }
      let r = try await perform(
        step, source: source, cursor: cursor, enterHUD: nil,
        skipActivation: true, skipRestore: true, suppressHUD: true, burst: true)
      results.append(r)
      if r["focus_stolen"] as? Bool == true {
        return [
          "ok": false,
          "focus_stolen": true,
          "stolen_by": r["stolen_by"] as? String ?? "another window",
          "count": idx,
          "results": results,
        ]
      }
      if r["label_mismatch"] as? Bool == true {
        return [
          "ok": false,
          "label_mismatch": true,
          "expected": r["expected"] as? String ?? "",
          "actual": r["actual"] as? String ?? "",
          "actual_role": r["actual_role"] as? String ?? "",
          "action": r["action"] as? String ?? act,
          "count": idx,
          "results": results,
        ]
      }
      if r["interrupted"] as? Bool == true {
        return ["ok": true, "interrupted": true, "count": idx, "results": results]
      }
      prevAction = act
      if act == "wait" {
        // Keep previous focus-switch flag across wait so click -> wait -> type adopts clicked app
      } else if act.contains("click") || act == "drag" || act == "mouse_up" || act == "mouse_down"
        || act == "mouse_hold" || act == "draw"
      {
        prevWasFocusSwitch = true
      } else if act == "press" {
        let chordStr = (step["text"] as? String ?? step["key"] as? String ?? "").lowercased()
        let hasMod =
          chordStr.contains("cmd") || chordStr.contains("command") || chordStr.contains("ctrl")
          || chordStr.contains("control") || chordStr.contains("alt") || chordStr.contains("opt")
        prevWasFocusSwitch = hasMod
      } else {
        prevWasFocusSwitch = false
        if anchorPID == nil, expectedFrontPID == nil {
          let curPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
          if let curPID, curPID != own { expectedFrontPID = curPID }
        }
      }
    }
    return ["ok": true, "via": "cursor_batch", "count": steps.count, "results": results]
  }

  @MainActor static func perform(
    _ request: Packet, source: CaptureTarget, cursor: ZipCursor, enterHUD: ((CGRect?) -> Void)?,
    skipActivation: Bool = false, skipRestore: Bool = false, suppressHUD: Bool = false,
    burst: Bool = false
  ) async throws -> Packet {
    try Task.checkCancellation()
    guard AXIsProcessTrusted() else { throw SightError.denied }

    let action = (request["action"] as? String ?? "click").lowercased()
    let mark = InputGate.instructions
    guard try await InputGate.pass(mark) else {
      return ["ok": true, "interrupted": true, "action": action]
    }
    let label = request["label"] as? String
    let fast = request["fast"] as? Bool ?? false
    let mods = modifierFlags(for: request["modifiers"] as? [String] ?? [])
    let bounds = source.bounds
    let src = CGEventSource(stateID: .hidSystemState)
    src?.localEventsSuppressionInterval = 0.0

    if action == "wait" {
      let ms = max(1, min(10_000, (request["ms"] as? NSNumber)?.intValue ?? 100))
      try await Task.sleep(for: .milliseconds(ms))
      return ["ok": true, "via": "wait", "action": action, "ms": ms]
    }
    if action == "paste" {
      if !skipActivation {
        await activateAppIfNamed(request["app"] as? String)
        let own = ProcessInfo.processInfo.processIdentifier
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
          try await source.activateWindow(fast: true)
        }
      }
      let txt = request["text"] as? String ?? ""
      try await ClipboardPaste.paste(txt)
      return ["ok": true, "via": "clipboard", "action": action, "length": txt.count]
    }

    let primaryPoint = resolvePoint(request, bounds: bounds)
    var allPoints: [CGPoint] = primaryPoint.map { [$0] } ?? []
    if let p2 = resolvePoint(request, bounds: bounds, xKey: "x2", yKey: "y2") {
      allPoints.append(p2)
    }
    allPoints.append(contentsOf: resolvePoints(request["points"], bounds: bounds))
    if let rawStrokes = request["strokes"] as? [Packet] {
      for st in rawStrokes {
        allPoints.append(contentsOf: resolvePoints(st["points"], bounds: bounds))
      }
    }
    if !suppressHUD {
      if !allPoints.isEmpty, let screen = NSScreen.screens.first {
        let minX = allPoints.map(\.x).min() ?? 0
        let maxX = allPoints.map(\.x).max() ?? 0
        let minY = allPoints.map(\.y).min() ?? 0
        let maxY = allPoints.map(\.y).max() ?? 0
        let hudTarget = CGRect(
          x: minX - 4,
          y: screen.frame.height - maxY - 4,
          width: max(8, maxX - minX + 8),
          height: max(8, maxY - minY + 8))
        enterHUD?(hudTarget)
      } else {
        enterHUD?(nil)
      }
    }

    if !skipActivation {
      await activateAppIfNamed(request["app"] as? String)
      let own = ProcessInfo.processInfo.processIdentifier
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
        try await source.activateWindow(fast: true)
      }
    }

    switch action {
    case "move":
      guard let pt = primaryPoint else { throw Problem.malformed }
      try source.verify(["screen_x": pt.x, "screen_y": pt.y])
      if let b = heldButton {
        let s = mouseButtonSpec(b)
        let start = heldPoint ?? pt
        try await dragGlide(
          src: src, from: start, to: pt, kind: "drag", label: label, fast: fast, curved: false,
          penDown: true, dragSpec: (s.button, s.drag), flags: mods, cursor: cursor, source: source)
        heldPoint = pt
      } else {
        if burst {
          cursor.move(toGlobal: pt, kind: "move", label: label, fast: true)
        } else {
          await cursor.glide(toGlobal: pt, kind: "move", label: label, fast: fast, penDown: false)
        }
        // Warp + post a tiny 2px mouseMoved delta so Chromium/AppKit NSTrackingArea reliably
        // fires mouseenter & CSS :hover across displays, and leave the cursor hovering at `pt`.
        let prePt = CGPoint(x: max(bounds.minX, pt.x - 2), y: max(bounds.minY, pt.y - 2))
        CGWarpMouseCursorPosition(prePt)
        CGAssociateMouseAndMouseCursorPosition(1)
        postMouse(src: src, type: .mouseMoved, at: prePt, button: .left, flags: mods)
        try await Task.sleep(for: .milliseconds(burst ? 2 : 8))
        postMouse(
          src: src, type: .mouseMoved, at: pt, button: .left, flags: mods,
          delta: CGPoint(x: pt.x - prePt.x, y: pt.y - prePt.y))
        try await Task.sleep(for: .milliseconds(burst ? 2 : 16))
      }
      return ["ok": true, "via": "cursor", "action": action, "x": pt.x, "y": pt.y]

    case "click", "double_click", "right_click", "multi_click":
      let listPoints = resolvePoints(request["points"], bounds: bounds)
      let resolvedPoints: [CGPoint] =
        listPoints.isEmpty ? (primaryPoint.map { [$0] } ?? []) : listPoints
      guard !resolvedPoints.isEmpty else { throw Problem.malformed }
      let btnName =
        action == "right_click" ? "right" : (request["button"] as? String ?? "left")
      let spec = mouseButtonSpec(btnName)
      let clicks =
        action == "double_click"
        ? 2
        : max(
          1,
          min(
            20,
            (request["clicks"] as? NSNumber)?.intValue
              ?? (request["count"] as? NSNumber)?.intValue ?? 1))
      let intervalMs = max(25, min(500, (request["interval_ms"] as? NSNumber)?.intValue ?? 55))
      let verifyLabel = (request["verify_label"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      var lastPt = resolvedPoints[0]

      for (pIdx, pt) in resolvedPoints.enumerated() {
        try source.verify(["screen_x": pt.x, "screen_y": pt.y])
        if !verifyLabel.isEmpty,
          action == "click" || action == "double_click" || action == "right_click",
          let hit = WindowManager.axActionableLabel(at: pt),
          labelsConflict(expected: verifyLabel, actual: hit.label)
        {
          return [
            "ok": false,
            "label_mismatch": true,
            "expected": verifyLabel,
            "actual": hit.label,
            "actual_role": hit.role,
            "action": action,
          ]
        }
        if burst {
          cursor.move(toGlobal: pt, kind: action, label: label, fast: true)
        } else {
          await cursor.glide(
            toGlobal: pt, kind: action, label: label, fast: fast || pIdx > 0, penDown: false)
          try Task.checkCancellation()
          try source.verify(["screen_x": pt.x, "screen_y": pt.y])
        }
        let saved = skipRestore ? nil : currentCursor()
        defer { if let saved { restorePhysicalCursor(to: saved) } }
        postMouse(src: src, type: .mouseMoved, at: pt, button: spec.button, flags: mods)
        try await Task.sleep(for: .milliseconds(burst ? 3 : 6))
        for c in 1...clicks {
          try Task.checkCancellation()
          let clickState = Int64(action == "double_click" ? c : 1)
          postMouse(
            src: src, type: spec.down, at: pt, button: spec.button, flags: mods,
            clickState: clickState)
          try await Task.sleep(for: .milliseconds(burst ? 6 : 10))
          postMouse(
            src: src, type: spec.up, at: pt, button: spec.button, flags: mods,
            clickState: clickState)
          if c < clicks {
            try await Task.sleep(for: .milliseconds(intervalMs))
          }
        }
        try await Task.sleep(for: .milliseconds(burst ? 2 : 5))
        lastPt = pt
        if pIdx + 1 < resolvedPoints.count {
          try await Task.sleep(for: .milliseconds(intervalMs))
        }
      }
      return ["ok": true, "via": "cursor", "action": action, "x": lastPt.x, "y": lastPt.y]

    case "mouse_hold":
      guard let pt = primaryPoint else { throw Problem.malformed }
      let spec = mouseButtonSpec(request["button"] as? String)
      let durMs = max(50, min(8000, (request["duration_ms"] as? NSNumber)?.intValue ?? 600))
      try source.verify(["screen_x": pt.x, "screen_y": pt.y])
      await cursor.glide(toGlobal: pt, kind: "move", label: label, fast: fast, penDown: false)
      try Task.checkCancellation()
      let saved = skipRestore ? nil : currentCursor()
      var held = false
      defer {
        if held {
          postMouse(src: src, type: spec.up, at: pt, button: spec.button, flags: mods)
          cursor.move(
            toGlobal: pt, kind: "move", label: label, fast: true, continuous: true, penDown: false)
        }
        if let saved { restorePhysicalCursor(to: saved) }
      }
      postMouse(src: src, type: .mouseMoved, at: pt, button: spec.button, flags: mods)
      try await Task.sleep(for: .milliseconds(8))
      postMouse(src: src, type: spec.down, at: pt, button: spec.button, flags: mods, clickState: 1)
      held = true
      cursor.move(toGlobal: pt, kind: "drag", label: label, fast: true, continuous: true, penDown: true)
      var elapsed = 0
      while elapsed < durMs {
        try Task.checkCancellation()
        let slice = min(25, durMs - elapsed)
        try await Task.sleep(for: .milliseconds(slice))
        elapsed += slice
      }
      postMouse(src: src, type: spec.up, at: pt, button: spec.button, flags: mods, clickState: 1)
      held = false
      cursor.move(toGlobal: pt, kind: "move", label: label, fast: true, continuous: true, penDown: false)
      return ["ok": true, "via": "cursor", "action": action, "x": pt.x, "y": pt.y]

    case "mouse_down", "mouse_up":
      let pt = primaryPoint ?? heldPoint ?? currentCursor()
      let btnName = request["button"] as? String ?? heldButton ?? "left"
      let spec = mouseButtonSpec(btnName)
      if action == "mouse_down" {
        try source.verify(["screen_x": pt.x, "screen_y": pt.y])
        await cursor.glide(toGlobal: pt, kind: "move", label: label, fast: true, penDown: false)
        try Task.checkCancellation()
        if savedBeforeHold == nil { savedBeforeHold = currentCursor() }
        postMouse(src: src, type: .mouseMoved, at: pt, button: spec.button, flags: mods)
        try await Task.sleep(for: .milliseconds(8))
        postMouse(src: src, type: spec.down, at: pt, button: spec.button, flags: mods, clickState: 1)
        heldButton = btnName
        heldPoint = pt
        cursor.move(toGlobal: pt, kind: "drag", label: label, fast: true, continuous: true, penDown: true)
      } else {
        postMouse(src: src, type: spec.up, at: pt, button: spec.button, flags: mods, clickState: 1)
        heldButton = nil
        heldPoint = nil
        if let saved = savedBeforeHold {
          savedBeforeHold = nil
          restorePhysicalCursor(to: saved)
        }
        cursor.move(toGlobal: pt, kind: "move", label: label, fast: true, continuous: true, penDown: false)
      }
      return ["ok": true, "via": "cursor", "action": action, "x": pt.x, "y": pt.y]

    case "move_path":
      let pts = resolvePoints(request["points"], bounds: bounds)
      guard !pts.isEmpty else { throw Problem.malformed }
      if let b = heldButton {
        let s = mouseButtonSpec(b)
        var prev = heldPoint ?? pts[0]
        for pt in pts {
          try await dragGlide(
            src: src, from: prev, to: pt, kind: "drag", label: label, fast: false, curved: false,
            penDown: true, dragSpec: (s.button, s.drag), flags: mods, cursor: cursor, source: source)
          prev = pt
        }
        heldPoint = prev
      } else {
        for (i, pt) in pts.enumerated() {
          await cursor.glide(toGlobal: pt, kind: "move", label: label, fast: i > 0, penDown: false)
        }
      }
      let last = pts.last!
      return ["ok": true, "via": "cursor", "action": action, "x": last.x, "y": last.y]

    case "drag":
      var pts = resolvePoints(request["points"], bounds: bounds)
      if pts.count < 2, let p1 = primaryPoint,
        let p2 = resolvePoint(request, bounds: bounds, xKey: "x2", yKey: "y2")
      {
        pts = [p1, p2]
      }
      guard pts.count >= 2 else { throw Problem.malformed }
      let spec = mouseButtonSpec(request["button"] as? String)
      let isDnd = (request["mode"] as? String)?.lowercased() == "dnd"
      let holdBefore = max(
        25, min(800, (request["hold_before_ms"] as? NSNumber)?.intValue ?? (isDnd ? 120 : 55)))
      let holdAfter = max(
        20, min(800, (request["hold_after_ms"] as? NSNumber)?.intValue ?? (isDnd ? 90 : 45)))
      let startPt = pts[0]
      var currentPt = startPt
      try source.verify(["screen_x": startPt.x, "screen_y": startPt.y])
      await cursor.glide(
        toGlobal: startPt, kind: "move", label: label ?? "Drag", fast: fast, penDown: false)
      try Task.checkCancellation()
      // macOS Cocoa CoreDrag (HTML5 draggable="true" in Chrome/Safari & native AppKit DnD)
      // requires .cgSessionEventTap + .privateState + consistent mouseEventNumber across down->drag->up!
      let dragSrc = CGEventSource(stateID: .privateState) ?? src
      let dragTap: CGEventTapLocation = .cgSessionEventTap
      let dragNum = Int64.random(in: 1000...30000)
      let saved = skipRestore ? nil : currentCursor()
      var held = false
      defer {
        if held {
          postMouse(
            src: dragSrc, type: spec.up, at: currentPt, button: spec.button, flags: mods,
            clickState: 1, eventNumber: dragNum, tap: dragTap)
          cursor.move(
            toGlobal: currentPt, kind: "move", label: label, fast: true, continuous: true,
            penDown: false)
        }
        if let saved { restorePhysicalCursor(to: saved) }
      }
      postMouse(src: dragSrc, type: .mouseMoved, at: startPt, button: spec.button, flags: mods, tap: dragTap)
      try await Task.sleep(for: .milliseconds(25))
      postMouse(
        src: dragSrc, type: spec.down, at: startPt, button: spec.button, flags: mods,
        clickState: 1, eventNumber: dragNum, tap: dragTap)
      held = true
      cursor.move(
        toGlobal: startPt, kind: "drag", label: label ?? "Drag", fast: true, continuous: true,
        penDown: true)
      try await Task.sleep(for: .milliseconds(holdBefore))
      // Small initial nudge helps macOS / Chrome tab strips & CoreDrag engage drag sessions cleanly.
      let second = pts[1]
      let dx0 = second.x - startPt.x
      let dy0 = second.y - startPt.y
      let d0 = hypot(dx0, dy0)
      if d0 > 10 {
        let nudge = CGPoint(
          x: (startPt.x + (dx0 / d0) * 6.0).rounded(),
          y: (startPt.y + (dy0 / d0) * 6.0).rounded())
        postMouse(
          src: dragSrc, type: spec.drag, at: nudge, button: spec.button, flags: mods,
          delta: CGPoint(x: nudge.x - startPt.x, y: nudge.y - startPt.y),
          eventNumber: dragNum, tap: dragTap)
        currentPt = nudge
        try await Task.sleep(for: .milliseconds(24))
      }
      for nextPt in pts.dropFirst() {
        try await dragGlide(
          src: dragSrc, from: currentPt, to: nextPt, kind: "drag", label: label ?? "Drag", fast: false,
          curved: false, penDown: true, dragSpec: (spec.button, spec.drag), flags: mods,
          cursor: cursor, source: source, eventNumber: dragNum, tap: dragTap)
        currentPt = nextPt
      }
      try await Task.sleep(for: .milliseconds(holdAfter))
      postMouse(
        src: dragSrc, type: spec.up, at: currentPt, button: spec.button, flags: mods,
        clickState: 1, eventNumber: dragNum, tap: dragTap)
      held = false
      cursor.move(
        toGlobal: currentPt, kind: "move", label: label, fast: true, continuous: true,
        penDown: false)
      return ["ok": true, "via": "cursor", "action": action, "x": currentPt.x, "y": currentPt.y]

    case "draw":
      let strokes = request["strokes"] as? [Packet] ?? []
      guard !strokes.isEmpty else { throw Problem.malformed }
      let spec = mouseButtonSpec(request["button"] as? String)
      let saved = currentCursor()
      var lastPt = saved
      var held = false
      defer {
        if held {
          postMouse(src: src, type: spec.up, at: lastPt, button: spec.button, flags: mods)
          cursor.move(
            toGlobal: lastPt, kind: "move", label: label, fast: true, continuous: true,
            penDown: false)
        }
        restorePhysicalCursor(to: saved)
      }
      for stroke in strokes {
        let pts = resolvePoints(stroke["points"], bounds: bounds)
        guard pts.count >= 2 else { continue }
        await cursor.glide(
          toGlobal: pts[0], kind: "move", label: label ?? "Draw", fast: true, penDown: false)
        try Task.checkCancellation()
        postMouse(src: src, type: .mouseMoved, at: pts[0], button: spec.button, flags: mods)
        try await Task.sleep(for: .milliseconds(8))
        postMouse(src: src, type: spec.down, at: pts[0], button: spec.button, flags: mods, clickState: 1)
        held = true
        lastPt = pts[0]
        cursor.move(
          toGlobal: pts[0], kind: "draw", label: label ?? "Draw", fast: true, continuous: true,
          penDown: true)
        try await Task.sleep(for: .milliseconds(16))
        for pt in pts.dropFirst() {
          try Task.checkCancellation()
          let delta = CGPoint(x: pt.x - lastPt.x, y: pt.y - lastPt.y)
          postMouse(src: src, type: spec.drag, at: pt, button: spec.button, flags: mods, delta: delta)
          cursor.move(
            toGlobal: pt, kind: "draw", label: label ?? "Draw", fast: true, continuous: true,
            penDown: true)
          lastPt = pt
          try await Task.sleep(for: .milliseconds(9))
        }
        postMouse(src: src, type: spec.up, at: lastPt, button: spec.button, flags: mods, clickState: 1)
        held = false
        cursor.move(
          toGlobal: lastPt, kind: "move", label: label, fast: true, continuous: true, penDown: false)
        try await Task.sleep(for: .milliseconds(25))
      }
      return ["ok": true, "via": "cursor", "action": action, "x": lastPt.x, "y": lastPt.y]

    case "scroll", "smooth_scroll":
      let pt = primaryPoint ?? CGPoint(x: bounds.midX, y: bounds.midY)
      try source.verify(["screen_x": pt.x, "screen_y": pt.y])
      await cursor.glide(
        toGlobal: pt, kind: "scroll", label: label ?? "Scroll", fast: true, penDown: false)
      try Task.checkCancellation()
      let saved = skipRestore ? nil : currentCursor()
      defer { if let saved { restorePhysicalCursor(to: saved) } }
      postMouse(src: src, type: .mouseMoved, at: pt, button: .left, flags: mods)
      try await Task.sleep(for: .milliseconds(6))
      let totalDy = (request["dy"] as? NSNumber)?.doubleValue ?? 0
      let totalDx = (request["dx"] as? NSNumber)?.doubleValue ?? 0
      let steps = max(1, min(16, Int((max(abs(totalDy), abs(totalDx)) / 55.0).rounded())))
      let targetWheelY = Int32((-totalDy).rounded())
      let targetWheelX = Int32((-totalDx).rounded())
      var sentY: Int32 = 0
      var sentX: Int32 = 0
      for i in 0..<steps {
        try Task.checkCancellation()
        let nextY =
          i + 1 == steps
          ? targetWheelY - sentY
          : Int32((Double(targetWheelY) * Double(i + 1) / Double(steps)).rounded()) - sentY
        let nextX =
          i + 1 == steps
          ? targetWheelX - sentX
          : Int32((Double(targetWheelX) * Double(i + 1) / Double(steps)).rounded()) - sentX
        sentY += nextY
        sentX += nextX
        if nextY == 0 && nextX == 0 { continue }
        if let ev = CGEvent(
          scrollWheelEvent2Source: src, units: .pixel, wheelCount: nextX != 0 ? 2 : 1,
          wheel1: nextY, wheel2: nextX, wheel3: 0)
        {
          ev.location = pt
          if !mods.isEmpty { ev.flags = mods }
          if let wid = targetWindowID(pid: source.pid, at: pt) {
            ev.setIntegerValueField(windowUnderPointerField, value: Int64(wid))
            ev.setIntegerValueField(windowThatCanHandleField, value: Int64(wid))
          }
          ZipSyntheticInput.tag(ev)
          ev.post(tap: .cghidEventTap)
        }
        if i + 1 < steps { try await Task.sleep(for: .milliseconds(10)) }
      }
      try await Task.sleep(for: .milliseconds(6))
      return ["ok": true, "via": "cursor", "action": action, "x": pt.x, "y": pt.y]

    case "type":
      let text = request["text"] as? String ?? ""
      guard !text.isEmpty else { return ["ok": true, "via": "keyboard", "action": action] }
      let ownPID = ProcessInfo.processInfo.processIdentifier
      let initialFrontPID: pid_t? = {
        let p = NSWorkspace.shared.frontmostApplication?.processIdentifier
        return (p != nil && p != ownPID) ? p : nil
      }()
      var lastFocusCheckAt = ProcessInfo.processInfo.systemUptime
      let utf16 = Array(text.utf16)
      var idx = 0
      while idx < utf16.count {
        guard try await InputGate.pass(mark) else {
          return ["ok": true, "interrupted": true, "action": action, "typed": idx]
        }
        // Mid-typing focus-steal guard (ZeroDive Watch.typing() equivalent): if a surprise popup
        // or background app steals focus while typing, stop immediately instead of leaking text.
        if let expectedPID = initialFrontPID, idx > 0 {
          let nowCheck = ProcessInfo.processInfo.systemUptime
          if nowCheck - lastFocusCheckAt >= 0.08 || utf16[idx] == 10 || utf16[idx] == 13 {
            lastFocusCheckAt = nowCheck
            if let frontNow = NSWorkspace.shared.frontmostApplication,
              frontNow.processIdentifier != expectedPID,
              frontNow.processIdentifier != ownPID
            {
              return [
                "ok": false,
                "focus_stolen": true,
                "stolen_by": frontNow.localizedName ?? "another window",
                "action": action,
                "typed": idx,
              ]
            }
          }
        }
        let ch = utf16[idx]
        if ch == 10 || ch == 13 {
          if let d = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: true),
            let u = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: false)
          {
            ZipSyntheticInput.tag(d)
            ZipSyntheticInput.tag(u)
            d.post(tap: .cgSessionEventTap)
            u.post(tap: .cgSessionEventTap)
          }
          idx += 1
          continue
        }
        if ch == 9 {
          if let d = CGEvent(keyboardEventSource: src, virtualKey: 48, keyDown: true),
            let u = CGEvent(keyboardEventSource: src, virtualKey: 48, keyDown: false)
          {
            ZipSyntheticInput.tag(d)
            ZipSyntheticInput.tag(u)
            d.post(tap: .cgSessionEventTap)
            u.post(tap: .cgSessionEventTap)
          }
          idx += 1
          continue
        }
        var end = idx + 1
        while end < utf16.count && end - idx < 16 && utf16[end] != 10 && utf16[end] != 13
          && utf16[end] != 9
        {
          end += 1
        }
        let chunk = Array(utf16[idx..<end])
        if let d = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
          let u = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false)
        {
          d.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
          u.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
          ZipSyntheticInput.tag(d)
          ZipSyntheticInput.tag(u)
          d.post(tap: .cgSessionEventTap)
          u.post(tap: .cgSessionEventTap)
        }
        idx = end
        if idx < utf16.count { try await Task.sleep(for: .milliseconds(8)) }
      }
      return ["ok": true, "via": "keyboard", "action": action, "length": text.count]

    case "press":
      let raw = request["text"] as? String ?? request["key"] as? String ?? ""
      let (code, chordMods) = parseChord(raw)
      guard let keyCode = code else { throw Problem.malformed }
      let allFlags = chordMods.union(mods)
      guard !isRefusedSessionChord(keyCode: keyCode, flags: allFlags) else {
        return [
          "ok": false,
          "error": "System chord (Lock, Log Out, or Force Quit) is refused.",
          "via": "guard",
          "action": action,
          "key": raw,
        ]
      }
      if let d = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
        let u = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
      {
        if !allFlags.isEmpty {
          d.flags = allFlags
          u.flags = allFlags
        }
        ZipSyntheticInput.tag(d)
        ZipSyntheticInput.tag(u)
        d.post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(16))
        u.post(tap: .cghidEventTap)
      }
      return ["ok": true, "via": "keyboard", "action": action, "key": raw]

    case "key_hold", "key_repeat":
      let rawKeys: [String]
      if let arr = request["keys"] as? [String], !arr.isEmpty {
        rawKeys = arr
      } else if let txt = request["text"] as? String, !txt.isEmpty {
        rawKeys = [txt]
      } else {
        throw Problem.malformed
      }
      let codes = rawKeys.compactMap { virtualKeyCode(for: $0) }
      guard !codes.isEmpty else { throw Problem.malformed }
      if action == "key_repeat" {
        let count = max(1, min(60, (request["count"] as? NSNumber)?.intValue ?? 5))
        let intervalMs = max(20, min(500, (request["interval_ms"] as? NSNumber)?.intValue ?? 60))
        for i in 0..<count {
          try Task.checkCancellation()
          for code in codes {
            if let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
              let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
            {
              if !mods.isEmpty {
                d.flags = mods
                u.flags = mods
              }
              ZipSyntheticInput.tag(d)
              ZipSyntheticInput.tag(u)
              d.post(tap: .cghidEventTap)
              u.post(tap: .cghidEventTap)
            }
          }
          if i + 1 < count { try await Task.sleep(for: .milliseconds(intervalMs)) }
        }
      } else {
        let durMs = max(50, min(8000, (request["duration_ms"] as? NSNumber)?.intValue ?? 600))
        var downCodes: [CGKeyCode] = []
        defer {
          for code in downCodes.reversed() {
            if let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
              if !mods.isEmpty { u.flags = mods }
              ZipSyntheticInput.tag(u)
              u.post(tap: .cghidEventTap)
            }
          }
        }
        for code in codes {
          if let d = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true) {
            if !mods.isEmpty { d.flags = mods }
            ZipSyntheticInput.tag(d)
            d.post(tap: .cghidEventTap)
            downCodes.append(code)
          }
        }
        var elapsed = 0
        while elapsed < durMs {
          try Task.checkCancellation()
          let slice = min(25, durMs - elapsed)
          try await Task.sleep(for: .milliseconds(slice))
          elapsed += slice
        }
        for code in downCodes.reversed() {
          if let u = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
            if !mods.isEmpty { u.flags = mods }
            ZipSyntheticInput.tag(u)
            u.post(tap: .cghidEventTap)
          }
        }
        downCodes.removeAll()
      }
      return ["ok": true, "via": "keyboard", "action": action]

    default:
      throw Problem.malformed
    }
  }
}

enum ReflexEngine {
  static func isGreenTrigger(r: Int, g: Int, b: Int) -> Bool {
    g > 110 && g > r + 35 && g > b + 20
  }

  static func isBlueScreen(r: Int, g: Int, b: Int) -> Bool {
    b > 100 && b > r + 35 && b > g + 15
  }

  static func isRedWaitScreen(r: Int, g: Int, b: Int) -> Bool {
    r > 130 && r > g + 45 && r > b + 45
  }

  static func postClickDirect(at point: CGPoint, settleUs: UInt32 = 0) {
    let src = CGEventSource(stateID: .hidSystemState)
    src?.localEventsSuppressionInterval = 0.0
    if let m = CGEvent(
      mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)
    {
      ZipSyntheticInput.tag(m)
      m.post(tap: .cghidEventTap)
    }
    if settleUs > 0 { usleep(settleUs) }
    if let d = CGEvent(
      mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: point,
      mouseButton: .left)
    {
      ZipSyntheticInput.tag(d)
      d.post(tap: .cghidEventTap)
    }
    if settleUs > 0 { usleep(settleUs) }
    if let u = CGEvent(
      mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: point,
      mouseButton: .left)
    {
      ZipSyntheticInput.tag(u)
      u.post(tap: .cghidEventTap)
    }
  }

  @MainActor static func click(at point: CGPoint) {
    postClickDirect(at: point)
  }

  static func sampleAverageRGB(
    bgra base: UnsafePointer<UInt8>, width w: Int, height h: Int, bytesPerRow bpr: Int
  ) -> (r: Int, g: Int, b: Int)? {
    guard w > 0, h > 0, bpr >= w * 4 else { return nil }
    var sr = 0
    var sg = 0
    var sb = 0
    var n = 0
    let yStep = max(1, h / 8)
    let xStep = max(1, w / 8)
    var y = yStep / 2
    while y < h {
      let row = base.advanced(by: y * bpr)
      var x = xStep / 2
      while x < w {
        let o = x * 4
        sb += Int(row[o])
        sg += Int(row[o + 1])
        sr += Int(row[o + 2])
        n += 1
        x += xStep
      }
      y += yStep
    }
    guard n > 0 else { return nil }
    return (sr / n, sg / n, sb / n)
  }

  static func findBrightTargetCentroid(
    bgra base: UnsafePointer<UInt8>, width w: Int, height h: Int, bytesPerRow bpr: Int
  ) -> CGPoint? {
    guard w > 8, h > 8, bpr >= w * 4 else { return nil }
    var br = 0
    var bg = 0
    var bb = 0
    var bn = 0
    for y in stride(from: 6, to: h - 6, by: 3) {
      let row = base.advanced(by: y * bpr)
      for x in [4, 8, w - 9, w - 5] {
        let o = x * 4
        let b = Int(row[o])
        let g = Int(row[o + 1])
        let r = Int(row[o + 2])
        if r > 235 && g > 235 && b > 235 { continue }
        if r < 20 && g < 20 && b < 20 { continue }
        br += r
        bg += g
        bb += b
        bn += 1
      }
    }
    guard bn >= 6 else { return nil }
    br /= bn
    bg /= bn
    bb /= bn

    var validRows = [Bool](repeating: false, count: h)
    var firstArenaY = h
    var lastArenaY = 0
    for y in 4..<(h - 4) {
      let row = base.advanced(by: y * bpr)
      let lo = 6 * 4
      let ro = (w - 7) * 4
      let ld =
        abs(Int(row[lo + 2]) - br) + abs(Int(row[lo + 1]) - bg) + abs(Int(row[lo]) - bb)
      let rd =
        abs(Int(row[ro + 2]) - br) + abs(Int(row[ro + 1]) - bg) + abs(Int(row[ro]) - bb)
      if ld < 85 && rd < 85 {
        validRows[y] = true
        if y < firstArenaY { firstArenaY = y }
        if y > lastArenaY { lastArenaY = y }
      }
    }
    guard lastArenaY - firstArenaY >= 30 else { return nil }
    let yMin = firstArenaY + Int(Double(lastArenaY - firstArenaY) * 0.14)
    let yMax = lastArenaY - 4
    let xMin = Int(Double(w) * 0.04)
    let xMax = Int(Double(w) * 0.96)
    let cell = max(6, min(w, lastArenaY - firstArenaY) / 14)
    let cols = max(1, (w + cell - 1) / cell)
    let rows = max(1, (h + cell - 1) / cell)
    var grid = [Int](repeating: 0, count: cols * rows)
    var totalBright = 0
    for y in yMin..<yMax {
      if !validRows[y] { continue }
      let row = base.advanced(by: y * bpr)
      let gy = y / cell
      for x in xMin..<xMax {
        let o = x * 4
        let db = Int(row[o]) - bb
        let dg = Int(row[o + 1]) - bg
        let dr = Int(row[o + 2]) - br
        if dr > 25 && dg > 25 && (dr + dg + db) > 95 {
          grid[gy * cols + (x / cell)] += 1
          totalBright += 1
        }
      }
    }
    let area = (yMax - yMin) * (xMax - xMin)
    guard totalBright >= 24 && totalBright < area / 3 else { return nil }
    var bestScore = 0
    var bestCx = 0
    var bestCy = 0
    for gy in 0..<rows {
      for gx in 0..<cols {
        var score = 0
        for dy in max(0, gy - 1)...min(rows - 1, gy + 1) {
          for dx in max(0, gx - 1)...min(cols - 1, gx + 1) {
            score += grid[dy * cols + dx]
          }
        }
        if score > bestScore {
          bestScore = score
          bestCx = gx * cell + cell / 2
          bestCy = gy * cell + cell / 2
        }
      }
    }
    guard bestScore >= 24 else { return nil }
    let rad = max(cell * 2, min(w, lastArenaY - firstArenaY) / 7)
    let lx0 = max(xMin, bestCx - rad)
    let lx1 = min(xMax, bestCx + rad)
    let ly0 = max(yMin, bestCy - rad)
    let ly1 = min(yMax, bestCy + rad)
    var sx = 0.0
    var sy = 0.0
    var cnt = 0
    for y in ly0..<ly1 {
      if !validRows[y] { continue }
      let row = base.advanced(by: y * bpr)
      for x in lx0..<lx1 {
        let o = x * 4
        let db = Int(row[o]) - bb
        let dg = Int(row[o + 1]) - bg
        let dr = Int(row[o + 2]) - br
        if dr > 25 && dg > 25 && (dr + dg + db) > 95 {
          sx += Double(x)
          sy += Double(y)
          cnt += 1
        }
      }
    }
    guard cnt >= 24 else { return nil }
    return CGPoint(x: (sx / Double(cnt)) / Double(w), y: (sy / Double(cnt)) / Double(h))
  }

  private final class StreamSink: NSObject, SCStreamOutput, @unchecked Sendable {
    enum Phase { case initial, waitingRed, armed, cooldown }
    let mode: String
    let trigger: String
    let count: Int
    let rx: Double
    let ry: Double
    let rw: Double
    let rh: Double
    let center: CGPoint
    let start: TimeInterval
    let deadline: TimeInterval
    let onClick: (@Sendable (CGPoint) -> Void)?

    private let lock = NSLock()
    private var stopped = false
    private var phase: Phase = .initial
    private var baseline: (r: Int, g: Int, b: Int)?
    private var nextActionAfter: TimeInterval = 0
    private var lastStartClick: TimeInterval = 0
    private var clicks = 0
    private var latencies: [Int] = []
    private var frames = 0
    private var lastHit: CGPoint?
    private var sameSpot = 0
    private var emptyFrames = 0

    init(
      mode: String, trigger: String, count: Int, rx: Double, ry: Double, rw: Double, rh: Double,
      deadline: TimeInterval, onClick: (@Sendable (CGPoint) -> Void)?
    ) {
      self.mode = mode
      self.trigger = trigger
      self.count = max(1, count)
      self.rx = rx
      self.ry = ry
      self.rw = rw
      self.rh = rh
      self.center = CGPoint(x: rx + rw / 2, y: ry + rh / 2)
      self.start = ProcessInfo.processInfo.systemUptime
      self.deadline = deadline
      self.onClick = onClick
      super.init()
    }

    func stop() {
      lock.lock()
      stopped = true
      lock.unlock()
    }

    var isDone: Bool {
      lock.lock()
      let d = stopped || clicks >= count || ProcessInfo.processInfo.systemUptime >= deadline
      lock.unlock()
      return d
    }

    func snapshot() -> Packet {
      lock.lock()
      let c = clicks
      let lats = latencies
      let fr = frames
      let totalMs = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
      lock.unlock()
      let avg = lats.isEmpty ? 0 : lats.reduce(0, +) / lats.count
      return [
        "mode": mode, "clicks": c, "avg_ms": avg,
        "min_ms": lats.min() ?? 0, "max_ms": lats.max() ?? 0,
        "frames": fr, "total_ms": totalMs, "stream": true,
      ]
    }

    func stream(
      _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
      of type: SCStreamOutputType
    ) {
      guard type == .screen, CMSampleBufferIsValid(sampleBuffer) else { return }
      let t0 = ProcessInfo.processInfo.systemUptime
      lock.lock()
      if stopped || clicks >= count || t0 >= deadline {
        stopped = true
        lock.unlock()
        return
      }
      frames += 1
      if t0 < nextActionAfter {
        lock.unlock()
        return
      }
      lock.unlock()

      guard let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
      CVPixelBufferLockBaseAddress(pb, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
      guard let rawBase = CVPixelBufferGetBaseAddress(pb) else { return }
      let base = rawBase.assumingMemoryBound(to: UInt8.self)
      let w = CVPixelBufferGetWidth(pb)
      let h = CVPixelBufferGetHeight(pb)
      let bpr = CVPixelBufferGetBytesPerRow(pb)

      if mode == "color_wait" {
        guard let avg = ReflexEngine.sampleAverageRGB(bgra: base, width: w, height: h, bytesPerRow: bpr)
        else { return }
        var shouldClick = false
        var countsAsHit = false
        lock.lock()
        if stopped || clicks >= count {
          lock.unlock()
          return
        }
        if trigger == "change" {
          if let baseRGB = baseline {
            if abs(avg.r - baseRGB.r) + abs(avg.g - baseRGB.g) + abs(avg.b - baseRGB.b) > 75 {
              shouldClick = true
              countsAsHit = true
              baseline = nil
              nextActionAfter = t0 + 0.22
            }
          } else {
            baseline = avg
          }
        } else {
          let green = ReflexEngine.isGreenTrigger(r: avg.r, g: avg.g, b: avg.b)
          let blue = ReflexEngine.isBlueScreen(r: avg.r, g: avg.g, b: avg.b)
          let red = ReflexEngine.isRedWaitScreen(r: avg.r, g: avg.g, b: avg.b)
          switch phase {
          case .initial:
            if green {
              shouldClick = true
              countsAsHit = true
              phase = .cooldown
              nextActionAfter = t0 + 0.20
            } else if blue {
              shouldClick = true
              phase = .waitingRed
              lastStartClick = t0
              nextActionAfter = t0 + 0.14
            } else if red {
              phase = .armed
            } else if t0 - start > 0.55 {
              phase = .armed
            }
          case .waitingRed:
            if green {
              shouldClick = true
              countsAsHit = true
              phase = .cooldown
              nextActionAfter = t0 + 0.20
            } else if red {
              phase = .armed
            } else if blue && t0 - lastStartClick > 0.70 {
              shouldClick = true
              lastStartClick = t0
              nextActionAfter = t0 + 0.16
            }
          case .armed:
            if green {
              shouldClick = true
              countsAsHit = true
              phase = .cooldown
              nextActionAfter = t0 + 0.22
            }
          case .cooldown:
            if blue {
              shouldClick = true
              phase = .waitingRed
              lastStartClick = t0
              nextActionAfter = t0 + 0.14
            } else if red {
              phase = .armed
            }
          }
        }
        lock.unlock()
        if shouldClick {
          ReflexEngine.postClickDirect(at: center, settleUs: 0)
          let dtMs = max(1, Int((ProcessInfo.processInfo.systemUptime - t0) * 1000))
          onClick?(center)
          if countsAsHit {
            lock.lock()
            clicks += 1
            latencies.append(dtMs)
            if clicks >= count { stopped = true }
            lock.unlock()
          }
        }
        return
      }

      // bullseye_track: 120Hz zero-allocation BGRA target tracking
      let norm = ReflexEngine.findBrightTargetCentroid(
        bgra: base, width: w, height: h, bytesPerRow: bpr)
      var targetPt: CGPoint?
      var hitCounted = false
      lock.lock()
      if stopped || clicks >= count {
        lock.unlock()
        return
      }
      if let norm {
        let pt = CGPoint(x: rx + norm.x * rw, y: ry + norm.y * rh)
        if let prev = lastHit, hypot(pt.x - prev.x, pt.y - prev.y) < 14 {
          sameSpot += 1
          if sameSpot == 6 {
            targetPt = pt
            nextActionAfter = t0 + 0.020
          } else if sameSpot > 24 {
            stopped = true
          }
        } else {
          sameSpot = 0
          emptyFrames = 0
          targetPt = pt
          hitCounted = true
          lastHit = pt
          nextActionAfter = t0 + 0.016
        }
      } else {
        emptyFrames += 1
        if (clicks > 0 && emptyFrames > 75) || emptyFrames > 260 {
          stopped = true
        }
      }
      lock.unlock()

      if let pt = targetPt {
        ReflexEngine.postClickDirect(at: pt, settleUs: 500)
        let dtMs = max(1, Int((ProcessInfo.processInfo.systemUptime - t0) * 1000))
        onClick?(pt)
        if hitCounted {
          lock.lock()
          clicks += 1
          latencies.append(dtMs)
          if clicks >= count { stopped = true }
          lock.unlock()
        }
      }
    }
  }

  @MainActor static func run(
    mode: String, roi: CGRect, count: Int, maxMs: Int, trigger: String, target: CaptureTarget,
    anchorPID: pid_t? = nil,
    onClick: (@MainActor @Sendable (CGPoint) -> Void)? = nil
  ) async throws -> Packet {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    let savedCursor = CGEvent(source: nil)?.location
    defer {
      if let savedCursor { NativePointer.restorePhysicalCursor(to: savedCursor) }
    }
    let (displayID, filter) = try await Snapshot.displayFilter(for: target.displayID)
    let bounds = CGDisplayBounds(displayID)
    let rx = bounds.minX + bounds.width * max(0, min(1000, roi.minX)) / 1000
    let ry = bounds.minY + bounds.height * max(0, min(1000, roi.minY)) / 1000
    let rw = max(16, min(bounds.width - (rx - bounds.minX), bounds.width * roi.width / 1000))
    let rh = max(16, min(bounds.height - (ry - bounds.minY), bounds.height * roi.height / 1000))
    let config = SCStreamConfiguration()
    config.sourceRect = CGRect(x: rx - bounds.minX, y: ry - bounds.minY, width: rw, height: rh)
    config.scalesToFit = true
    let aspect = max(0.25, min(4.0, rw / max(1, rh)))
    let sw = mode == "color_wait" ? 96 : min(360, max(180, Int(rw / 2)))
    let sh = mode == "color_wait" ? 64 : max(100, Int(Double(sw) / Double(aspect)))
    config.width = sw
    config.height = sh
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 120)
    config.queueDepth = 3
    config.showsCursor = false
    config.capturesAudio = false

    let start = ProcessInfo.processInfo.systemUptime
    let deadline = start + Double(maxMs) / 1000.0
    let own = ProcessInfo.processInfo.processIdentifier
    let gateMark = InputGate.instructions
    let clickNotify: (@Sendable (CGPoint) -> Void)? =
      onClick.map { cb in
        { pt in Task { @MainActor in cb(pt) } }
      }
    let sink = StreamSink(
      mode: mode, trigger: trigger, count: count, rx: rx, ry: ry, rw: rw, rh: rh,
      deadline: deadline, onClick: clickNotify)
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    let queue = DispatchQueue(label: "dev.zip.reflex", qos: .userInteractive)
    try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: queue)
    try await stream.startCapture()
    defer {
      sink.stop()
      Task { try? await stream.stopCapture() }
    }
    while !sink.isDone {
      try Task.checkCancellation()
      let frontNow = NSWorkspace.shared.frontmostApplication?.processIdentifier
      if InputGate.closed || InputGate.instructions != gateMark {
        sink.stop()
        break
      }
      if frontNow == own || (anchorPID != nil && frontNow != nil && frontNow != anchorPID) {
        sink.stop()
        break
      }
      try await Task.sleep(for: .milliseconds(25))
    }
    sink.stop()
    try? await stream.stopCapture()
    return sink.snapshot()
  }
}

/// Watches the active display via a persistent zero-copy `SCStream` ring buffer (2 FPS idle,
/// boosting to ~12 FPS while acting/settling), fused with a lightweight `AXObserver` change
/// counter so screenshots materialize in ~2–5 ms and settling reacts immediately without fixed
/// sleeps while filtering out continuous videos/spinners and blinking text carets.
@MainActor final class ScreenWatch {
  static let shared = ScreenWatch()
  nonisolated static let gridX = 16
  nonisolated static let gridY = 9
  private nonisolated static let width = 320
  private nonisolated static let height = 180
  private var stream: SCStream?
  private var streamConfig: SCStreamConfiguration?
  private var sink: Sink?
  private var displayID: CGDirectDisplayID?
  private var highFPS = false
  private var settleBoostDepth = 0
  private var idleDropTask: Task<Void, Never>?
  private var markedAXTick: UInt64 = 0
  private let axTracker = AXMutationTracker()

  /// Monotonically increasing count of accessibility mutations observed from frontmost apps.
  var axMutationTick: UInt64 { axTracker.tick }

  /// Tiles where more than a stray pixel changed.
  nonisolated static func changedTiles(prev: [UInt8], cur: [UInt8], width w: Int, height h: Int)
    -> Set<Int>
  {
    guard prev.count == w * h, cur.count == w * h, w >= gridX, h >= gridY else { return [] }
    let tw = w / gridX
    let th = h / gridY
    var out = Set<Int>()
    prev.withUnsafeBufferPointer { a in
      cur.withUnsafeBufferPointer { b in
        for tile in 0..<(gridX * gridY) {
          let x0 = tile % gridX * tw
          let y0 = tile / gridX * th
          var different = 0
          for y in y0..<(y0 + th) {
            let row = y * w
            for x in x0..<(x0 + tw) where abs(Int(b[row + x]) - Int(a[row + x])) > 18 {
              different += 1
            }
          }
          if different > 1 { out.insert(tile) }
        }
      }
    }
    return out
  }
  /// A playing video or a spinner never goes quiet. Leave out tiles, and their neighbours, that
  /// changed in at least a third of the recent frames.
  nonisolated static func withoutMotion(_ tiles: Set<Int>, recent: [Set<Int>]) -> Set<Int> {
    guard recent.count >= 8 else { return tiles }
    var counts: [Int: Int] = [:]
    for frame in recent { for tile in frame { counts[tile, default: 0] += 1 } }
    var masked = Set<Int>()
    for (tile, n) in counts where Double(n) >= 0.35 * Double(recent.count) {
      for dy in -1...1 {
        for dx in -1...1 {
          let x = tile % gridX + dx
          let y = tile / gridX + dy
          if x >= 0, x < gridX, y >= 0, y < gridY { masked.insert(y * gridX + x) }
        }
      }
    }
    return tiles.subtracting(masked)
  }

  /// Detects tiny 1–2 adjacent-tile blinking text-cursor slivers oscillating cleanly between
  /// empty frames and the same 1–2 tile footprint so blinking carets never delay settling.
  nonisolated static func isCaretSliver(
    _ tiles: Set<Int>, gridCols: Int, recent: [Set<Int>]
  ) -> Bool {
    guard !tiles.isEmpty, tiles.count <= 2, gridCols > 0, tiles.allSatisfy({ $0 >= 0 }) else {
      return false
    }
    func areAdjacent(_ pair: Set<Int>) -> Bool {
      guard pair.count == 2 else { return pair.count == 1 }
      let arr = Array(pair)
      let c0 = arr[0] % gridCols, r0 = arr[0] / gridCols
      let c1 = arr[1] % gridCols, r1 = arr[1] / gridCols
      return abs(c0 - c1) + abs(r0 - r1) == 1
    }
    guard areAdjacent(tiles) else { return false }

    var sameHits = 0
    var emptyHits = 0
    for frame in recent.reversed() {
      if frame.isEmpty {
        emptyHits += 1
        continue
      }
      guard frame.count <= 2, !frame.isDisjoint(with: tiles) else { break }
      let combined = tiles.union(frame)
      guard combined.count <= 2, areAdjacent(combined) else { break }
      sameHits += 1
    }
    return emptyHits >= 1 && sameHits >= 1
  }

  /// Lightweight per-PID `AXObserver` change counter running on a dedicated background CFRunLoop.
  private final class AXMutationTracker: @unchecked Sendable {
    private static let notifications: [String] = [
      kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification,
      kAXMainWindowChangedNotification, kAXValueChangedNotification,
      kAXCreatedNotification, kAXUIElementDestroyedNotification,
      kAXWindowCreatedNotification, kAXTitleChangedNotification,
      kAXMenuOpenedNotification, kAXMenuClosedNotification,
      kAXLayoutChangedNotification, "AXExpandedChanged", "AXLoadComplete", "AXLayoutComplete",
    ]
    private struct Entry {
      let observer: AXObserver
      var lastUsed: Double
    }
    private let lock = NSLock()
    private var entries: [pid_t: Entry] = [:]
    private var runLoop: CFRunLoop?
    private let ready = DispatchSemaphore(value: 0)
    private var thread: Thread?
    private var mutationCount: UInt64 = 0
    private var lastAt: Double = -Double.infinity

    var tick: UInt64 { lock.withLock { mutationCount } }
    var lastMutationAt: Double { lock.withLock { lastAt } }

    fileprivate func recordMutation() {
      let now = ProcessInfo.processInfo.systemUptime
      lock.withLock {
        mutationCount &+= 1
        lastAt = now
      }
    }

    private func startThreadIfNeeded() -> CFRunLoop? {
      lock.lock()
      if let rl = runLoop {
        lock.unlock()
        return rl
      }
      if thread == nil {
        let t = Thread { [weak self] in
          guard let self else { return }
          let rl = CFRunLoopGetCurrent()
          self.lock.lock()
          self.runLoop = rl
          self.lock.unlock()
          self.ready.signal()
          let keepAlive = CFRunLoopTimerCreateWithHandler(
            nil, CFAbsoluteTimeGetCurrent() + 1e9, 1e9, 0, 0
          ) { _ in }
          CFRunLoopAddTimer(rl, keepAlive, .defaultMode)
          while true {
            CFRunLoopRunInMode(.defaultMode, 1e9, false)
          }
        }
        t.name = "dev.zip.watch.ax"
        t.qualityOfService = .userInteractive
        thread = t
        lock.unlock()
        t.start()
      } else {
        lock.unlock()
      }
      _ = ready.wait(timeout: .now() + 0.25)
      return lock.withLock { runLoop }
    }

    func ensureObserving(pid: pid_t) {
      guard pid > 0, pid != ProcessInfo.processInfo.processIdentifier, AXIsProcessTrusted() else {
        return
      }
      let now = ProcessInfo.processInfo.systemUptime
      lock.lock()
      if var existing = entries[pid] {
        existing.lastUsed = now
        entries[pid] = existing
        lock.unlock()
        return
      }
      lock.unlock()

      guard let rl = startThreadIfNeeded() else { return }
      var obs: AXObserver?
      let callback: AXObserverCallback = { _, _, _, refcon in
        guard let refcon else { return }
        let tracker = Unmanaged<AXMutationTracker>.fromOpaque(refcon).takeUnretainedValue()
        tracker.recordMutation()
      }
      guard AXObserverCreate(pid, callback, &obs) == .success, let obs else { return }
      let app = AXUIElementCreateApplication(pid)
      AXUIElementSetMessagingTimeout(app, 0.08)
      let refcon = Unmanaged.passUnretained(self).toOpaque()
      var registered = 0
      for name in Self.notifications {
        let err = AXObserverAddNotification(obs, app, name as CFString, refcon)
        if err == .success || err == .notificationAlreadyRegistered { registered += 1 }
        if err == .cannotComplete { break }
      }
      guard registered > 0 else { return }
      CFRunLoopAddSource(rl, AXObserverGetRunLoopSource(obs), .defaultMode)
      CFRunLoopWakeUp(rl)
      lock.lock()
      entries[pid] = Entry(observer: obs, lastUsed: now)
      if entries.count > 4,
        let oldest = entries.min(by: { $0.value.lastUsed < $1.value.lastUsed })?.key,
        let removed = entries.removeValue(forKey: oldest)
      {
        CFRunLoopRemoveSource(rl, AXObserverGetRunLoopSource(removed.observer), .defaultMode)
      }
      lock.unlock()
    }

    func stopAll() {
      lock.lock()
      let old = entries
      entries.removeAll()
      let rl = runLoop
      lock.unlock()
      if let rl {
        for entry in old.values {
          CFRunLoopRemoveSource(rl, AXObserverGetRunLoopSource(entry.observer), .defaultMode)
        }
        CFRunLoopWakeUp(rl)
      }
    }
  }

  private final class Sink: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    let sensitivePIDs: Set<pid_t>
    private var latestBuffer: CVPixelBuffer?
    private var latestBufferAt = -Double.infinity
    private var minValidFrameAt = -Double.infinity
    private var current: [UInt8]?
    private var base: [UInt8]?
    private var recent: [(at: Double, tiles: Set<Int>)] = []
    private var lastChange = -Double.infinity

    init(sensitivePIDs: Set<pid_t>) {
      self.sensitivePIDs = sensitivePIDs
      super.init()
    }

    var hasFrame: Bool { lock.withLock { current != nil } }
    var changedAt: Double { lock.withLock { lastChange } }

    func mark() { lock.withLock { base = current } }

    func invalidateFrame() {
      let now = ProcessInfo.processInfo.systemUptime
      lock.withLock {
        minValidFrameAt = max(minValidFrameAt, now)
      }
    }

    func latestPixelBuffer(maxAgeMs: Int) -> CVPixelBuffer? {
      let now = ProcessInfo.processInfo.systemUptime
      return lock.withLock {
        guard let pb = latestBuffer,
          latestBufferAt >= minValidFrameAt,
          (now - latestBufferAt) * 1000.0 <= Double(maxAgeMs)
        else {
          return nil
        }
        return pb
      }
    }

    func changedSinceMark() -> Bool? {
      lock.withLock {
        guard let base, let current else { return nil }
        let tiles = ScreenWatch.changedTiles(
          prev: base, cur: current, width: ScreenWatch.width, height: ScreenWatch.height)
        let history = recent.map(\.tiles)
        let filtered = ScreenWatch.withoutMotion(tiles, recent: history)
        guard !filtered.isEmpty else { return false }
        return !ScreenWatch.isCaretSliver(filtered, gridCols: ScreenWatch.gridX, recent: history)
      }
    }

    func stream(
      _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
      of type: SCStreamOutputType
    ) {
      guard type == .screen else { return }
      let now = ProcessInfo.processInfo.systemUptime
      let attachments =
        CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]]
      if let statusRaw = attachments?.first?[.status] as? Int,
        let status = SCFrameStatus(rawValue: statusRaw)
      {
        switch status {
        case .idle:
          lock.withLock {
            if latestBuffer != nil, now - minValidFrameAt >= 0.06 {
              latestBufferAt = now
            }
            recent.append((now, Set<Int>()))
            recent.removeAll { now - $0.at > 1.8 }
          }
          return
        case .suspended, .stopped, .blank:
          lock.withLock {
            latestBuffer = nil
            latestBufferAt = -Double.infinity
          }
          return
        case .started:
          return
        case .complete:
          break
        @unknown default:
          return
        }
      }
      guard let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
      CVPixelBufferLockBaseAddress(pixels, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
      let srcW = CVPixelBufferGetWidth(pixels)
      let srcH = CVPixelBufferGetHeight(pixels)
      let dstW = ScreenWatch.width
      let dstH = ScreenWatch.height
      guard srcW >= dstW, srcH >= dstH,
        let raw = CVPixelBufferGetBaseAddress(pixels)
      else { return }
      let bytes = raw.assumingMemoryBound(to: UInt8.self)
      let stride = CVPixelBufferGetBytesPerRow(pixels)
      // Downsample green-channel luma directly to 320x180 while retaining the full CVPixelBuffer zero-copy.
      let next = [UInt8](unsafeUninitializedCapacity: dstW * dstH) { out, count in
        for y in 0..<dstH {
          let sy = (y * srcH) / dstH
          let row = bytes + sy * stride
          for x in 0..<dstW {
            let sx = (x * srcW) / dstW
            out[y * dstW + x] = row[sx * 4 + 1]
          }
        }
        count = dstW * dstH
      }
      lock.withLock {
        latestBuffer = pixels
        latestBufferAt = now
        defer { current = next }
        guard let current else { return }
        let tiles = ScreenWatch.changedTiles(prev: current, cur: next, width: dstW, height: dstH)
        if !tiles.isEmpty, let prev = recent.last, !prev.tiles.isEmpty, now - prev.at > 0.18 {
          recent.append((now - 0.05, Set<Int>()))
        }
        let history = recent.map(\.tiles)
        let filtered = ScreenWatch.withoutMotion(tiles, recent: history)
        let isCaret = ScreenWatch.isCaretSliver(
          filtered, gridCols: ScreenWatch.gridX, recent: history)
        recent.append((now, tiles))
        recent.removeAll { now - $0.at > 1.8 }
        if !filtered.isEmpty && !isCaret {
          lastChange = now
        }
      }
    }
  }

  /// Marks any previously buffered ring frame as pre-action so follow-up captures wait for a fresh
  /// post-action compositor frame (or fall back seamlessly to `SCScreenshotManager`).
  func invalidateLatestFrame() {
    sink?.invalidateFrame()
  }

  /// Materializes a fresh full-resolution `CGImage` directly from the zero-copy `CVPixelBuffer` ring
  /// (~2–5 ms) if the running stream matches `displayID`, has current sensitive-app exclusions, and
  /// was confirmed fresh within `maxAgeMs`. Returns nil to fall back to `SCScreenshotManager`.
  func latestFrame(forDisplay wantedID: CGDirectDisplayID, maxAgeMs: Int = 140) -> CGImage? {
    guard stream != nil, displayID == wantedID, let sink else { return nil }
    guard sink.sensitivePIDs == PrivacyShield.activeSensitivePIDs() else { return nil }
    guard let pb = sink.latestPixelBuffer(maxAgeMs: maxAgeMs) else { return nil }
    var cgOut: CGImage?
    guard VTCreateCGImageFromCVPixelBuffer(pb, options: nil, imageOut: &cgOut) == noErr else {
      return nil
    }
    return cgOut
  }

  private func applyFrameRate(high: Bool) async {
    guard let stream, let config = streamConfig, high != highFPS else { return }
    config.minimumFrameInterval = CMTime(value: 1, timescale: high ? 12 : 2)
    highFPS = high
    try? await stream.updateConfiguration(config)
  }

  private func scheduleIdleDrop(delayMs: Int = 400) {
    idleDropTask?.cancel()
    idleDropTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(delayMs))
      guard let self, !Task.isCancelled, self.settleBoostDepth == 0 else { return }
      await self.applyFrameRate(high: false)
    }
  }

  private func start(_ target: CaptureTarget, highFPS wantHighFPS: Bool = false) async throws
    -> Sink
  {
    let activeSensitive = PrivacyShield.activeSensitivePIDs()
    if let sink, stream != nil,
      (target.displayID == nil || displayID == target.displayID),
      sink.sensitivePIDs == activeSensitive
    {
      if wantHighFPS {
        idleDropTask?.cancel()
        await applyFrameRate(high: true)
      }
      return sink
    }
    stop()
    let (id, filter) = try await Snapshot.displayFilter(for: target.displayID)
    let area = filter.contentRect.size
    let aspect = max(area.width, area.height) / max(1, min(area.width, area.height))
    let effMaxDim: CGFloat = aspect > 2.2 ? 2048 : 1440
    let scale = min(effMaxDim / max(area.width, area.height), CGFloat(filter.pointPixelScale))
    let streamW = max(Self.width, Int((area.width * scale).rounded())) & ~1
    let streamH = max(Self.height, Int((area.height * scale).rounded())) & ~1
    let config = SCStreamConfiguration()
    config.width = max(Self.width, streamW)
    config.height = max(Self.height, streamH)
    config.scalesToFit = true
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: wantHighFPS ? 12 : 2)
    config.queueDepth = 3
    config.showsCursor = false
    config.capturesAudio = false
    let sink = Sink(sensitivePIDs: activeSensitive)
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    try stream.addStreamOutput(
      sink, type: .screen,
      sampleHandlerQueue: DispatchQueue(label: "dev.zip.watch", qos: .userInitiated))
    try await stream.startCapture()
    self.stream = stream
    self.streamConfig = config
    self.sink = sink
    self.highFPS = wantHighFPS
    displayID = target.displayID ?? id
    for _ in 0..<25 where !sink.hasFrame { try await Task.sleep(for: .milliseconds(8)) }
    return sink
  }

  func stop() {
    idleDropTask?.cancel()
    idleDropTask = nil
    settleBoostDepth = 0
    highFPS = false
    if let stream { Task { try? await stream.stopCapture() } }
    stream = nil
    streamConfig = nil
    sink = nil
    displayID = nil
    markedAXTick = 0
    axTracker.stopAll()
  }

  /// Remember the screen and frontmost AX state as they are before the next steps, boosting capture
  /// to ~12 FPS so changes and follow-up captures stay fresh.
  func mark(_ target: CaptureTarget) async throws -> Bool {
    if let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier {
      axTracker.ensureObserving(pid: frontPID)
    }
    let sink = try await start(target, highFPS: true)
    sink.mark()
    markedAXTick = axTracker.tick
    scheduleIdleDrop(delayMs: 2500)
    return sink.hasFrame
  }

  func settle(
    _ target: CaptureTarget, quietMs: Int, idleMs: Int, ceilingMs: Int, sinceMark: Bool,
    stopOnChange: Bool = false
  ) async throws -> Packet {
    settleBoostDepth += 1
    idleDropTask?.cancel()
    defer {
      settleBoostDepth = max(0, settleBoostDepth - 1)
      if settleBoostDepth == 0 { scheduleIdleDrop(delayMs: 400) }
    }
    if let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier {
      axTracker.ensureObserving(pid: frontPID)
    }
    let sink = try await start(target, highFPS: true)
    let began = ProcessInfo.processInfo.systemUptime
    let startAXTick = axTracker.tick
    let quiet = Double(max(40, min(1000, quietMs))) / 1000
    let idle = Double(max(60, min(1500, idleMs))) / 1000
    let ceiling = Double(max(120, min(4000, ceilingMs))) / 1000
    var result = "ceiling"
    while ProcessInfo.processInfo.systemUptime - began < ceiling {
      try await Task.sleep(for: .milliseconds(12))
      let axDelta = sinceMark ? (axTracker.tick &- markedAXTick) : (axTracker.tick &- startAXTick)
      let axChanged = axDelta > 0
      if sinceMark && stopOnChange && (sink.changedSinceMark() == true || axChanged) {
        result = "changed"
        break
      }
      let now = ProcessInfo.processInfo.systemUptime
      let lastActivity = max(sink.changedAt, axTracker.lastMutationAt)
      let reacted = lastActivity > began - 0.35 || axTracker.tick > startAXTick
      if reacted ? now - max(lastActivity, began - 0.05) >= quiet : now - began >= idle {
        result = reacted ? "settled" : "idle"
        break
      }
    }
    var reply: Packet = [
      "result": result,
      "ms": Int((ProcessInfo.processInfo.systemUptime - began) * 1000),
      "ax_mutations": Int(axTracker.tick &- (sinceMark ? markedAXTick : startAXTick)),
    ]
    if sinceMark {
      let pxChanged = sink.changedSinceMark()
      let axChanged = axTracker.tick > markedAXTick
      if let pxChanged {
        reply["changed_since_mark"] = pxChanged || axChanged
      } else if axChanged {
        reply["changed_since_mark"] = true
      }
    }
    return reply
  }
}

private final class AudioWatchSink: NSObject, SCStreamOutput, @unchecked Sendable {
  private let lock = NSLock()
  private var bufferCount = 0
  private var activeBuffers = 0
  private var peakRms: Double = 0
  private var sumRms: Double = 0
  private var speechRequest: SFSpeechAudioBufferRecognitionRequest?

  init(speechRequest: SFSpeechAudioBufferRecognitionRequest?) {
    self.speechRequest = speechRequest
    super.init()
  }

  func detachSpeech() {
    lock.lock()
    speechRequest = nil
    lock.unlock()
  }

  func stats() -> (bufferCount: Int, activeBuffers: Int, peakRms: Double, avgRms: Double) {
    lock.lock()
    let out = (
      bufferCount, activeBuffers, peakRms,
      bufferCount > 0 ? sumRms / Double(bufferCount) : 0.0
    )
    lock.unlock()
    return out
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .audio, CMSampleBufferDataIsReady(sampleBuffer) else { return }
    let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
    guard numSamples > 0,
      let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc)?.pointee
    else { return }

    var ablSize = 0
    CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sampleBuffer, bufferListSizeNeededOut: &ablSize, bufferListOut: nil, bufferListSize: 0,
      blockBufferAllocator: nil, blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: nil)
    guard ablSize >= MemoryLayout<AudioBufferList>.size else { return }
    let rawPtr = UnsafeMutableRawPointer.allocate(
      byteCount: ablSize, alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { rawPtr.deallocate() }
    let ablPtr = rawPtr.assumingMemoryBound(to: AudioBufferList.self)
    var blockBuf: CMBlockBuffer?
    let st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sampleBuffer, bufferListSizeNeededOut: nil, bufferListOut: ablPtr, bufferListSize: ablSize,
      blockBufferAllocator: kCFAllocatorDefault, blockBufferMemoryAllocator: kCFAllocatorDefault,
      flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, blockBufferOut: &blockBuf)
    guard st == noErr else { return }

    let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48000.0
    guard
      let monoFmt = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
      let monoBuf = AVAudioPCMBuffer(
        pcmFormat: monoFmt, frameCapacity: AVAudioFrameCount(numSamples)),
      let dst = monoBuf.floatChannelData?[0]
    else { return }
    monoBuf.frameLength = AVAudioFrameCount(numSamples)

    let bufs = UnsafeMutableAudioBufferListPointer(ablPtr)
    let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
    let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
    let channels = max(1, Int(asbd.mChannelsPerFrame))

    var sumSq: Double = 0
    if isFloat && isNonInterleaved && !bufs.isEmpty {
      let chCount = bufs.count
      let invCh = Float(1.0 / Double(chCount))
      for i in 0..<numSamples { dst[i] = 0 }
      for b in bufs {
        guard let ptr = b.mData else { continue }
        let count = min(numSamples, Int(b.mDataByteSize) / MemoryLayout<Float>.size)
        let src = ptr.assumingMemoryBound(to: Float.self)
        for i in 0..<count { dst[i] += src[i] * invCh }
      }
      for i in 0..<numSamples {
        let s = Double(dst[i])
        sumSq += s * s
      }
    } else if isFloat, let first = bufs.first, let ptr = first.mData {
      let totalFloats = Int(first.mDataByteSize) / MemoryLayout<Float>.size
      let src = ptr.assumingMemoryBound(to: Float.self)
      let frames = min(numSamples, totalFloats / channels)
      let invCh = Float(1.0 / Double(channels))
      for i in 0..<frames {
        var acc: Float = 0
        for c in 0..<channels { acc += src[i * channels + c] }
        let v = acc * invCh
        dst[i] = v
        sumSq += Double(v) * Double(v)
      }
      monoBuf.frameLength = AVAudioFrameCount(frames)
    } else if let first = bufs.first, let ptr = first.mData {
      let totalShorts = Int(first.mDataByteSize) / MemoryLayout<Int16>.size
      let src = ptr.assumingMemoryBound(to: Int16.self)
      let frames = min(numSamples, totalShorts / channels)
      let inv = Float(1.0 / (32768.0 * Double(channels)))
      for i in 0..<frames {
        var acc: Float = 0
        for c in 0..<channels { acc += Float(src[i * channels + c]) }
        let v = acc * inv
        dst[i] = v
        sumSq += Double(v) * Double(v)
      }
      monoBuf.frameLength = AVAudioFrameCount(frames)
    }

    let frameCount = Int(monoBuf.frameLength)
    guard frameCount > 0 else { return }
    let rms = sqrt(sumSq / Double(frameCount))

    lock.lock()
    bufferCount += 1
    sumRms += rms
    if rms > peakRms { peakRms = rms }
    if rms > 0.0025 { activeBuffers += 1 }
    let req = speechRequest
    lock.unlock()

    req?.append(monoBuf)
  }
}

private final class TranscriptBox: @unchecked Sendable {
  private let lock = NSLock()
  private var text = ""
  private var final = false
  func update(_ value: String, isFinal: Bool) {
    lock.lock()
    if !value.isEmpty { text = value }
    if isFinal { final = true }
    lock.unlock()
  }
  func snapshot() -> (text: String, isFinal: Bool) {
    lock.lock()
    let out = (text, final)
    lock.unlock()
    return out
  }
}

enum MediaWatcher {
  struct Storyboard {
    let jpeg: Data
    let width: Int
    let height: Int
    let grid: String
    let motion: Double
    let frameDiffs: [Double]
  }

  private static func luminanceThumb(_ cg: CGImage, w: Int = 48, h: Int = 27) -> [UInt8]? {
    var buf = [UInt8](repeating: 0, count: w * h * 4)
    guard
      let ctx = CGContext(
        data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    ctx.interpolationQuality = .low
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    var lum = [UInt8](repeating: 0, count: w * h)
    for i in 0..<(w * h) {
      let o = i * 4
      let r = Int(buf[o]) * 77
      let g = Int(buf[o + 1]) * 150
      let b = Int(buf[o + 2]) * 29
      lum[i] = UInt8((r + g + b) >> 8)
    }
    return lum
  }

  static func composeStoryboard(
    _ items: [(image: CGImage, label: String)], maxDim: CGFloat = 1440, quality: CGFloat = 0.72
  ) throws -> Storyboard {
    guard let first = items.first else { throw SightError.file }
    let n = items.count
    let thumbs = items.compactMap { luminanceThumb($0.image) }
    var diffs: [Double] = []
    if thumbs.count >= 2 {
      for i in 1..<thumbs.count {
        let a = thumbs[i - 1]
        let b = thumbs[i]
        let cnt = min(a.count, b.count)
        guard cnt > 0 else { continue }
        var sum = 0
        for k in 0..<cnt { sum += abs(Int(a[k]) - Int(b[k])) }
        let d = Double(sum) / (Double(cnt) * 255.0)
        diffs.append((d * 1000).rounded() / 1000)
      }
    }
    let avgMotion = diffs.isEmpty ? 0.0 : diffs.reduce(0, +) / Double(diffs.count)

    let cols = n == 1 ? 1 : (n == 2 || n == 4 ? 2 : 3)
    let rows = (n + cols - 1) / cols
    let gap = 4
    let aspect = max(
      0.45, min(2.8, Double(first.image.width) / Double(max(1, first.image.height))))
    let cap = Int(max(480, min(1800, maxDim)))
    let maxTileW = max(160, (cap - (cols + 1) * gap) / cols)
    let maxTileH = max(90, (cap - (rows + 1) * gap) / rows)
    let tileW: Int
    let tileH: Int
    if Int(Double(maxTileW) / aspect) <= maxTileH {
      tileW = maxTileW
      tileH = max(90, Int((Double(maxTileW) / aspect).rounded()))
    } else {
      tileH = maxTileH
      tileW = max(160, Int((Double(maxTileH) * aspect).rounded()))
    }
    let totalW = cols * tileW + (cols + 1) * gap
    let totalH = rows * tileH + (rows + 1) * gap

    guard
      let cgCtx = CGContext(
        data: nil, width: totalW, height: totalH, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { throw SightError.file }

    cgCtx.interpolationQuality = .high
    cgCtx.setFillColor(CGColor(red: 0.07, green: 0.08, blue: 0.10, alpha: 1))
    cgCtx.fill(CGRect(x: 0, y: 0, width: totalW, height: totalH))

    let fontSize: CGFloat = tileW >= 420 ? 15 : 13
    let ctFont = CTFontCreateUIFontForLanguage(.system, fontSize, nil)
      ?? CTFontCreateWithName("Helvetica-Bold" as CFString, fontSize, nil)
    let ctAttrs: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): ctFont,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(
        red: 1, green: 1, blue: 1, alpha: 1),
    ]
    for (idx, item) in items.enumerated() {
      let col = idx % cols
      let row = idx / cols
      let tx = CGFloat(gap + col * (tileW + gap))
      let ty = CGFloat(totalH - gap - (row + 1) * tileH - row * gap)
      let cell = CGRect(x: tx, y: ty, width: CGFloat(tileW), height: CGFloat(tileH))
      cgCtx.draw(item.image, in: cell)

      let attrStr = NSAttributedString(string: item.label, attributes: ctAttrs)
      let line = CTLineCreateWithAttributedString(attrStr)
      var ascent: CGFloat = 0
      var descent: CGFloat = 0
      var leading: CGFloat = 0
      let textW = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
      let padX: CGFloat = 8
      let padY: CGFloat = 4
      let bw = min(cell.width - 12, ceil(textW) + padX * 2)
      let bh = ceil(ascent + descent) + padY * 2
      let badgeRect = CGRect(x: tx + 6, y: ty + CGFloat(tileH) - bh - 6, width: bw, height: bh)
      let pillPath = CGPath(
        roundedRect: badgeRect, cornerWidth: 5, cornerHeight: 5, transform: nil)
      cgCtx.setFillColor(CGColor(red: 0.04, green: 0.05, blue: 0.07, alpha: 0.84))
      cgCtx.addPath(pillPath)
      cgCtx.fillPath()
      cgCtx.textMatrix = .identity
      cgCtx.textPosition = CGPoint(x: badgeRect.minX + padX, y: badgeRect.minY + padY + descent)
      CTLineDraw(line, cgCtx)
    }

    guard let outCg = cgCtx.makeImage() else { throw SightError.file }
    let jpeg = try Snapshot.jpegData(outCg, quality: quality)
    return Storyboard(
      jpeg: jpeg, width: totalW, height: totalH, grid: "\(cols)x\(rows)",
      motion: (avgMotion * 1000).rounded() / 1000, frameDiffs: diffs)
  }

  @MainActor static func watch(
    duration: Double = 5.0, frames: Int = 6, listen: Bool = true, roi: CGRect? = nil,
    maxDim: CGFloat = 1440, quality: CGFloat = 0.72, target: CaptureTarget,
    onStatus: (@MainActor (String) -> Void)? = nil
  ) async throws -> Packet {
    let dur = min(18.0, max(1.2, duration))
    let count = min(9, max(2, frames))
    let outMaxDim = min(1600, max(768, maxDim))

    let filter: SCContentFilter
    if target.isDisplay {
      let (_, dispFilter) = try await Snapshot.displayFilter(for: target.displayID)
      filter = dispFilter
    } else if let targetFilter = target.filter {
      filter = targetFilter
    } else {
      throw SightError.window
    }
    let area = filter.contentRect.size
    guard area.width > 1, area.height > 1 else { throw SightError.window }

    let tileTargetMax: CGFloat = count <= 4 ? 760 : 540
    let shotConfig = SCStreamConfiguration()
    if let roi, roi.width > 1, roi.height > 1 {
      let sx = area.width * max(0, min(1000, roi.minX)) / 1000
      let sy = area.height * max(0, min(1000, roi.minY)) / 1000
      let sw = max(16, min(area.width - sx, area.width * roi.width / 1000))
      let sh = max(16, min(area.height - sy, area.height * roi.height / 1000))
      shotConfig.sourceRect = CGRect(x: sx, y: sy, width: sw, height: sh)
      shotConfig.scalesToFit = true
      let scale = min(tileTargetMax / max(sw, sh), CGFloat(filter.pointPixelScale))
      shotConfig.width = max(160, Int(sw * scale))
      shotConfig.height = max(100, Int(sh * scale))
    } else {
      let scale = min(tileTargetMax / max(area.width, area.height), CGFloat(filter.pointPixelScale))
      shotConfig.width = max(160, Int(area.width * scale))
      shotConfig.height = max(100, Int(area.height * scale))
    }
    shotConfig.showsCursor = false
    shotConfig.capturesAudio = false

    var audioStream: SCStream?
    var audioSink: AudioWatchSink?
    var speechReq: SFSpeechAudioBufferRecognitionRequest?
    var speechTask: SFSpeechRecognitionTask?
    let transcriptBox = TranscriptBox()
    var speechState = listen ? "unavailable" : "disabled"
    var audioStreamFailed = false

    if listen {
      if let recognizer = SFSpeechRecognizer(locale: .current),
        recognizer.supportsOnDeviceRecognition
      {
        var auth = SFSpeechRecognizer.authorizationStatus()
        let hasSpeechPlist =
          Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil
        // Only trigger the macOS TCC Speech prompt when launched directly as a GUI app (ppid == 1),
        // because subshell launches inherit the parent terminal's Info.plist and abort under TCC.
        if auth == .notDetermined && hasSpeechPlist && getppid() == 1 {
          SFSpeechRecognizer.requestAuthorization { _ in }
          try? await Task.sleep(for: .milliseconds(180))
          auth = SFSpeechRecognizer.authorizationStatus()
        }
        if auth == .authorized && recognizer.isAvailable {
          let req = SFSpeechAudioBufferRecognitionRequest()
          req.requiresOnDeviceRecognition = true
          req.shouldReportPartialResults = true
          req.addsPunctuation = true
          speechReq = req
          speechTask = recognizer.recognitionTask(with: req) { result, _ in
            if let result {
              transcriptBox.update(
                result.bestTranscription.formattedString, isFinal: result.isFinal)
            }
          }
          speechState = "ready"
        } else if auth == .notDetermined {
          speechState = hasSpeechPlist && getppid() == 1 ? "permission_prompted" : "permission_needed"
        } else {
          speechState = "permission_denied"
        }
      }

      let sink = AudioWatchSink(speechRequest: speechReq)
      audioSink = sink
      let audioConfig = SCStreamConfiguration()
      audioConfig.width = 320
      audioConfig.height = 180
      audioConfig.minimumFrameInterval = CMTime(value: 1, timescale: 2)
      audioConfig.showsCursor = false
      audioConfig.capturesAudio = true
      audioConfig.excludesCurrentProcessAudio = true
      audioConfig.sampleRate = 48000
      audioConfig.channelCount = 2
      let audioQueue = DispatchQueue(label: "dev.zip.media.audio", qos: .userInitiated)
      let stream = SCStream(filter: filter, configuration: audioConfig, delegate: nil)
      do {
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: audioQueue)
        try stream.addStreamOutput(sink, type: .audio, sampleHandlerQueue: audioQueue)
        try await stream.startCapture()
        audioStream = stream
      } catch {
        audioStreamFailed = true
        sink.detachSpeech()
        speechReq?.endAudio()
        speechTask?.cancel()
        speechReq = nil
        speechTask = nil
      }
    }

    var captured: [(image: CGImage, label: String)] = []
    let t0 = ProcessInfo.processInfo.systemUptime
    let stepSec = dur / Double(max(1, count - 1))
    let gateMark = InputGate.instructions
    var watchInterrupted = false

    do {
      for i in 0..<count {
        try Task.checkCancellation()
        if InputGate.closed || InputGate.instructions != gateMark {
          watchInterrupted = true
          break
        }
        let targetT = t0 + Double(i) * stepSec
        while true {
          try Task.checkCancellation()
          if InputGate.closed || InputGate.instructions != gateMark {
            watchInterrupted = true
            break
          }
          let rem = targetT - ProcessInfo.processInfo.systemUptime
          if rem <= 0.015 { break }
          try await Task.sleep(for: .milliseconds(Int(min(0.12, rem) * 1000)))
        }
        if watchInterrupted { break }
        onStatus?(listen ? "Watching & listening (\(i + 1)/\(count))…" : "Watching live (\(i + 1)/\(count))…")
        let img = try await SCScreenshotManager.captureImage(
          contentFilter: filter, configuration: shotConfig)
        let rel = max(0, ProcessInfo.processInfo.systemUptime - t0)
        captured.append((image: img, label: String(format: "#%d +%.1fs", i + 1, rel)))
      }
    } catch {
      audioSink?.detachSpeech()
      if let s = audioStream { try? await s.stopCapture() }
      speechReq?.endAudio()
      speechTask?.cancel()
      throw error
    }
    if watchInterrupted {
      audioSink?.detachSpeech()
      if let s = audioStream { try? await s.stopCapture() }
      speechReq?.endAudio()
      speechTask?.cancel()
      return ["interrupted": true, "frames_captured": captured.count]
    }

    let actualDuration = max(0.1, ProcessInfo.processInfo.systemUptime - t0)
    audioSink?.detachSpeech()
    if let s = audioStream { try? await s.stopCapture() }
    speechReq?.endAudio()

    let stats =
      audioSink?.stats() ?? (bufferCount: 0, activeBuffers: 0, peakRms: 0.0, avgRms: 0.0)
    if speechTask != nil && stats.activeBuffers > 0 {
      for _ in 0..<10 {
        if transcriptBox.snapshot().isFinal { break }
        try? await Task.sleep(for: .milliseconds(75))
      }
    }
    speechTask?.cancel()

    let transcript = transcriptBox.snapshot().text.trimmingCharacters(in: .whitespacesAndNewlines)
    let audioActive = stats.activeBuffers > 0
    let audioDb =
      stats.peakRms > 1e-6 ? ((20.0 * log10(stats.peakRms)) * 10).rounded() / 10 : -96.0
    let audioStatus: String
    if !listen {
      audioStatus = "disabled"
    } else if audioStreamFailed {
      audioStatus = "capture_unavailable"
    } else if !transcript.isEmpty {
      audioStatus = "ok"
    } else if !audioActive {
      audioStatus = "silent"
    } else if speechState == "permission_denied" || speechState == "permission_prompted"
      || speechState == "permission_needed"
    {
      audioStatus = "speech_" + speechState
    } else if speechState == "unavailable" {
      audioStatus = "speech_unavailable"
    } else {
      audioStatus = "music_or_non_speech"
    }

    let board = try composeStoryboard(captured, maxDim: outMaxDim, quality: quality)
    return [
      "image": "data:image/jpeg;base64," + board.jpeg.base64EncodedString(),
      "duration_s": (actualDuration * 10).rounded() / 10,
      "frames_captured": captured.count,
      "grid": board.grid,
      "width": board.width,
      "height": board.height,
      "timestamps": captured.map { $0.label },
      "motion": board.motion,
      "frame_diffs": board.frameDiffs,
      "video_moving": board.motion > 0.012,
      "audio_captured": stats.bufferCount > 0,
      "audio_active": audioActive,
      "audio_db": audioDb,
      "audio_status": audioStatus,
      "audio_transcript": String(transcript.prefix(3000)),
    ]
  }
}

private struct CaptionBubbleView: View {
  let text: String
  let timingMs: Int?
  let maxWidth: CGFloat
  var body: some View {
    HStack(spacing: 9) {
      Capsule()
        .fill(Color.accentColor)
        .frame(width: 3, height: 18)
      VStack(alignment: .leading, spacing: 2) {
        MarkdownInline(text)
          .font(.system(size: 13.5, weight: .medium))
          .foregroundStyle(.primary)
          .lineLimit(3)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
        if let ms = timingMs {
          Text("· \(ms) ms")
            .font(.caption2.monospacedDigit())
            .foregroundStyle(.secondary)
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 9)
    .frame(maxWidth: maxWidth, alignment: .leading)
    .fixedSize()
    .glassEffect(.regular, in: .rect(cornerRadius: 18))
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
    _ text: String, timingMs: Int? = nil, persistent: Bool = false, avoid: CGRect? = nil
  ) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let screen = NSScreen.main ?? NSScreen.screens.first else {
      dismiss()
      return
    }
    currentText = trimmed
    fadeTask?.cancel()

    let area = screen.visibleFrame
    let maxW: CGFloat = min(460, area.width - 48)
    let display = String(trimmed.prefix(280))

    let p =
      panel
      ?? {
        let win = NSPanel(
          contentRect: CGRect(x: 0, y: 0, width: 320, height: 42),
          styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
          backing: .buffered, defer: false)
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = true
        win.hidesOnDeactivate = false
        win.ignoresMouseEvents = true
        win.level = .floating
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel = win
        return win
      }()

    let host = NSHostingView(
      rootView: CaptionBubbleView(text: display, timingMs: timingMs, maxWidth: maxW))
    let fitted = host.fittingSize
    let w = min(maxW, max(160, ceil(fitted.width)))
    let h = min(110, max(36, ceil(fitted.height)))
    host.frame = CGRect(x: 0, y: 0, width: w, height: h)
    p.contentView = host

    // Place cleanly at bottom-center (subtitle slot), away from the menu bar and Zip's top-right panel.
    var frame = CGRect(
      x: round(area.midX - w / 2),
      y: round(area.minY + 34),
      width: w,
      height: h)
    if let avoid, !avoid.isEmpty, frame.insetBy(dx: -12, dy: -12).intersects(avoid) {
      let leftX = max(area.minX + 18, avoid.minX - w - 18)
      frame.origin.x = round(leftX)
    }
    p.setFrame(frame, display: true)
    p.alphaValue = 1
    p.orderFrontRegardless()

    if !persistent {
      fadeTask = Task { @MainActor [weak self] in
        try? await Task.sleep(for: .seconds(6))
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

/// Pre-compiled in-memory NSAppleScript bridge for ultra-fast Chrome JS evaluation (~10-17ms vs ~220ms osascript spawn).
/// Compiles lazily on first real Chrome call; never touches Chrome unless explicitly invoked.
actor ChromeFast {
  static let shared = ChromeFast()
  private var compiledEval: NSAppleScript?
  func evalJs(_ js: String) -> String? {
    if compiledEval == nil {
      let src = """
        on evalJS(jsCode)
          tell application "Google Chrome"
            if (count of windows) = 0 then return ""
            return execute active tab of front window javascript jsCode
          end tell
        end evalJS
        """
      let sc = NSAppleScript(source: src)
      var err: NSDictionary?
      guard sc?.compileAndReturnError(&err) == true else { return nil }
      compiledEval = sc
    }
    guard let sc = compiledEval else { return nil }
    // kASAppleScriptSuite ('ascr'), kASSubroutineEvent ('psbr'), keyASSubroutineName ('snam')
    let evt = NSAppleEventDescriptor(
      eventClass: 0x6173_6372,
      eventID: 0x7073_6272,
      targetDescriptor: NSAppleEventDescriptor.null(),
      returnID: AEReturnID(kAutoGenerateReturnID),
      transactionID: AETransactionID(kAnyTransactionID))
    evt.setParam(NSAppleEventDescriptor(string: "evaljs"), forKeyword: 0x736E_616D)
    let params = NSAppleEventDescriptor.list()
    params.insert(NSAppleEventDescriptor(string: js), at: 1)
    evt.setParam(params, forKeyword: AEKeyword(keyDirectObject))
    var err: NSDictionary?
    let out = sc.executeAppleEvent(evt, error: &err)
    if err != nil { return nil }
    return out.stringValue ?? ""
  }
}

/// Pre-compiled in-memory NSAppleScript bridge for ultra-fast Safari JS evaluation (~10-17ms).
/// Compiles lazily on first real Safari call; never touches Safari unless explicitly invoked.
actor SafariFast {
  static let shared = SafariFast()
  private var compiledEval: NSAppleScript?
  func evalJs(_ js: String) -> String? {
    if compiledEval == nil {
      let src = """
        on evalJS(jsCode)
          tell application "Safari"
            if (count of windows) = 0 then return ""
            return do JavaScript jsCode in current tab of front window
          end tell
        end evalJS
        """
      let sc = NSAppleScript(source: src)
      var err: NSDictionary?
      guard sc?.compileAndReturnError(&err) == true else { return nil }
      compiledEval = sc
    }
    guard let sc = compiledEval else { return nil }
    let evt = NSAppleEventDescriptor(
      eventClass: 0x6173_6372,
      eventID: 0x7073_6272,
      targetDescriptor: NSAppleEventDescriptor.null(),
      returnID: AEReturnID(kAutoGenerateReturnID),
      transactionID: AETransactionID(kAnyTransactionID))
    evt.setParam(NSAppleEventDescriptor(string: "evaljs"), forKeyword: 0x736E_616D)
    let params = NSAppleEventDescriptor.list()
    params.insert(NSAppleEventDescriptor(string: js), at: 1)
    evt.setParam(params, forKeyword: AEKeyword(keyDirectObject))
    var err: NSDictionary?
    let out = sc.executeAppleEvent(evt, error: &err)
    if err != nil { return nil }
    return out.stringValue ?? ""
  }
}

/// Passive Escape barge-in monitor filtering out Zip's synthetic CGEvents (`0x5A495021`).
@MainActor final class PhysicalInputGuard {
  private static let ownPID = Int64(ProcessInfo.processInfo.processIdentifier)
  private var globalKey: Any?
  private var localKey: Any?

  func start(onEscape: @escaping @MainActor () -> Void) {
    stop()
    guard Bundle.main.bundleIdentifier != "dev.zip.test" else { return }
    globalKey = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown]) { event in
      guard event.keyCode == 53, !Self.isSynthetic(event) else { return }
      Task { @MainActor in onEscape() }
    }
    localKey = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { event in
      if event.keyCode == 53, !Self.isSynthetic(event) {
        Task { @MainActor in onEscape() }
        return nil
      }
      return event
    }
  }

  func stop() {
    if let m = globalKey { NSEvent.removeMonitor(m) }
    if let m = localKey { NSEvent.removeMonitor(m) }
    globalKey = nil
    localKey = nil
  }

  private static func isSynthetic(_ event: NSEvent) -> Bool {
    guard let cg = event.cgEvent else { return false }
    if cg.getIntegerValueField(.eventSourceUserData) == ZipSyntheticInput.marker { return true }
    let pid = cg.getIntegerValueField(.eventSourceUnixProcessID)
    return pid > 0 && pid == ownPID
  }
}

/// Zero-Finder native file drag-and-drop via NSDraggingSession (inspired by Cloudglide's FileDragSource).
@MainActor final class FileDragSourcePanel: NSObject, NSDraggingSource {
  enum Phase: Equatable {
    case idle, pressed, dragging, ended(NSDragOperation)
  }
  private(set) var phase: Phase = .idle
  private let fileURLs: [URL]
  private let panel: NSPanel
  private static let side: CGFloat = 56

  init(fileURLs: [URL], center: CGPoint) {
    self.fileURLs = fileURLs
    let primaryH = NSScreen.screens.first?.frame.height ?? 900
    let origin = NSPoint(x: center.x - Self.side / 2, y: primaryH - center.y - Self.side / 2)
    panel = NSPanel(
      contentRect: NSRect(origin: origin, size: NSSize(width: Self.side, height: Self.side)),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    super.init()
    panel.isReleasedWhenClosed = false
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.level = .screenSaver
    panel.hidesOnDeactivate = false
    panel.becomesKeyOnlyIfNeeded = true
    panel.ignoresMouseEvents = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    panel.setAccessibilityElement(false)
    let view = FileDragView(frame: NSRect(x: 0, y: 0, width: Self.side, height: Self.side))
    view.icon = NSWorkspace.shared.icon(forFile: fileURLs.first?.path ?? "/")
    view.onPress = { [weak self] in if self?.phase == .idle { self?.phase = .pressed } }
    view.onDrag = { [weak self] ev, v in self?.beginSession(with: ev, from: v) }
    panel.contentView = view
  }

  func show() { panel.orderFrontRegardless() }
  func close() {
    panel.orderOut(nil)
    panel.close()
  }

  private func beginSession(with event: NSEvent, from view: NSView) {
    guard phase == .idle || phase == .pressed else { return }
    let sz = NSSize(width: 48, height: 48)
    let items: [NSDraggingItem] = fileURLs.enumerated().map { idx, url in
      let item = NSDraggingItem(pasteboardWriter: url as NSURL)
      let shift = CGFloat(min(idx, 4)) * 4
      let frame = NSRect(
        x: view.bounds.midX - sz.width / 2 + shift, y: view.bounds.midY - sz.height / 2 - shift,
        width: sz.width, height: sz.height)
      let img = NSWorkspace.shared.icon(forFile: url.path)
      img.size = sz
      item.setDraggingFrame(frame, contents: img)
      return item
    }
    let session = view.beginDraggingSession(with: items, event: event, source: self)
    session.animatesToStartingPositionsOnCancelOrFail = false
    session.draggingFormation = .pile
    phase = .dragging
  }

  func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
    context == .outsideApplication ? [.copy, .link, .generic] : []
  }
  func draggingSession(_ session: NSDraggingSession, willBeginAt screenPoint: NSPoint) {
    phase = .dragging
    panel.alphaValue = 0
    panel.ignoresMouseEvents = true
  }
  func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
    phase = .ended(operation)
  }
  func ignoreModifierKeys(for session: NSDraggingSession) -> Bool { true }
}

@MainActor private final class FileDragView: NSView {
  var icon: NSImage?
  var onPress: (() -> Void)?
  var onDrag: ((NSEvent, NSView) -> Void)?
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func draw(_ dirtyRect: NSRect) {
    NSColor.black.withAlphaComponent(0.28).setFill()
    NSBezierPath(roundedRect: bounds, xRadius: 12, yRadius: 12).fill()
    guard let icon else { return }
    icon.draw(in: NSRect(x: bounds.midX - 22, y: bounds.midY - 22, width: 44, height: 44))
  }
  override func mouseDown(with event: NSEvent) { onPress?() }
  override func mouseDragged(with event: NSEvent) { onDrag?(event, self) }
}

enum FileDragHelper {
  @MainActor static func drop(
    paths: [String], x: Double, y: Double, fromX: Double?, fromY: Double?, source: CaptureTarget
  ) async throws -> Packet {
    guard AXIsProcessTrusted() else { throw SightError.denied }
    let urls = paths.map { URL(fileURLWithPath: $0) }
    guard !urls.isEmpty else { return ["accepted": false, "detail": "No files provided."] }
    let b = source.bounds
    let target = CGPoint(
      x: b.minX + b.width * max(0, min(1000, x)) / 1000,
      y: b.minY + b.height * max(0, min(1000, y)) / 1000)
    let start: CGPoint
    if let fx = fromX, let fy = fromY {
      start = CGPoint(
        x: b.minX + b.width * max(0, min(1000, fx)) / 1000,
        y: b.minY + b.height * max(0, min(1000, fy)) / 1000)
    } else {
      let roomLeft = target.x - b.minX
      let sx = roomLeft >= 184 ? target.x - 160 : min(b.maxX - 28, target.x + 160)
      start = CGPoint(x: max(b.minX + 28, sx), y: max(b.minY + 28, min(b.maxY - 28, target.y)))
    }
    let panel = FileDragSourcePanel(fileURLs: urls, center: start)
    panel.show()
    defer { panel.close() }
    try await Task.sleep(for: .milliseconds(80))
    let evSrc = CGEventSource(stateID: .privateState)
    evSrc?.userData = ZipSyntheticInput.marker
    func post(_ type: CGEventType, _ pt: CGPoint, prev: CGPoint? = nil) {
      guard let ev = CGEvent(mouseEventSource: evSrc, mouseType: type, mouseCursorPosition: pt, mouseButton: .left) else { return }
      if let prev {
        ev.setIntegerValueField(.mouseEventDeltaX, value: Int64((pt.x - prev.x).rounded()))
        ev.setIntegerValueField(.mouseEventDeltaY, value: Int64((pt.y - prev.y).rounded()))
      }
      ev.setIntegerValueField(.mouseEventClickState, value: 1)
      ZipSyntheticInput.tag(ev)
      ev.post(tap: .cghidEventTap)
    }
    var pressed = false
    var lastPt = start
    do {
      post(.mouseMoved, start)
      try await Task.sleep(for: .milliseconds(50))
      post(.leftMouseDown, start)
      pressed = true
      try await Task.sleep(for: .milliseconds(110))
      let dist = hypot(target.x - start.x, target.y - start.y)
      let ux = dist >= 1 ? (target.x - start.x) / dist : 1
      let uy = dist >= 1 ? (target.y - start.y) / dist : 0
      for (i, d) in [2.0, 4.0, 7.0, 11.0].enumerated() {
        try Task.checkCancellation()
        let pt = CGPoint(x: start.x + ux * min(d, dist * 0.4), y: start.y + uy * min(d, dist * 0.4))
        post(.leftMouseDragged, pt, prev: lastPt)
        lastPt = pt
        try await Task.sleep(for: .milliseconds(i == 3 ? 140 : 16))
      }
      let steps = max(12, min(48, Int((dist / 18).rounded(.up))))
      let liftEnd = lastPt
      for i in 1...steps {
        try Task.checkCancellation()
        let t = Double(i) / Double(steps)
        let e = t * t * t * (t * (t * 6 - 15) + 10)
        let pt = i == steps ? target : CGPoint(
          x: liftEnd.x + (target.x - liftEnd.x) * e,
          y: liftEnd.y + (target.y - liftEnd.y) * e)
        post(.leftMouseDragged, pt, prev: lastPt)
        lastPt = pt
        try await Task.sleep(for: .milliseconds(9))
      }
      for (ox, oy) in [(3.0, 0.0), (0.0, 3.0), (-3.0, 0.0), (0.0, -3.0), (2.0, 2.0), (0.0, 0.0)] {
        try Task.checkCancellation()
        let pt = CGPoint(x: target.x + ox, y: target.y + oy)
        post(.leftMouseDragged, pt, prev: lastPt)
        lastPt = pt
        try await Task.sleep(for: .milliseconds(45))
      }
      try await Task.sleep(for: .milliseconds(240))
      post(.leftMouseUp, target)
      pressed = false
    } catch {
      if pressed {
        if panel.phase == .dragging {
          for down in [true, false] {
            if let esc = CGEvent(keyboardEventSource: evSrc, virtualKey: 53, keyDown: down) {
              ZipSyntheticInput.tag(esc)
              esc.post(tap: .cghidEventTap)
            }
          }
          try? await Task.sleep(for: .milliseconds(60))
        }
        post(.leftMouseUp, lastPt)
      }
      throw error
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 1.8
    var op: NSDragOperation?
    while ProcessInfo.processInfo.systemUptime < deadline {
      if case .ended(let resultOp) = panel.phase {
        op = resultOp
        break
      }
      try? await Task.sleep(for: .milliseconds(15))
    }
    let accepted = (op != nil && !(op?.isEmpty ?? true))
    return [
      "accepted": accepted,
      "operation": op?.rawValue ?? 0,
      "detail": accepted
        ? "Dropped \(urls.count) file(s); target accepted the drop."
        : "Target rejected the file drop (make sure a drop zone is visible or use the file picker).",
    ]
  }
}
