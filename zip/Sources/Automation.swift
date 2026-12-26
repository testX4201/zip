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
    if globalDictating { cancelGlobalDictation() }
    inputGuard.stop()
    ScreenWatch.shared.stop()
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
    let zeroWindowActions: Set<String> = ["label", "open", "window", "url", "system", "hybrid", "instant"]
    if !autoWholeScreen && !autoLocal
      && !(action.map { zeroWindowActions.contains($0) } ?? false)
      && photo?.source == nil
    {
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
    let initialBounds =
      saved?.source?.bounds
      ?? CaptureTarget.mainDisplayFallback(preferredPID: saved?.source?.pid ?? preferredCapturePID ?? 0).bounds
    let initialCenter = CGPoint(x: initialBounds.midX, y: initialBounds.midY)
    hudDisplayPoint = initialCenter
    if kind == "agent" {
      cursor.beginSession(label: "Thinking", near: initialCenter)
      inputGuard.start { [weak self] in
        guard let self, self.working else { return }
        if self.steering {
          self.cancelSteering()
          return
        }
        self.stopEngine()
        self.info = "Cancelled."
      }
    }
    stepCount = 0
    hudText = kind == "agent" ? "Thinking…" : "Running…"
    hudActive = false
    let token = UUID()
    engineTurn = token
    agentTask = kind == "agent"
    unheard = []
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
      var quiet = talk.active
      var outcome = "The task was stopped."
      defer {
        if engineTurn == token {
          let draft = closeSteering()
          let late = unheard
          unheard = []
          let waiting = late.isEmpty ? nil : taskEnd
          if waiting != nil { taskEnd = nil }
          engineTurn = nil
          agentTask = false
          working = false
          stream = ""
          current = ""
          hudActive = false
          hudText = ""
          stepCount = 0
          inputGuard.stop()
          ScreenWatch.shared.stop()
          NativePointer.releaseHeldButtons(cursor: cursor)
          cursor.endSession()
          hudDisplayPoint = nil
          leaveHUD?()
          window?.level = .floating
          if !draft.isEmpty {
            input = draft
            pausedInput = draft
          }
          presentPanel?(!quiet || !draft.isEmpty)
          if !quiet || !draft.isEmpty { focusTick += 1 }
          // Said in the last moment, when the task was already over: carry on from there.
          if !late.isEmpty, failure.isEmpty {
            Task { @MainActor in
              self.startEngine(late.joined(separator: "\n"), kind: "agent")
              if self.working { self.taskEnd = waiting } else { waiting?(self.failure) }
            }
          } else if !late.isEmpty {
            input = late.joined(separator: "\n")
            pausedInput = input
            waiting?(failure)
          } else {
            reportEnd(failure.isEmpty ? outcome : "It didn’t work: " + failure)
          }
        }
      }
      do {
        // The agent asks for a screenshot itself, and only when words on the page can't do.
        let effectiveShot = autoWholeScreen || autoLocal ? nil : saved
        let screen = saved?.source.flatMap { $0.isDisplay ? $0 : nil }
        var activeSource: CaptureTarget? =
          autoWholeScreen || autoLocal
          ? screen
            ?? CaptureTarget.mainDisplayFallback(
              preferredPID: saved?.source?.pid ?? preferredCapturePID ?? 0)
          : saved?.source
        let front = preferredCapturePID.flatMap { NSRunningApplication(processIdentifier: $0) }
        // An image someone attached, or a window they pinned, is part of the question.
        let attachment =
          autoWholeScreen && saved?.autoCaptured == false && saved?.source?.isDisplay != true
          ? saved : nil
        let result = try await engine.run(
          q, model: selectedModel, shot: effectiveShot, point: selected, trust: selectedTrust,
          thinking: selectedThinking, memory: currentMemory, history: recentHistory,
          fallbackTarget: activeSource, front: front, attachment: attachment,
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
            case "steered":
              if !self.unheard.isEmpty { self.unheard.removeFirst() }
              if let text = packet["text"] as? String {
                self.hudText = "Got it: " + text
                self.stream = self.hudText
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
        // Zip just worked in another app that the person is looking at. Show the answer, but leave
        // the keyboard where it is.
        outcome = answer
        quiet =
          talk.active || kind == "agent" && (result["applied"] as? Int ?? 0) > 0
          && NSWorkspace.shared.frontmostApplication?.processIdentifier
            != ProcessInfo.processInfo.processIdentifier
        turns.append(
          Turn(
            mode: .ask, question: q, answer: answer, timing: elapsedMs,
            local: result["local"] as? Bool ?? false))
        if turns.count > 20 { turns.removeFirst() }
        if captionsEnabled, !answer.isEmpty, window?.isVisible != true {
          captions.show(answer, timingMs: elapsedMs, persistent: false)
        }
        if speakReplies, !talk.active, !answer.isEmpty {
          speaker.speak(answer, geminiKey: hasGemini ? Vault.gemini.read() : nil, voice: geminiVoice)
        }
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
    // Reading every word takes a third of a second of every core. Only Point needs it.
    guard intent == .point, !working else { return }
    readLabels(snapshot)
  }
  private static var labelCache: [(Data, [LabelBox])] = []
  func readLabels(_ snapshot: Snapshot) {
    let jpg = snapshot.jpeg
    if let hit = Self.labelCache.first(where: { $0.0 == jpg })?.1 {
      self.cache = hit
      scanJob = Task { @MainActor [weak self] in
        guard let self, !Task.isCancelled, self.photo?.id == snapshot.id else { return }
        if self.intent == .point { self.liveEdit() }
      }
      return
    }
    scanJob = Task { @MainActor [weak self] in
      let labels = try? await Task.detached(priority: .userInitiated) {
        try Snapshot.read(jpg)
      }.value
      guard let self, !Task.isCancelled, self.photo?.id == snapshot.id else { return }
      let resolved = labels ?? []
      if !resolved.isEmpty {
        Self.labelCache.removeAll { $0.0 == jpg }
        Self.labelCache.append((jpg, resolved))
        if Self.labelCache.count > 4 { Self.labelCache.removeFirst() }
      }
      self.cache = resolved
      if self.intent == .point { self.liveEdit() }
    }
  }
  /// Opens the box for a new instruction. The task keeps what it has done and waits.
  func beginSteering() {
    guard canSteer else { return }
    steerIdle?.cancel()
    if !steering {
      steerText = ""
      steerNote = ""
      steering = true
      engine.hold(true)
      InputGate.close()
    }
    takeKeys?(true)
    // Somebody who opened the box and walked away shouldn't leave the task waiting for ever,
    // even if a few characters were typed and abandoned.
    steerIdle = Task { @MainActor [weak self] in
      var lastDraft = self?.steerText ?? ""
      var staleCycles = 0
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(15))
        guard let self, !Task.isCancelled, self.steering else { return }
        if self.listening {
          staleCycles = 0
          continue
        }
        let nowDraft = self.steerText
        if nowDraft.isEmpty {
          if staleCycles >= 1 { break }
          staleCycles += 1
        } else if nowDraft == lastDraft {
          staleCycles += 1
          if staleCycles >= 3 { break } // 45s unchanged draft -> auto-cancel
        } else {
          lastDraft = nowDraft
          staleCycles = 0
        }
      }
      self?.cancelSteering()
    }
  }
  /// Closes the box and gives the keyboard back. Returns what was typed but not sent.
  @discardableResult func closeSteering(instruction: Bool = false) -> String {
    steerIdle?.cancel()
    steerIdle = nil
    guard steering else {
      InputGate.open(instruction: instruction)
      return ""
    }
    if listening {
      voice.stop()
      listening = false
      voiceLevel = 0
    }
    let draft = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
    steering = false
    steerText = ""
    takeKeys?(false)
    InputGate.open(instruction: instruction)
    return draft
  }
  func cancelSteering() {
    closeSteering()
    engine.hold(false)
  }
  func sendSteering() {
    guard steering else { return }
    guard !steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      cancelSteering()
      return
    }
    // The instruction goes first, so nothing old slips through when the keyboard is free again.
    if deliver(steerText) { closeSteering(instruction: true) }
  }
  /// Typing, dictation and live voice all change a running task through here.
  @discardableResult func deliver(_ words: String) -> Bool {
    let text = words.trimmingCharacters(in: .whitespacesAndNewlines)
    guard canSteer, !text.isEmpty else { return false }
    guard !KeyOwner.appears(in: text), key.isEmpty || !text.contains(key) else {
      steerNote = "That has an API key in it, so Zip didn’t send it."
      return false
    }
    recordPrompt(text)
    unheard.append(text)
    engine.steer(text)
    hudText = "Changing course…"
    stream = hudText
    cursor.setStatus("Changing course…")
    return true
  }
  func steerByVoice() {
    guard steering else { return }
    if globalDictating { cancelGlobalDictation() }
    if listening {
      if !dictationStopCuePlayed {
        dictationStopCuePlayed = true
        SoundCue.playStop()
      }
      voice.flushAndFinish()
      return
    }
    speaker.stop()
    let start = steerText.isEmpty ? "" : steerText + " "
    listening = true
    dictationStopCuePlayed = false
    SoundCue.playStart()
    let gKey = hasGemini ? Vault.gemini.read() : nil
    let selectedEngine = dictationEngine
    let smart = dictationSmartMode
    let vocab = dictationVocabulary()
    Task { @MainActor in
      do {
        try await voice.listen(
          geminiKey: gKey,
          engine: selectedEngine,
          smartMode: smart,
          vocabulary: vocab,
          onChange: { [weak self] words in
            if self?.steering == true { self?.steerText = start + words }
          },
          onLevel: { [weak self] level in self?.voiceLevel = level },
          finish: { [weak self] problem in
            guard let self, self.steering else { return }
            self.listening = false
            self.voiceLevel = 0
            if !self.dictationStopCuePlayed {
              self.dictationStopCuePlayed = true
              SoundCue.playStop()
            }
            self.dictationStopCuePlayed = false
            if let problem { self.steerNote = problem } else { self.sendSteering() }
          })
      } catch {
        voice.stop()
        listening = false
        dictationStopCuePlayed = false
        voiceLevel = 0
        steerNote =
          (error as? SightError)?.localizedDescription
          ?? (error as? Gemini.Failure)?.localizedDescription
          ?? SightError.unavailable.localizedDescription
      }
    }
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
      if talk.active {
        talk.tell("The task needs permission: \(title). The person has to click Allow or Cancel in Zip.")
      }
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
      warmedAt = ProcessInfo.processInfo.systemUptime
      let wantSteps = m["stream_steps"] as? Bool == true
      let stepHandler: (@MainActor (String, Int, Packet) -> Void)?
      if wantSteps, let reqId = m["id"] as? String, let reqSeq = (m["seq"] as? NSNumber)?.intValue {
        stepHandler = { [weak self] tool, idx, step in
          self?.engine.streamStep(id: reqId, seq: reqSeq, tool: tool, index: idx, step: step)
        }
      } else {
        stepHandler = nil
      }
      return try await Provider.desktop(
        body, key: key, model: model, session: transport, onStep: stepHandler)
    case "paste":
      guard let text = m["text"] as? String else { throw Problem.malformed }
      _ = try await InputGate.pass(InputGate.instructions)
      try await ClipboardPaste.paste(text)
      ScreenWatch.shared.invalidateLatestFrame()
      return true
    case "paste_image":
      guard let png = m["png_base64"] as? String else { throw Problem.malformed }
      _ = try await InputGate.pass(InputGate.instructions)
      try await ClipboardPaste.pasteImageBase64(png)
      ScreenWatch.shared.invalidateLatestFrame()
      return true
    case "system":
      return await SystemControl.handle(m, preferredPID: preferredCapturePID)
    case "clipboard":
      return SystemControl.clipboard(m)
    case "windows":
      let action = (m["do"] as? String ?? "list").lowercased()
      let res: Packet
      switch action {
      case "list":
        res = WindowManager.list()
      case "focus":
        res = await WindowManager.focus(m)
      case "minimize":
        res = await WindowManager.minimize(m)
      case "move":
        res = await WindowManager.move(m)
      case "space":
        res = await WindowManager.switchSpace(direction: m["direction"] as? String ?? "")
      default:
        res = ["ok": false, "error": "Unknown windows action."]
      }
      if res["ok"] as? Bool == true, let db = res["display_bounds"] as? Packet,
        let dx = (db["x"] as? NSNumber)?.doubleValue,
        let dy = (db["y"] as? NSNumber)?.doubleValue,
        let dw = (db["width"] as? NSNumber)?.doubleValue,
        let dh = (db["height"] as? NSNumber)?.doubleValue, dw > 0, dh > 0
      {
        let center = CGPoint(x: dx + dw / 2, y: dy + dh / 2)
        hudDisplayPoint = center
        if let next = CaptureTarget.display(at: center), source?.isDisplay != false {
          if next.displayID != source?.displayID {
            ScreenWatch.shared.stop()
          }
          updateSource?(next)
        }
      }
      return res
    case "ax_controls":
      let b = source?.bounds ?? CaptureTarget.mainDisplayFallback(preferredPID: preferredCapturePID ?? 0).bounds
      let lim = min(96, max(16, (m["limit"] as? NSNumber)?.intValue ?? 72))
      return WindowManager.axControls(bounds: b, limit: lim)
    case "ax_hit_test":
      guard let sx = (m["screen_x"] as? NSNumber)?.doubleValue,
        let sy = (m["screen_y"] as? NSNumber)?.doubleValue
      else {
        return ["ok": false, "error": "screen_x and screen_y are required."]
      }
      if let hit = WindowManager.axActionableLabel(at: CGPoint(x: sx, y: sy)) {
        return ["ok": true, "role": hit.role, "label": hit.label]
      }
      return ["ok": true]
    case "browser":
      return await BrowserLink.handle(m, preferredPID: preferredCapturePID)
    case "web":
      return await WebReader.shared.handle(m)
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
    case "display":
      let point = (m["screen_x"] as? NSNumber).flatMap { x in
        (m["screen_y"] as? NSNumber).map { CGPoint(x: x.doubleValue, y: $0.doubleValue) }
      }
      // A window someone pinned stays the target. Only a whole display can be swapped for another.
      guard let source, source.isDisplay, let next = CaptureTarget.display(at: point) else {
        return NSNull()
      }
      if next.displayID != source.displayID {
        ScreenWatch.shared.stop()
        updateSource?(next)
      }
      return CaptureTarget.packet(next.bounds)
    case "mark":
      guard let mark = m["mark"] as? Packet else { throw Problem.malformed }
      guide.mark(mark, source: source)
      return true
    case "frame":
      if source == nil || (source?.isDisplay == true && source?.filter == nil) {
        var roiRect: CGRect?
        if let roi = m["roi"] as? Packet, let rw = roi["w"] as? Double, let rh = roi["h"] as? Double,
          rw > 1, rh > 1
        {
          roiRect = CGRect(
            x: roi["x"] as? Double ?? 0, y: roi["y"] as? Double ?? 0, width: rw, height: rh)
        }
        let maxDim = CGFloat(m["max_dim"] as? Int ?? (roiRect != nil ? 1152 : 1440))
        let quality = CGFloat(m["quality"] as? Double ?? (roiRect != nil ? 0.84 : 0.78))
        let drawGrid = m["grid"] as? Bool ?? true
        let fresh = try await Snapshot.captureDisplay(
          maxDim: maxDim, quality: quality, roi: roiRect,
          displayID: source?.displayID, preferredPID: preferredCapturePID, grid: drawGrid)
        try Task.checkCancellation()
        if let freshSrc = fresh.source { updateSource?(freshSrc) }
        if let r = roiRect {
          if let raw = fresh.rawImage { lastRoiCapture = (raw, r) }
        } else {
          lastRoiCapture = nil
          replacePreview(fresh)
        }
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
      ?? (op == "pointer" || op == "pointer_batch" || op == "reflex_native" || op == "live" || op == "pixel_settle"
        || op == "screen_mark"
        || op == "activate" || op == "guard" || op == "file_drop"
        ? CaptureTarget.mainDisplayFallback(preferredPID: preferredCapturePID ?? 0) : nil)
    guard let source = resolvedSource else {
      throw CGPreflightScreenCaptureAccess() ? SightError.window : SightError.screenRecording
    }
    try source.check()
    switch op {
    case "activate":
      _ = try await InputGate.pass(InputGate.instructions)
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
      _ = try await InputGate.pass(InputGate.instructions)
      try source.verify(step)
      return true
    case "pointer":
      if !hudActive { window?.orderOut(nil) }
      let res = try await NativePointer.perform(
        m, source: source, cursor: cursor, enterHUD: enterHUD)
      if res["ok"] as? Bool == true {
        let act = (res["action"] as? String ?? "").lowercased()
        if act != "wait" && act != "move" {
          ScreenWatch.shared.invalidateLatestFrame()
        }
      }
      return res
    case "pointer_batch":
      if !hudActive { window?.orderOut(nil) }
      let res = try await NativePointer.performBatch(
        m, source: source, cursor: cursor, enterHUD: enterHUD)
      if res["ok"] as? Bool == true || (res["count"] as? Int ?? 0) > 0 {
        ScreenWatch.shared.invalidateLatestFrame()
      }
      return res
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
      _ = try await InputGate.pass(InputGate.instructions)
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
      let anchorPID = (m["anchor_pid"] as? NSNumber).map { pid_t($0.int32Value) }
      return try await ReflexEngine.run(
        mode: mode, roi: roi, count: count, maxMs: maxMs, trigger: trigger, target: source,
        anchorPID: anchorPID
      ) { [weak self] pt in
        self?.cursor.move(toGlobal: pt, kind: "click", label: "Target", fast: true)
      }
    case "live":
      let rule = m["rule"] as? String ?? ""
      guard rule.count < 64_000 else { throw Problem.malformed }
      _ = try await InputGate.pass(InputGate.instructions)
      enterHUD?(nil)
      let point = (m["screen_x"] as? NSNumber).flatMap { x in
        (m["screen_y"] as? NSNumber).map { CGPoint(x: x.doubleValue, y: $0.doubleValue) }
      }
      let anchorPID = (m["anchor_pid"] as? NSNumber).map { pid_t($0.int32Value) }
      let anchorFrame: CGRect? = (m["anchor_frame"] as? Packet).flatMap { f in
        guard let x = (f["x"] as? NSNumber)?.doubleValue,
          let y = (f["y"] as? NSNumber)?.doubleValue,
          let w = (f["width"] as? NSNumber)?.doubleValue,
          let h = (f["height"] as? NSNumber)?.doubleValue, w > 0, h > 0
        else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
      }
      return try await Watcher.play(
        rule: rule, seconds: max(1, min(300, (m["seconds"] as? NSNumber)?.doubleValue ?? 30)),
        at: point, area: source.bounds, preferredPID: preferredCapturePID,
        anchorPID: anchorPID, anchorFrame: anchorFrame
      ) { [weak self] p in self?.cursor.move(toGlobal: p, kind: "click", label: nil, fast: true) }
    case "screen_mark":
      return try await ScreenWatch.shared.mark(source)
    case "pixel_settle":
      return try await ScreenWatch.shared.settle(
        source, quietMs: (m["quiet_ms"] as? NSNumber)?.intValue ?? 70,
        idleMs: (m["idle_ms"] as? NSNumber)?.intValue ?? 95,
        ceilingMs: (m["ceiling_ms"] as? NSNumber)?.intValue ?? 420,
        sinceMark: m["since_mark"] as? Bool ?? false,
        stopOnChange: m["stop_on_change"] as? Bool ?? false)
    case "ocr":
      let fast = m["fast"] as? Bool ?? true
      if let roi = m["roi"] as? Packet,
        let rw = roi["w"] as? Double, let rh = roi["h"] as? Double, rw > 1, rh > 1
      {
        let rx = max(0, min(1000, roi["x"] as? Double ?? 0))
        let ry = max(0, min(1000, roi["y"] as? Double ?? 0))
        let effW = min(1000 - rx, rw)
        let effH = min(1000 - ry, rh)
        let targetRoi = CGRect(x: rx, y: ry, width: effW, height: effH)
        var cropCG: CGImage? = nil
        if let cached = lastRoiCapture,
          abs(cached.rect.minX - targetRoi.minX) < 1.5,
          abs(cached.rect.minY - targetRoi.minY) < 1.5,
          abs(cached.rect.width - targetRoi.width) < 1.5,
          abs(cached.rect.height - targetRoi.height) < 1.5
        {
          cropCG = cached.image
        } else if let raw = photo?.rawImage {
          let px = CGRect(
            x: CGFloat(rx / 1000.0) * CGFloat(raw.width),
            y: CGFloat(ry / 1000.0) * CGFloat(raw.height),
            width: max(8, CGFloat(effW / 1000.0) * CGFloat(raw.width)),
            height: max(8, CGFloat(effH / 1000.0) * CGFloat(raw.height))
          ).integral
          cropCG = raw.cropping(to: px)
        }
        guard let cg = cropCG else { return [] }
        let boxes: [LabelBox] = await withCheckedContinuation { cont in
          Snapshot.ocrQueue.async {
            cont.resume(returning: (try? Snapshot.read(cg, fast: false, minHeight: 0.0)) ?? [])
          }
        }
        return boxes.prefix(100).map { b -> Packet in
          [
            "text": PrivacyShield.redact(b.text),
            "x": Int((rx + b.rect.midX * effW).rounded()),
            "y": Int((ry + b.rect.midY * effH).rounded()),
          ]
        }
      }
      let rawCG = photo?.rawImage
      let jpegData = photo?.jpeg
      guard rawCG != nil || jpegData != nil else { return [] }
      let boxes: [LabelBox] = await withCheckedContinuation { cont in
        Snapshot.ocrQueue.async {
          if let rawCG {
            cont.resume(returning: (try? Snapshot.read(rawCG, fast: fast, minHeight: 0.003)) ?? [])
          } else if let jpegData {
            cont.resume(returning: (try? Snapshot.read(jpegData, fast: fast, minHeight: 0.003)) ?? [])
          } else {
            cont.resume(returning: [])
          }
        }
      }
      return boxes.prefix(160).map { b -> Packet in
        [
          "text": PrivacyShield.redact(b.text),
          "x": Int((b.rect.midX * 1000).rounded()),
          "y": Int((b.rect.midY * 1000).rounded()),
        ]
      }
    case "frame", "patch":
      var roiRect: CGRect?
      if let roi = m["roi"] as? Packet, let rw = roi["w"] as? Double, let rh = roi["h"] as? Double,
        rw > 1, rh > 1
      {
        roiRect = CGRect(
          x: roi["x"] as? Double ?? 0, y: roi["y"] as? Double ?? 0, width: rw, height: rh)
      }
      let maxDim = CGFloat(
        m["max_dim"] as? Int ?? (roiRect != nil ? 1152 : (source.isDisplay ? 1440 : 1600)))
      let quality = CGFloat(
        m["quality"] as? Double ?? (roiRect != nil ? 0.84 : (source.isDisplay ? 0.78 : 0.86)))
      let drawGrid = m["grid"] as? Bool ?? (op == "frame")
      let fresh: Snapshot
      if source.isDisplay {
        fresh = try await Snapshot.captureDisplay(
          maxDim: maxDim, quality: quality, roi: roiRect, displayID: source.displayID,
          preferredPID: preferredCapturePID, grid: drawGrid)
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
        if let r = roiRect {
          if let raw = fresh.rawImage { lastRoiCapture = (raw, r) }
        } else {
          lastRoiCapture = nil
          replacePreview(fresh)
        }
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
