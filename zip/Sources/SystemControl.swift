import AppKit
import ApplicationServices
import Darwin
import Foundation
import IOKit.ps

/// Fast, safe native macOS host primitives for Zip's zero-LLM instant commands & Hybrid Fast-Fill.
/// All subprocesses use strict argv arrays (never shell or AppleScript string interpolation)
/// with bounded timeouts, and clipboard reads enforce Zip's API-key privacy guard.
enum SystemControl {
  private struct ProcessOutput: Sendable {
    let exitCode: Int32
    let stdout: String
    let stderr: String
    let timedOut: Bool
  }

  private static let maxClipboardChars = 24_000
  private static let maxNoteBodyChars = 50_000
  private static let maxReminderTitleChars = 500
  private static let maxReminderNotesChars = 4_000

  // macOS HID aux media/brightness key constants (IOKit/hidsystem/ev_keymap.h)
  private static let keyBrightnessUp: Int32 = 2
  private static let keyBrightnessDown: Int32 = 3
  private static let keyPlay: Int32 = 16
  private static let keyNext: Int32 = 17
  private static let keyPrevious: Int32 = 18

  // MARK: - Pure Testable Helpers

  /// Escapes HTML special characters for safe Apple Notes HTML bodies.
  static func escapeHTML(_ text: String) -> String {
    var out = ""
    out.reserveCapacity(text.count)
    for ch in text {
      switch ch {
      case "&": out.append("&amp;")
      case "<": out.append("&lt;")
      case ">": out.append("&gt;")
      case "\"": out.append("&quot;")
      case "'": out.append("&#39;")
      default: out.append(ch)
      }
    }
    return out
  }

  /// Formats a duration in seconds into concise, natural English (e.g. "5 minutes", "1 hour 30 minutes").
  static func formatDuration(_ seconds: Int) -> String {
    let clamped = max(0, seconds)
    if clamped == 0 { return "0 seconds" }
    let hours = clamped / 3600
    let minutes = (clamped % 3600) / 60
    let secs = clamped % 60
    var parts: [String] = []
    if hours > 0 { parts.append("\(hours) \(hours == 1 ? "hour" : "hours")") }
    if minutes > 0 { parts.append("\(minutes) \(minutes == 1 ? "minute" : "minutes")") }
    if secs > 0 { parts.append("\(secs) \(secs == 1 ? "second" : "seconds")") }
    return parts.joined(separator: " ")
  }

  /// Computes target window frame in display coordinates (top-left origin, Y downward)
  /// for full, halves, quadrants, and center placements.
  static func quadrantFrame(place: String, usable: CGRect, current: CGRect) -> CGRect {
    let norm = place
      .lowercased()
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "-", with: "_")
      .replacingOccurrences(of: " ", with: "_")
    let halfW = floor(usable.width / 2)
    let rightW = usable.width - halfW
    let halfH = floor(usable.height / 2)
    let bottomH = usable.height - halfH

