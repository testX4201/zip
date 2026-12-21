import AppKit
import SwiftUI

struct ReviewPanel: View {
  let approval: Approval
  let decide: (Bool) -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 11) {
        Badge(size: 38)
        VStack(alignment: .leading, spacing: 2) {
          Text("Zip · Review action").foregroundStyle(.secondary)
          Text(approval.title).font(.title2.weight(.semibold)).fixedSize(
            horizontal: false, vertical: true)
        }
      }
      if let image = approval.image {
        let picture = image.preview
        Text(image.name).font(.headline)
        let sz = picture.size
        let k = min(432 / sz.width, 224 / sz.height)
        ZStack(alignment: .topLeading) {
          Image(nsImage: picture).resizable().frame(width: k * sz.width, height: k * sz.height)
          if let x = approval.step["x"] as? Double, let y = approval.step["y"] as? Double {
            Circle().strokeBorder(.white, lineWidth: 5)
              .overlay(Circle().strokeBorder(.blue, lineWidth: 3))
              .background(.blue.opacity(0.15), in: Circle())
              .frame(width: 26, height: 26).offset(
                x: x * sz.width * k / 1000 - 13, y: y * sz.height * k / 1000 - 13)
          }
        }.frame(maxWidth: .infinity).padding(.vertical, 7)
          .background(.black.opacity(0.18), in: RoundedRectangle(cornerRadius: 14))
      }
      if !approval.details.isEmpty {
        ScrollView {
          Text(approval.details).textSelection(.enabled).fixedSize(
            horizontal: false, vertical: true
          ).frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 106)
      }
      HStack {
        Spacer()
        Button("Cancel") { decide(false) }.keyboardShortcut(.cancelAction).buttonStyle(.glass)
        Button("Allow once") { decide(true) }.buttonStyle(.glassProminent)
      }.controlSize(.large)
    }.padding(24).frame(width: 480).interactiveDismissDisabled()
  }
}