    switch norm {
    case "full", "maximize", "maximise", "fill":
      return usable
    case "left":
      return CGRect(x: usable.minX, y: usable.minY, width: halfW, height: usable.height)
    case "right":
      return CGRect(x: usable.minX + halfW, y: usable.minY, width: rightW, height: usable.height)
    case "top":
      return CGRect(x: usable.minX, y: usable.minY, width: usable.width, height: halfH)
    case "bottom":
      return CGRect(x: usable.minX, y: usable.minY + halfH, width: usable.width, height: bottomH)
    case "top_left", "upper_left":
      return CGRect(x: usable.minX, y: usable.minY, width: halfW, height: halfH)
    case "top_right", "upper_right":
      return CGRect(x: usable.minX + halfW, y: usable.minY, width: rightW, height: halfH)
    case "bottom_left", "lower_left":
      return CGRect(x: usable.minX, y: usable.minY + halfH, width: halfW, height: bottomH)
    case "bottom_right", "lower_right":
      return CGRect(x: usable.minX + halfW, y: usable.minY + halfH, width: rightW, height: bottomH)
    case "center", "centre":
      let maxW = max(120, usable.width - 40)
      let maxH = max(120, usable.height - 40)
      let w = min(current.width > 120 ? current.width : usable.width * 0.75, maxW)
      let h = min(current.height > 120 ? current.height : usable.height * 0.8, maxH)
      return CGRect(x: usable.midX - w / 2, y: usable.midY - h / 2, width: w, height: h)
    default:
      let maxW = max(120, usable.width - 20)
      let maxH = max(120, usable.height - 20)
      let w = min(current.width > 120 ? current.width : usable.width * 0.8, maxW)
      let h = min(current.height > 120 ? current.height : usable.height * 0.85, maxH)
      return CGRect(x: usable.midX - w / 2, y: usable.midY - h / 2, width: w, height: h)
    }
  }

  // MARK: - Subprocess Helpers (strictly argv, bounded timeout)

  private static func runProcess(
    executable: String, arguments: [String], timeout: TimeInterval = 3.0
  ) async -> ProcessOutput {
    await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        let proc = Process()
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        let lock = NSLock()
        var outData = Data()
        var errData = Data()
        var timedOut = false

        let timer = DispatchWorkItem {
          lock.lock()
          timedOut = true
          lock.unlock()
          if proc.isRunning {
            proc.terminate()
            let pid = proc.processIdentifier
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.25) {
              if proc.isRunning && pid > 0 { kill(pid, SIGKILL) }
            }
          }
        }

        do {
          try proc.run()
        } catch {
          continuation.resume(
            returning: ProcessOutput(
              exitCode: -1, stdout: "", stderr: error.localizedDescription, timedOut: false))
          return
        }

        let ioGroup = DispatchGroup()
        ioGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
          let data = outPipe.fileHandleForReading.readDataToEndOfFile()
          lock.lock()
          outData = data
          lock.unlock()
          ioGroup.leave()
        }
        ioGroup.enter()
        DispatchQueue.global(qos: .userInitiated).async {
          let data = errPipe.fileHandleForReading.readDataToEndOfFile()
          lock.lock()
          errData = data
          lock.unlock()
          ioGroup.leave()
        }

        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout, execute: timer)
        proc.waitUntilExit()
        timer.cancel()
        _ = ioGroup.wait(timeout: .now() + 0.5)

        lock.lock()
        let stdout =
          String(data: outData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
          ?? ""
        let stderr =
          String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
          ?? ""
        let didTimeout = timedOut
        lock.unlock()

        continuation.resume(
          returning: ProcessOutput(
            exitCode: proc.terminationStatus, stdout: stdout, stderr: stderr, timedOut: didTimeout))
      }
    }
  }

  private static func runAppleScript(
    _ script: String, argv: [String] = [], timeout: TimeInterval = 3.0
  ) async -> ProcessOutput {
    var args = ["-e", script]
    if !argv.isEmpty {
      args.append("--")
      args.append(contentsOf: argv)
    }
    return await runProcess(executable: "/usr/bin/osascript", arguments: args, timeout: timeout)
  }

  // MARK: - HID Media & Brightness Key Events

  @MainActor private static func postAuxKey(_ keyType: Int32, isDown: Bool) -> Bool {
    let flags = NSEvent.ModifierFlags(rawValue: isDown ? 0xA00 : 0xB00)
    let state = isDown ? 0x0A : 0x0B
    let data1 = (Int(keyType) << 16) | (state << 8)
    guard
      let ev = NSEvent.otherEvent(
        with: .systemDefined,
        location: .zero,
        modifierFlags: flags,
        timestamp: 0,
        windowNumber: 0,
        context: nil,
        subtype: 8,
        data1: data1,
        data2: -1),
      let cg = ev.cgEvent
    else {
      return false
    }
    ZipSyntheticInput.tag(cg)
    cg.post(tap: .cghidEventTap)
    return true
  }

  private static func tapAuxKey(_ keyType: Int32) async -> Bool {
    let downOK = await MainActor.run { postAuxKey(keyType, isDown: true) }
    guard downOK else { return false }
    try? await Task.sleep(for: .milliseconds(20))
    let upOK = await MainActor.run { postAuxKey(keyType, isDown: false) }
    return upOK
  }

  // MARK: - Main System Dispatcher

  static func handle(_ m: Packet, preferredPID: pid_t? = nil) async -> Packet {
    let op = (m["do"] as? String ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    switch op {
    case "volume":
      return await handleVolume(m)
    case "brightness":
      return await handleBrightness(m)
    case "media":
      return await handleMedia(m)
    case "dark_mode":
      return await handleDarkMode(m)
    case "hide_app":
      return await handleHideApp(m, preferredPID: preferredPID)
    case "show_desktop":
      return await handleShowDesktop()
    case "screenshot":
      return await handleScreenshot(m)
    case "timer":
      return handleTimer(m)
    case "create_note":
      return await handleCreateNote(m)
    case "create_reminder":
      return await handleCreateReminder(m)
    case "battery":
      return handleBattery()
    case "network":
      return handleNetwork()
    default:
      return ["ok": false, "error": "Unknown system action: \(op)."]
    }
  }

  // MARK: - Individual System Operations

  private static func handleVolume(_ m: Packet) async -> Packet {
    let rawAction = (m["action"] as? String ?? "get").lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines)
    let action: String
    switch rawAction {
    case "get", "status": action = "get"
    case "set": action = "set"
    case "up", "increase", "louder", "raise": action = "up"
    case "down", "decrease", "quieter", "lower": action = "down"
    case "mute": action = "mute"
    case "unmute": action = "unmute"
    default:
      return ["ok": false, "error": "Unsupported volume action: \(rawAction)."]
    }

    var argVal = 10
    if action == "set" {
      guard let rawLevel = (m["level"] as? NSNumber)?.intValue else {
        return ["ok": false, "error": "Volume level (0-100) is required."]
      }
      argVal = max(0, min(100, rawLevel))
    } else if action == "up" || action == "down" {
      let step = (m["step"] as? NSNumber)?.intValue ?? 10
      argVal = max(1, min(50, step))
    } else {
      argVal = 0
    }

    let script = """
      on run argv
        set act to item 1 of argv
        set argVal to (item 2 of argv) as integer
        set v to get volume settings
        set curVol to output volume of v
        set curMuted to output muted of v
        if curVol is missing value then set curVol to 50
        if curMuted is missing value then set curMuted to false
        if act is "get" then
          return (curVol as text) & "," & (curMuted as text)
        else if act is "set" then
          if argVal < 0 then set argVal to 0
          if argVal > 100 then set argVal to 100
          if argVal > 0 then
            set volume output volume argVal without output muted
          else
            set volume output volume 0
          end if
        else if act is "up" then
          set nextVol to curVol + argVal
          if nextVol > 100 then set nextVol to 100
          set volume output volume nextVol without output muted
        else if act is "down" then
          set nextVol to curVol - argVal
          if nextVol < 0 then set nextVol to 0
          set volume output volume nextVol
        else if act is "mute" then
          set volume with output muted
        else if act is "unmute" then
          set volume without output muted
        end if
        set afterV to get volume settings
        set newVol to output volume of afterV
        set newMuted to output muted of afterV
        if newVol is missing value then set newVol to curVol
        if newMuted is missing value then set newMuted to false
        return (newVol as text) & "," & (newMuted as text)
      end run
      """

    let out = await runAppleScript(script, argv: [action, String(argVal)], timeout: 3.0)
    guard !out.timedOut, out.exitCode == 0 else {
      let err = out.timedOut ? "Volume control timed out." : (out.stderr.isEmpty ? "Could not adjust volume." : out.stderr)
      return ["ok": false, "error": err]
    }
    let parts = out.stdout.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
    let level = parts.first.flatMap(Int.init) ?? argVal
    let muted = parts.count > 1 ? (parts[1].lowercased() == "true") : (action == "mute")

    let summary: String
    switch action {
    case "get":
      summary = muted ? "Volume is muted (\(level)%)." : "Volume is at \(level)%."
    case "set":
      summary = "Volume set to \(level)%."
    case "up":
      summary = "Volume turned up to \(level)%."
    case "down":
      summary = "Volume turned down to \(level)%."
    case "mute":
      summary = "Volume muted."
    case "unmute":
      summary = "Volume unmuted (\(level)%)."
    default:
      summary = "Volume updated (\(level)%)."
    }
    return ["ok": true, "level": level, "muted": muted, "summary": summary]
  }

  private static func handleBrightness(_ m: Packet) async -> Packet {
    let rawAction = (m["action"] as? String ?? "up").lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines)
    let keyType: Int32
    let dir: String
    switch rawAction {
    case "up", "brighten", "increase", "higher":
      keyType = keyBrightnessUp
      dir = "up"
    case "down", "dim", "decrease", "lower":
      keyType = keyBrightnessDown
      dir = "down"
    default:
      return ["ok": false, "error": "Unsupported brightness action: \(rawAction)."]
    }
    guard Permissions.hasAccessibility else {
      return ["ok": false, "error": SightError.denied.localizedDescription]
    }
    let steps = max(1, min(6, (m["steps"] as? NSNumber)?.intValue ?? 2))
    var posted = 0
    for i in 0..<steps {
      if await tapAuxKey(keyType) { posted += 1 }
      if i + 1 < steps { try? await Task.sleep(for: .milliseconds(35)) }
    }
    guard posted > 0 else {
      return ["ok": false, "error": "Could not post brightness key event."]
    }
    let summary = dir == "up" ? "Brightness turned up." : "Brightness turned down."
    return ["ok": true, "action": dir, "steps": posted, "summary": summary]
  }

  private static func handleMedia(_ m: Packet) async -> Packet {
    let rawAction = (m["action"] as? String ?? "play_pause").lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines)
    let keyType: Int32
    let norm: String
    let summary: String
    switch rawAction {
    case "play_pause", "play", "pause", "toggle":
      keyType = keyPlay
      norm = "play_pause"
      summary = "Toggled media playback."
    case "next", "skip", "forward":
      keyType = keyNext
      norm = "next"
      summary = "Skipped to next track."
    case "previous", "prev", "back":
      keyType = keyPrevious
      norm = "previous"
      summary = "Went to previous track."
    default:
      return ["ok": false, "error": "Unsupported media action: \(rawAction)."]
    }
    guard Permissions.hasAccessibility else {
      return ["ok": false, "error": SightError.denied.localizedDescription]
    }
    guard await tapAuxKey(keyType) else {
      return ["ok": false, "error": "Could not post media key event."]
    }
    return ["ok": true, "action": norm, "summary": summary]
  }

  private static func handleDarkMode(_ m: Packet) async -> Packet {
    let rawAction = (m["action"] as? String ?? "toggle").lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines)
    let action: String
    switch rawAction {
    case "on", "dark", "enable", "true": action = "on"
    case "off", "light", "disable", "false": action = "off"
    case "toggle": action = "toggle"
    case "get", "status": action = "get"
    default:
      return ["ok": false, "error": "Unsupported dark_mode action: \(rawAction)."]
    }

    let script = """
      on run argv
        set act to item 1 of argv
        tell application "System Events"
          tell appearance preferences
            if act is "on" then
              set dark mode to true
            else if act is "off" then
              set dark mode to false
            else if act is "toggle" then
              set dark mode to not dark mode
            end if
            return dark mode as text
          end tell
        end tell
      end run
      """

    let out = await runAppleScript(script, argv: [action], timeout: 3.0)
    guard !out.timedOut, out.exitCode == 0 else {
      let err = out.timedOut ? "Dark mode toggle timed out." : (out.stderr.isEmpty ? "Could not change appearance." : out.stderr)
      return ["ok": false, "error": err]
    }
    let isDark = out.stdout.lowercased() == "true"
    let summary: String
    if action == "get" {
      summary = isDark ? "Dark mode is on." : "Dark mode is off."
    } else {
      summary = isDark ? "Dark mode turned on." : "Dark mode turned off."
    }
    return ["ok": true, "dark": isDark, "summary": summary]
  }

  private static func handleHideApp(_ m: Packet, preferredPID: pid_t?) async -> Packet {
    let requested = (m["app"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return await MainActor.run {
      let ownPID = ProcessInfo.processInfo.processIdentifier
      var target: NSRunningApplication?

      if !requested.isEmpty {
        let low = requested.lowercased()
        let running = NSWorkspace.shared.runningApplications.filter {
          !$0.isTerminated && $0.processIdentifier != ownPID
        }
        // Check if caller explicitly named Zip itself
        let ownName = (NSRunningApplication.current.localizedName ?? "Zip").lowercased()
        if low == ownName || low == (Bundle.main.bundleIdentifier?.lowercased() ?? "") {
          return ["ok": false, "error": "Zip won't hide itself via hide_app."]
        }
        target =
          running.first {
            $0.activationPolicy == .regular && ($0.localizedName?.lowercased() == low)
          }
          ?? running.first {
            $0.activationPolicy == .regular
              && (($0.localizedName?.lowercased().contains(low) ?? false)
                || ($0.bundleIdentifier?.lowercased().contains(low) ?? false))
          }
          ?? running.first {
            ($0.localizedName?.lowercased() == low)
              || ($0.localizedName?.lowercased().contains(low) ?? false)
          }
      } else {
        if let front = NSWorkspace.shared.frontmostApplication,
          front.processIdentifier != ownPID, !front.isTerminated
        {
          target = front
        } else if let pid = preferredPID, pid > 0, pid != ownPID,
          let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated
        {
          target = app
        } else if let rows = CGWindowListCopyWindowInfo(
          [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Packet]
        {
          for row in rows {
            guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              let pid = (row[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              pid != ownPID,
              let app = NSRunningApplication(processIdentifier: pid),
              !app.isTerminated, app.activationPolicy == .regular
            else { continue }
            target = app
            break
          }
        }
      }

      guard let app = target, app.processIdentifier != ownPID else {
        let msg =
          requested.isEmpty
          ? "No active application window found to hide."
          : "Could not find running app \"\(requested)\" to hide."
        return ["ok": false, "error": msg]
      }
      let name = app.localizedName ?? (requested.isEmpty ? "Application" : requested)
      let ok = app.hide()
      if !ok {
        return ["ok": false, "error": "Could not hide \(name)."]
      }
      return ["ok": true, "app": name, "summary": "Hid \(name)."]
    }
  }

  private static func handleShowDesktop() async -> Packet {
    let missionControlPath = "/System/Applications/Mission Control.app/Contents/MacOS/Mission Control"
    if FileManager.default.isExecutableFile(atPath: missionControlPath) {
      let out = await runProcess(
        executable: missionControlPath, arguments: ["1"], timeout: 2.5)
      if !out.timedOut && out.exitCode == 0 {
        return ["ok": true, "summary": "Showing desktop."]
      }
    }
    // Fallback: post F11 (default Show Desktop shortcut) via CGEvent when Accessibility is granted
    guard Permissions.hasAccessibility else {
      return ["ok": false, "error": "Could not trigger Show Desktop."]
    }
    let posted = await MainActor.run { () -> Bool in
      let src = CGEventSource(stateID: .hidSystemState)
      guard let down = CGEvent(keyboardEventSource: src, virtualKey: 103, keyDown: true),
        let up = CGEvent(keyboardEventSource: src, virtualKey: 103, keyDown: false)
      else { return false }
      ZipSyntheticInput.tag(down)
      ZipSyntheticInput.tag(up)
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
      return true
    }
    guard posted else {
      return ["ok": false, "error": "Could not trigger Show Desktop."]
    }
    return ["ok": true, "summary": "Showing desktop."]
  }

  private static func handleScreenshot(_ m: Packet) async -> Packet {
    let target = (m["target"] as? String ?? "desktop").lowercased().trimmingCharacters(
      in: .whitespacesAndNewlines)
    let tool = "/usr/sbin/screencapture"
    if target == "clipboard" {
      let out = await runProcess(executable: tool, arguments: ["-c", "-x"], timeout: 5.0)
      guard !out.timedOut, out.exitCode == 0 else {
        let err = out.timedOut ? "Screenshot timed out." : (out.stderr.isEmpty ? "Could not capture screenshot." : out.stderr)
        return ["ok": false, "error": err]
      }
      return ["ok": true, "target": "clipboard", "summary": "Screenshot copied to clipboard."]
    }
    guard target == "desktop" || target.isEmpty else {
      return ["ok": false, "error": "Unsupported screenshot target: \(target)."]
    }
    let fmt = DateFormatter()
    fmt.locale = Locale(identifier: "en_US_POSIX")
    fmt.dateFormat = "yyyy-MM-dd-HHmmss"
    let filename = "Screenshot-\(fmt.string(from: Date())).png"
    let desktopDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
      "Desktop", isDirectory: true)
    let destPath = desktopDir.appendingPathComponent(filename).path
    let out = await runProcess(executable: tool, arguments: ["-x", destPath], timeout: 5.0)
    guard !out.timedOut, out.exitCode == 0 else {
      let err = out.timedOut ? "Screenshot timed out." : (out.stderr.isEmpty ? "Could not save screenshot." : out.stderr)
      return ["ok": false, "error": err]
    }
    return [
      "ok": true,
      "target": "desktop",
      "path": destPath,
      "summary": "Screenshot saved to Desktop (\(filename)).",
    ]
  }

  private static func handleTimer(_ m: Packet) -> Packet {
    guard let rawSeconds = (m["seconds"] as? NSNumber)?.intValue, rawSeconds > 0 else {
      return ["ok": false, "error": "Timer duration in seconds must be greater than zero."]
    }
    let sec = max(1, min(86_400, rawSeconds))
    let rawLabel = (m["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let label = String(rawLabel.prefix(120))
    let formatted = formatDuration(sec)

    Task.detached(priority: .utility) {
      do {
        try await Task.sleep(for: .seconds(sec))
      } catch {
        return
      }
      await MainActor.run {
        _ = NSSound(named: NSSound.Name("Glass"))?.play()
      }
      let message = label.isEmpty ? "Your \(formatted) timer is up." : "\(label) (\(formatted))"
      let script = """
        on run argv
          display notification (item 1 of argv) with title "Zip Timer"
        end run
        """
      _ = await runAppleScript(script, argv: [message], timeout: 3.0)
    }

    let summary =
      label.isEmpty
      ? "Timer set for \(formatted)."
      : "Timer set for \(formatted) (\(label))."
    return ["ok": true, "seconds": sec, "summary": summary]
  }

  private static func handleCreateNote(_ m: Packet) async -> Packet {
    let rawBody = m["body"] as? String ?? ""
    let cappedBody = String(rawBody.prefix(maxNoteBodyChars))
    guard !cappedBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return ["ok": false, "error": "Note body is required."]
    }
    let rawTitle = (m["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let title = String(rawTitle.prefix(500))
    let rawFolder = (m["folder"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let folder = String(rawFolder.prefix(200))

    let normalizedBody = cappedBody
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    let htmlBodyContent = escapeHTML(normalizedBody).replacingOccurrences(of: "\n", with: "<br>")
    let htmlBody =
      title.isEmpty
      ? "<div>\(htmlBodyContent)</div>"
      : "<h1>\(escapeHTML(title))</h1><div>\(htmlBodyContent)</div>"

    let script = """
      on run argv
        set htmlBody to item 1 of argv
        set folderName to item 2 of argv
        tell application "Notes"
          if folderName is not "" then
            if exists folder folderName then
              make new note at folder folderName with properties {body:htmlBody}
            else
              make new note with properties {body:htmlBody}
            end if
          else
            make new note with properties {body:htmlBody}
          end if
        end tell
        return "ok"
      end run
      """

    let out = await runAppleScript(script, argv: [htmlBody, folder], timeout: 5.0)
    guard !out.timedOut, out.exitCode == 0 else {
      let err = out.timedOut ? "Creating note in Notes timed out." : (out.stderr.isEmpty ? "Could not create note in Notes." : out.stderr)
      return ["ok": false, "error": err]
    }
    let summary =
      title.isEmpty
      ? "Created a new note in Notes."
      : "Created note \"\(title)\" in Notes."
    return ["ok": true, "title": title, "summary": summary]
  }

  private static func handleCreateReminder(_ m: Packet) async -> Packet {
    let rawTitle = (m["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let title = String(rawTitle.prefix(maxReminderTitleChars))
    guard !title.isEmpty else {
      return ["ok": false, "error": "Reminder title is required."]
    }
    let rawNotes = (m["notes"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let notes = String(rawNotes.prefix(maxReminderNotesChars))

    let script = """
      on run argv
        set rTitle to item 1 of argv
        set rNotes to item 2 of argv
        tell application "Reminders"
          if rNotes is not "" then
            make new reminder with properties {name:rTitle, body:rNotes}
          else
            make new reminder with properties {name:rTitle}
          end if
        end tell
        return "ok"
      end run
      """

    let out = await runAppleScript(script, argv: [title, notes], timeout: 5.0)
    guard !out.timedOut, out.exitCode == 0 else {
      let err = out.timedOut ? "Creating reminder timed out." : (out.stderr.isEmpty ? "Could not create reminder." : out.stderr)
      return ["ok": false, "error": err]
    }
    return ["ok": true, "title": title, "summary": "Added reminder \"\(title)\"."]
  }

  private static func handleBattery() -> Packet {
    guard let infoRef = IOPSCopyPowerSourcesInfo() else {
      return ["ok": false, "error": "Could not read power source information."]
    }
    let info = infoRef.takeRetainedValue()
    guard let listRef = IOPSCopyPowerSourcesList(info) else {
      return [
        "ok": true, "percent": 100, "charging": true, "has_battery": false,
        "summary": "Running on AC power (no battery).",
      ]
    }
    let sources = listRef.takeRetainedValue() as [CFTypeRef]

    var fallbackBattery: [String: Any]?
    var internalBattery: [String: Any]?
    for src in sources {
      guard let descRef = IOPSGetPowerSourceDescription(info, src),
        let desc = descRef.takeUnretainedValue() as? [String: Any]
      else { continue }
      if desc[kIOPSCurrentCapacityKey as String] == nil { continue }
      if fallbackBattery == nil { fallbackBattery = desc }
      if let kind = desc[kIOPSTypeKey as String] as? String, kind == kIOPSInternalBatteryType {
        internalBattery = desc
        break
      }
    }

    guard let chosen = internalBattery ?? fallbackBattery else {
      return [
        "ok": true, "percent": 100, "charging": true, "has_battery": false,
        "summary": "Running on AC power (no battery).",
      ]
    }

    let current = (chosen[kIOPSCurrentCapacityKey as String] as? NSNumber)?.intValue ?? 0
    let maxCap = (chosen[kIOPSMaxCapacityKey as String] as? NSNumber)?.intValue ?? 100
    let percent =
      maxCap > 0
      ? max(0, min(100, Int((Double(current) * 100.0 / Double(maxCap)).rounded())))
      : max(0, min(100, current))
    let charging = (chosen[kIOPSIsChargingKey as String] as? Bool) ?? false
    let powerState = chosen[kIOPSPowerSourceStateKey as String] as? String ?? ""
    let onAC = powerState == kIOPSACPowerValue
    let status = charging ? "charging" : (onAC ? "plugged in" : "on battery")
    return [
      "ok": true,
      "percent": percent,
      "charging": charging,
      "plugged_in": onAC,
      "summary": "Battery is at \(percent)% (\(status)).",
    ]
  }

  private static func handleNetwork() -> Packet {
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else {
      return ["ok": false, "error": "Could not inspect network interfaces."]
    }
    defer { freeifaddrs(ifaddr) }

    struct Candidate {
      let name: String
      let ip: String
      let priority: Int
    }

    var best: Candidate?
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let ptr = cursor {
      defer { cursor = ptr.pointee.ifa_next }
      let flags = Int32(ptr.pointee.ifa_flags)
      guard (flags & IFF_UP) != 0, (flags & IFF_RUNNING) != 0, (flags & IFF_LOOPBACK) == 0,
        let addr = ptr.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET)
      else { continue }

      var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard
        getnameinfo(
          addr, socklen_t(addr.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count),
          nil, 0, NI_NUMERICHOST) == 0
      else { continue }
      let ip = String(cString: hostBuf)
      guard !ip.isEmpty else { continue }
      let name = String(cString: ptr.pointee.ifa_name)
      let isLinkLocal = ip.hasPrefix("169.254.")

      let priority: Int
      if isLinkLocal {
        priority = 50
      } else if name == "en0" {
        priority = 1
      } else if name == "en1" {
        priority = 2
      } else if name.hasPrefix("en") {
        priority = 3
      } else if !name.hasPrefix("utun") && !name.hasPrefix("awdl") && !name.hasPrefix("llw") {
        priority = 4
      } else {
        priority = 20
      }

      if best == nil || priority < best!.priority {
        best = Candidate(name: name, ip: ip, priority: priority)
      }
    }

    guard let winner = best else {
      return ["ok": false, "error": "No active local network IPv4 address found."]
    }
    return [
      "ok": true,
      "ip": winner.ip,
      "interface": winner.name,
      "summary": "Local IP address is \(winner.ip) (\(winner.name)).",
    ]
  }

  // MARK: - Privacy-Guarded Clipboard Access

  private static func containsAPIKey(_ text: String) -> Bool {
    if KeyOwner.appears(in: text) { return true }
    let separators = CharacterSet.whitespacesAndNewlines.union(
      CharacterSet(charactersIn: "\"'`=,:;()[]{}<>|\\"))
    for token in text.components(separatedBy: separators) where token.count >= 20 {
      if KeyOwner.of(token) != nil { return true }
    }
    return false
  }

  static func clipboard(_ m: Packet) -> Packet {
    let action = ((m["do"] as? String) ?? (m["action"] as? String) ?? "read")
      .lowercased()
      .trimmingCharacters(in: .whitespacesAndNewlines)

    switch action {
    case "read":
      let raw = NSPasteboard.general.string(forType: .string) ?? ""
      if containsAPIKey(raw) {
        return ["ok": false, "error": "Clipboard contains an API key, so Zip refused to read it."]
      }
      let scrubbed = PrivacyShield.redact(raw)
      let truncated = scrubbed.count > maxClipboardChars
      let text = truncated ? String(scrubbed.prefix(maxClipboardChars)) : scrubbed
      return ["ok": true, "text": text, "truncated": truncated]
    case "write":
      guard let text = m["text"] as? String else {
        return ["ok": false, "error": "Clipboard text is required."]
      }
      let pb = NSPasteboard.general
      pb.clearContents()
      let ok = pb.setString(text, forType: .string)
      return ok ? ["ok": true] : ["ok": false, "error": "Could not write to clipboard."]
    default:
      return ["ok": false, "error": "Unknown clipboard action: \(action)."]
    }
  }
}