extension Session {
  func approve(_ answer: Bool) {
    let pending = approvalWait
    approvalWait = nil
    approval = nil
    pending?.resume(returning: answer)
  }
  func stopEngine(reset: Bool = false) {
    inputGuard.stop()
    cursor.hide()
    hudActive = false
    hudText = ""
    stepCount = 0
    leaveHUD?()
    classify?.cancel()
    classify = nil
    pendingSubmission = nil
    route = ""
    approve(false)
    engine.stop(reset)
  }
  func classifyInput(_ q: String, _ submit: Bool = false, finishedSpeech: Bool = false) {
    classify?.cancel()
    pendingSubmission = (submit || finishedSpeech) ? q : nil
    classify = Task { @MainActor in
      defer { if !Task.isCancelled { pendingSubmission = nil } }
      do {
        let reply = try await engine.inspect(q)
        guard !Task.isCancelled, q == input.trimmingCharacters(in: .whitespacesAndNewlines),
          intent == .ask, !working, !prefs
        else { return }
        let kind = reply["kind"] as? String ?? "answer"
        let isCommand = kind != "answer"
        info = ""
        failure = ""
        route = isCommand ? (reply["description"] as? String ?? "Desktop command") : ""
        if !isCommand {
          if submit {
            if trust == .auto && isConnected && intent == .ask && !live.active {
              startEngine(q, kind: "agent")
            } else if trust == .smart && isConnected && intent == .ask && !live.active {
              let needsAgent = await Provider.classify(
                key: key, prompt: q, hasPhoto: photo != nil, session: transport)
              guard !Task.isCancelled else { return }
              if needsAgent {
                startEngine(q, kind: "agent")
              } else {
                runOrdinary()
              }
            } else {
              runOrdinary()
            }
          } else {
            answerLive()
          }
          return
        }
        live.clear()
        if submit || finishedSpeech {
          startEngine(q, kind: kind, action: reply["action"] as? String)
        }
      } catch {
        if Task.isCancelled { return }
        failure = "The Opensky engine couldn’t start. Reopen Zip."
      }
    }
  }
  func startEngine(
    _ q: String, kind: String, action: String? = nil, point selected: LabelBox? = nil
  ) {
    guard !working, !choosing, !prefs else { return }
    if kind == "unsupported" {
      failure = "This command needs the Electron interface. Try a window action instead."
      return
    }
    let autoWholeScreen = (trust == .auto && kind == "agent")
    let autoLocal = (trust == .auto && kind == "local")
    if !autoWholeScreen && !autoLocal && action != "label" && action != "open" && photo?.source == nil {
      pendingWindowCommand = q
      chooseWindow()
      return
    }
    if kind == "agent" && !isConnected {
      stop()
      prefs = true
      return
    }
    let saved = photo
    let selectedModel = isConnected ? model : nil
    let selectedTrust = trust.rawValue
    let selectedThinking = thinking.rawValue
    let currentMemory = agentMemory
    let recentHistory = turns.filter { !$0.local }.suffix(4).map {
      ["user": String($0.question.prefix(600)), "answer": String($0.answer.prefix(900))]
    }
    speculative.promote()
    speculativeStatus = ""
    stop()
    if kind == "agent" {
      cursor.beginSession(label: "Thinking")
      inputGuard.start { [weak self] in
        guard let self, self.working else { return }
        self.stopEngine()
        self.info = "Cancelled."
      }
    }
    stepCount = 0
    hudText = kind == "agent" ? "Thinking…" : "Running…"
    hudActive = false
    let token = UUID()
    engineTurn = token
    current = q
    input = ""
    working = true
    failure = ""
    info = ""
    permissionIssue = nil
    point = nil
    stream = kind == "agent" ? "Thinking…" : "Running…"
    if autoWholeScreen {
      enterHUD?(nil)
    }
    let startedAt = ProcessInfo.processInfo.systemUptime
    task = Task { @MainActor in
      defer {
        if engineTurn == token {
          engineTurn = nil
          working = false
          stream = ""
          current = ""
          hudActive = false
          hudText = ""
          stepCount = 0
          inputGuard.stop()
          NativePointer.releaseHeldButtons(cursor: cursor)
          cursor.endSession()
          leaveHUD?()
          window?.level = .floating
          presentPanel?(true)
          focusTick += 1
        }
      }
      do {
        var effectiveShot = saved
        var freshInitialFrame: String?
        if autoWholeScreen && (effectiveShot?.source == nil || effectiveShot?.source?.isDisplay != true) {
          if let whole = try? await Snapshot.captureDisplay(
            maxDim: 1152, quality: 0.68, interactive: false, preferredPID: preferredCapturePID)
          {
            effectiveShot = whole
            freshInitialFrame = "data:image/jpeg;base64," + whole.jpeg.base64EncodedString()
            if !contextLocked { replacePreview(whole) }
          }
        }
        var activeSource: CaptureTarget?
        if autoLocal {
          if let existing = effectiveShot?.source, existing.isDisplay {
            activeSource = existing
          } else {
            activeSource = CaptureTarget.mainDisplayFallback(
              preferredPID: effectiveShot?.source?.pid ?? preferredCapturePID ?? 0)
            effectiveShot = nil
          }
        } else {
          activeSource =
            effectiveShot?.source
            ?? (autoWholeScreen
              ? CaptureTarget.mainDisplayFallback(preferredPID: preferredCapturePID ?? 0) : nil)
        }
        let result = try await engine.run(
          q, model: selectedModel, shot: effectiveShot, point: selected, trust: selectedTrust,
          thinking: selectedThinking, memory: currentMemory, history: recentHistory,
          fallbackTarget: activeSource, initialFrame: freshInitialFrame,
          onEvent: { [weak self] packet in
            guard let self, self.engineTurn == token else { return }
            switch packet["op"] as? String {
            case "progress":
              if let text = packet["text"] as? String, !text.isEmpty {
                if self.hudText != text {
                  self.hudText = text
                  self.cursor.setStatus(text)
                }
                if self.stream != text {
                  self.stream = text
                }
              }
              if let step = packet["step"] as? Int {
                if step > self.stepCount { self.stepCount = step }
              } else if let step = packet["step"] as? Double {
                let nextStep = Int(step)
                if nextStep > self.stepCount { self.stepCount = nextStep }
              }
            case "pulse":
              if selectedTrust == "auto" && !self.hudActive { self.enterHUD?(nil) }
              if let x = (packet["x"] as? NSNumber)?.doubleValue,
                let y = (packet["y"] as? NSNumber)?.doubleValue
              {
                self.cursor.move(
                  normalizedX: x, y: y, source: activeSource,
                  kind: packet["kind"] as? String ?? "click",
                  label: packet["label"] as? String,
                  fast: packet["fast"] as? Bool ?? false,
                  continuous: packet["continuous"] as? Bool ?? false,
                  penDown: packet["pen_down"] as? Bool ?? false)
              }
            case "cursor":
              if selectedTrust == "auto" && !self.hudActive { self.enterHUD?(nil) }
              if let sx = (packet["screen_x"] as? NSNumber)?.doubleValue,
                let sy = (packet["screen_y"] as? NSNumber)?.doubleValue
              {
                self.cursor.move(
                  toGlobal: CGPoint(x: sx, y: sy),
                  kind: packet["kind"] as? String ?? "click",
                  label: packet["label"] as? String,
                  fast: packet["fast"] as? Bool ?? false,
                  continuous: packet["continuous"] as? Bool ?? false,
                  penDown: packet["pen_down"] as? Bool ?? false)
              }
            case "caption":
              if self.captionsEnabled,
                let text = packet["text"] as? String, !text.isEmpty
              {
                let isFinal = packet["final"] as? Bool ?? false
                let elapsed = isFinal ? Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1000) : nil
                let avoid = self.window?.isVisible == true ? self.window?.frame : nil
                self.captions.show(text, timingMs: elapsed, persistent: !isFinal, avoid: avoid)
              }
            case "memory":
              if let mem = packet["memory"] as? [String: Any] {
                var clean: [String: String] = [:]
                for (k, v) in mem { clean[k] = String(describing: v) }
                self.agentMemory = clean
              }
            default: break
            }
          }
        ) { [weak self] packet in
          guard let self, self.engineTurn == token else { throw CancellationError() }
          return try await self.respond(
            packet, source: activeSource, token: token,
            updateSource: { updated in activeSource = updated })
        }
        guard engineTurn == token else { return }
        if let mem = result["memory"] as? [String: Any] {
          var clean: [String: String] = [:]
          for (k, v) in mem { clean[k] = String(describing: v) }
          agentMemory = clean
        }
        let elapsedMs = Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1000)
        let answer = result["text"] as? String ?? "Done."
        turns.append(
          Turn(
            mode: .ask, question: q, answer: answer, timing: elapsedMs,
            local: result["local"] as? Bool ?? false))
        if turns.count > 20 { turns.removeFirst() }
        if captionsEnabled, !answer.isEmpty, window?.isVisible != true {
          captions.show(answer, timingMs: elapsedMs, persistent: false)
        }
        if speakReplies, !answer.isEmpty { speaker.speak(answer) }
        if let source = activeSource, (result["applied"] as? Int ?? 0) > 0, kind == "local" {
          let refreshed: Snapshot?
          if source.isDisplay {
            refreshed = try? await Snapshot.captureDisplay(displayID: source.displayID)
          } else if let filter = source.filter {
            refreshed = try? await Snapshot.take(filter)
          } else {
            refreshed = nil
          }
          if let fresh = refreshed, engineTurn == token {
            replacePreview(fresh)
          }
        }
      } catch {
        guard engineTurn == token else { return }
        applyFailure(error)
        pausedInput = q
        input = q
      }
    }
  }
  func replacePreview(_ snapshot: Snapshot) {
    photo = snapshot
    cache = []
    scanJob?.cancel()
    let jpg = snapshot.jpeg
    scanJob = Task {
      let labels = try? await Task.detached { try Snapshot.read(jpg) }.value
      if !Task.isCancelled, self.photo?.id == snapshot.id { self.cache = labels ?? [] }
    }
  }
  func steer() {
    guard working || hudActive else { return }
    stopEngine()
    task?.cancel()
    task = nil
    engineTurn = nil
    working = false
    hudActive = false
    hudText = ""
    stepCount = 0
    stream = ""
    current = ""
    leaveHUD?()
    info = "Redirect Zip…"
    presentPanel?(true)
    focusTick += 1
  }
  func respond(
    _ m: Packet, source: CaptureTarget?, token: UUID,
    updateSource: ((CaptureTarget) -> Void)? = nil
  ) async throws -> Any {
    try Task.checkCancellation()
    let op = m["op"] as? String ?? ""
    switch op {
    case "review":
      guard let step = m["step"] as? Packet, let title = m["title"] as? String else {
        throw Problem.malformed
      }
      let image = step["action"] as? String == "open" ? nil : photo
      stream = "Waiting for you…"
      hudActive = false
      leaveHUD?()
      presentPanel?(true)
      let decision = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
        approvalWait = c
        approval = Approval(
          title: title, details: m["details"] as? String ?? "", step: step, image: image)
      }
      try Task.checkCancellation()
      if decision { try await Task.sleep(for: .milliseconds(220)) }
      return decision
    case "inference":
      guard let body = m["body"] as? Packet, isConnected else {
        throw Problem.malformed
      }
      return try await Provider.desktop(body, key: key, model: model, session: transport)
    case "paste":
      guard let text = m["text"] as? String else { throw Problem.malformed }
      try await ClipboardPaste.paste(text)
      return true
    case "paste_image":
      guard let png = m["png_base64"] as? String else { throw Problem.malformed }
      try await ClipboardPaste.pasteImageBase64(png)
      return true
    case "chrome_eval":
      guard let code = m["code"] as? String else { throw Problem.malformed }
      let out = await ChromeFast.shared.evalJs(code)
      if m["withBounds"] as? Bool == true {
        var res: Packet = ["raw": out ?? NSNull()]
        if let b = CaptureTarget.largestWindowBounds(forBundleID: "com.google.Chrome") {
          res["bounds"] = ["x": b.minX, "y": b.minY, "w": b.width, "h": b.height]
        }
        return res
      }
      return out ?? NSNull()
    case "safari_eval":
      guard let code = m["code"] as? String else { throw Problem.malformed }
      let out = await SafariFast.shared.evalJs(code)
      if m["withBounds"] as? Bool == true {
        var res: Packet = ["raw": out ?? NSNull()]
        if let b = CaptureTarget.largestWindowBounds(forBundleID: "com.apple.Safari") {
          res["bounds"] = ["x": b.minX, "y": b.minY, "w": b.width, "h": b.height]
        }
        return res
      }
      return out ?? NSNull()
    case "mark":
      guard let mark = m["mark"] as? Packet else { throw Problem.malformed }
      guide.mark(mark, source: source)
      return true
    case "frame":
      if source == nil || (source?.isDisplay == true && source?.filter == nil) {
        let maxDim = CGFloat(m["max_dim"] as? Int ?? 1152)
        let quality = CGFloat(m["quality"] as? Double ?? 0.68)
        var roiRect: CGRect?
        if let roi = m["roi"] as? Packet, let rw = roi["w"] as? Double, let rh = roi["h"] as? Double,
          rw > 1, rh > 1
        {
          roiRect = CGRect(
            x: roi["x"] as? Double ?? 0, y: roi["y"] as? Double ?? 0, width: rw, height: rh)
        }
        let fresh = try await Snapshot.captureDisplay(
          maxDim: maxDim, quality: quality, roi: roiRect,
          displayID: source?.displayID, preferredPID: preferredCapturePID)
        try Task.checkCancellation()
        if let freshSrc = fresh.source { updateSource?(freshSrc) }
        if roiRect == nil { replacePreview(fresh) }
        return "data:image/jpeg;base64," + fresh.jpeg.base64EncodedString()
      }
    case "watch":
      if source == nil || (source?.isDisplay == true && source?.filter == nil) {
        let dur = (m["duration_s"] as? NSNumber)?.doubleValue ?? 5.0
        let frames = (m["frames"] as? NSNumber)?.intValue ?? 6
        let listen = m["listen"] as? Bool ?? true
        let maxDim = CGFloat((m["max_dim"] as? NSNumber)?.doubleValue ?? 1440)
        let quality = CGFloat((m["quality"] as? NSNumber)?.doubleValue ?? 0.72)
        var roiRect: CGRect?
        if let roi = m["roi"] as? Packet, let rw = roi["w"] as? Double, let rh = roi["h"] as? Double,
          rw > 1, rh > 1
        {
          roiRect = CGRect(
            x: roi["x"] as? Double ?? 0, y: roi["y"] as? Double ?? 0, width: rw, height: rh)
        }
        let fresh = try await Snapshot.captureDisplay(
          maxDim: 1152, quality: 0.68, displayID: source?.displayID,
          preferredPID: preferredCapturePID)
        guard let target = fresh.source else { throw SightError.screenRecording }
        updateSource?(target)
        return try await MediaWatcher.watch(
          duration: dur, frames: frames, listen: listen, roi: roiRect, maxDim: maxDim,
          quality: quality, target: target
        ) { [weak self] msg in
          self?.cursor.setStatus(msg)
          self?.hudText = msg
        }
      }
    default: break
    }
    let resolvedSource =
      source
      ?? (op == "pointer" || op == "pointer_batch" || op == "reflex_native" || op == "pixel_settle"
        || op == "activate" || op == "guard" || op == "file_drop"
        ? CaptureTarget.mainDisplayFallback(preferredPID: preferredCapturePID ?? 0) : nil)
    guard let source = resolvedSource else {
      throw CGPreflightScreenCaptureAccess() ? SightError.window : SightError.screenRecording
    }
    try source.check()
    switch op {
    case "activate":
      var targetRect: CGRect?
      let fast = m["fast"] as? Bool ?? false
      if let step = m["step"] as? Packet, let x = (step["x"] as? NSNumber)?.doubleValue,
        let y = (step["y"] as? NSNumber)?.doubleValue, let screen = NSScreen.screens.first
      {
        let px = source.bounds.minX + source.bounds.width * x / 1000
        let py = source.bounds.minY + source.bounds.height * y / 1000
        targetRect = CGRect(
          x: px - 1, y: screen.frame.height - py - 1, width: 2, height: 2)
      }
      if !hudActive { window?.orderOut(nil) }
      enterHUD?(targetRect)
      try await source.activateWindow(fast: fast)
      return true
    case "guard":
      guard let step = m["step"] as? Packet else { throw Problem.malformed }
      try source.verify(step)
      return true
    case "pointer":
      if !hudActive { window?.orderOut(nil) }
      return try await NativePointer.perform(
        m, source: source, cursor: cursor, enterHUD: enterHUD)
    case "pointer_batch":
      if !hudActive { window?.orderOut(nil) }
      return try await NativePointer.performBatch(
        m, source: source, cursor: cursor, enterHUD: enterHUD)
    case "file_drop":
      guard let paths = m["paths"] as? [String],
        let x = (m["x"] as? NSNumber)?.doubleValue,
        let y = (m["y"] as? NSNumber)?.doubleValue
      else { throw Problem.malformed }
      let fx = (m["from_x"] as? NSNumber)?.doubleValue
      let fy = (m["from_y"] as? NSNumber)?.doubleValue
      return try await FileDragHelper.drop(
        paths: paths, x: x, y: y, fromX: fx, fromY: fy, source: source)
    case "reflex_native":
      guard let mode = m["mode"] as? String, let roiDict = m["roi"] as? Packet else {
        throw Problem.malformed
      }
      if !hudActive { window?.orderOut(nil) }
      enterHUD?(nil)
      let own = ProcessInfo.processInfo.processIdentifier
      if NSWorkspace.shared.frontmostApplication?.processIdentifier == own {
        try await source.activateWindow(fast: true)
      }
      let roi = CGRect(
        x: roiDict["x"] as? Double ?? 0, y: roiDict["y"] as? Double ?? 0,
        width: roiDict["w"] as? Double ?? 1000, height: roiDict["h"] as? Double ?? 1000)
      let count = m["count"] as? Int ?? 31
      let maxMs = m["max_ms"] as? Int ?? 30000
      let trigger = m["trigger"] as? String ?? "green"
      return try await ReflexEngine.run(
        mode: mode, roi: roi, count: count, maxMs: maxMs, trigger: trigger, target: source
      ) { [weak self] pt in
        self?.cursor.move(toGlobal: pt, kind: "click", label: "Target", fast: true)
      }
    case "pixel_settle":
      let quietMs = (m["quiet_ms"] as? NSNumber)?.intValue ?? 140
      let idleMs = (m["idle_ms"] as? NSNumber)?.intValue ?? 200
      let ceilingMs = (m["ceiling_ms"] as? NSNumber)?.intValue ?? 1200
      return try await PixelSettle.wait(
        target: source, quietMs: quietMs, idleMs: idleMs, ceilingMs: ceilingMs)
    case "frame", "patch":
      let maxDim = CGFloat(m["max_dim"] as? Int ?? (source.isDisplay ? 1152 : 1600))
      let quality = CGFloat(m["quality"] as? Double ?? (source.isDisplay ? 0.68 : 0.86))
      var roiRect: CGRect?
      if let roi = m["roi"] as? Packet, let rw = roi["w"] as? Double, let rh = roi["h"] as? Double,
        rw > 1, rh > 1
      {
        roiRect = CGRect(
          x: roi["x"] as? Double ?? 0, y: roi["y"] as? Double ?? 0, width: rw, height: rh)
      }
      let fresh: Snapshot
      if source.isDisplay {
        fresh = try await Snapshot.captureDisplay(
          maxDim: maxDim, quality: quality, roi: roiRect, displayID: source.displayID,
          preferredPID: preferredCapturePID)
      } else if let filter = source.filter {
        fresh = try await Snapshot.take(filter)
      } else {
        throw SightError.window
      }
      try Task.checkCancellation()
      guard engineTurn == token, let target = fresh.source,
        target.isDisplay == source.isDisplay, target.bounds.equalTo(source.bounds),
        source.isDisplay
          ? target.displayID == source.displayID
          : target.id == source.id && target.pid == source.pid
      else { throw SightError.moved }
      if op == "frame" {
        if roiRect == nil { replacePreview(fresh) }
        return "data:image/jpeg;base64," + fresh.jpeg.base64EncodedString()
      }
      guard let roi = m["region"] as? Packet else { throw Problem.malformed }
      let hash = try fresh.fingerprint(roi)
      if let previous = photo, try previous.fingerprint(roi) != hash { throw SightError.moved }
      return hash
    case "watch":
      let dur = (m["duration_s"] as? NSNumber)?.doubleValue ?? 5.0
      let frames = (m["frames"] as? NSNumber)?.intValue ?? 6
      let listen = m["listen"] as? Bool ?? true
      let maxDim = CGFloat((m["max_dim"] as? NSNumber)?.doubleValue ?? 1440)
      let quality = CGFloat((m["quality"] as? NSNumber)?.doubleValue ?? 0.72)
      var roiRect: CGRect?
      if let roi = m["roi"] as? Packet,
        let rw = (roi["w"] as? NSNumber)?.doubleValue,
        let rh = (roi["h"] as? NSNumber)?.doubleValue,
        rw > 1, rh > 1
      {
        roiRect = CGRect(
          x: (roi["x"] as? NSNumber)?.doubleValue ?? 0,
          y: (roi["y"] as? NSNumber)?.doubleValue ?? 0,
          width: rw, height: rh)
      }
      let out = try await MediaWatcher.watch(
        duration: dur, frames: frames, listen: listen, roi: roiRect, maxDim: maxDim,
        quality: quality, target: source
      ) { [weak self] msg in
        self?.cursor.setStatus(msg)
        self?.hudText = msg
      }
      try Task.checkCancellation()
      guard engineTurn == token else { throw SightError.moved }
      return out
    default: throw Problem.malformed
    }
  }
}
