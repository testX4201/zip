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
          if submit { runOrdinary() } else { answerLive() }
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
    if action != "label" && action != "open" && photo?.source == nil {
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
    let source = saved?.source
    let selectedModel = isConnected ? model : nil
    stop()
    let token = UUID()
    engineTurn = token
    current = q
    input = ""
    working = true
    failure = ""
    info = ""
    point = nil
    stream = kind == "agent" ? "Looking at the selected window…" : "Preparing local command…"
    task = Task { @MainActor in
      defer {
        if engineTurn == token {
          engineTurn = nil
          working = false
          stream = ""
          current = ""
          window?.level = pinned ? .floating : .normal
          focusTick += 1
        }
      }
      do {
        let result = try await engine.run(q, model: selectedModel, shot: saved, point: selected) {
          [weak self] packet in
          guard let self, self.engineTurn == token else { throw CancellationError() }
          return try await self.respond(packet, source: source, token: token)
        }
        guard engineTurn == token else { return }
        let answer = result["text"] as? String ?? "Done."
        turns.append(
          Turn(mode: .ask, question: q, answer: answer, local: result["local"] as? Bool ?? false))
        if turns.count > 20 { turns.removeFirst() }
        if let source, (result["applied"] as? Int ?? 0) > 0, kind == "local" {
          if let fresh = try? await Snapshot.take(source.filter), engineTurn == token {
            replacePreview(fresh)
          }
        }
      } catch {
        guard engineTurn == token else { return }
        if let e = error as? JobError {
          failure = e.detail
        } else if let e = error as? SightError {
          failure = e.localizedDescription
        } else {
          failure = messageFor(error)
        }
        if failure == "Cancelled" {
          failure = ""
          info = "Cancelled."
        }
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
  func respond(_ m: Packet, source: CaptureTarget?, token: UUID) async throws -> Any {
    try Task.checkCancellation()
    let op = m["op"] as? String ?? ""
    switch op {
    case "review":
      guard let step = m["step"] as? Packet, let title = m["title"] as? String else {
        throw Problem.malformed
      }
      let image = step["action"] as? String == "open" ? nil : photo
      stream = "Waiting for you…"
      NSApp.activate(ignoringOtherApps: true)
      window?.makeKeyAndOrderFront(nil)
      let decision = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
        approvalWait = c
        approval = Approval(
          title: title, details: m["details"] as? String ?? "", step: step, image: image)
      }
      try Task.checkCancellation()
      if decision { try await Task.sleep(for: .milliseconds(220)) }
      return decision
    case "inference":
      guard let body = m["body"] as? Packet, isConnected, source != nil else {
        throw Problem.malformed
      }
      stream = "Planning the next step…"
      return try await Provider.desktop(body, key: key, model: model, session: transport)
    case "mark":
      guard let mark = m["mark"] as? Packet else { throw Problem.malformed }
      guide.mark(mark, source: source)
      return true
    default: break
    }
    guard let source else { throw SightError.window }
    try source.check()
    switch op {
    case "activate":
      window?.level = .normal
      try await source.activateWindow()
      return true
    case "guard":
      guard let step = m["step"] as? Packet else { throw Problem.malformed }
      try source.verify(step)
      return true
    case "frame", "patch":
      let fresh = try await Snapshot.take(source.filter)
      try Task.checkCancellation()
      guard engineTurn == token, let target = fresh.source, target.id == source.id,
        target.pid == source.pid, target.bounds.equalTo(source.bounds)
      else { throw SightError.moved }
      if op == "frame" {
        replacePreview(fresh)
        return "data:image/jpeg;base64," + fresh.jpeg.base64EncodedString()
      }
      guard let roi = m["region"] as? Packet else { throw Problem.malformed }
      let hash = try fresh.fingerprint(roi)
      if let previous = photo, try previous.fingerprint(roi) != hash { throw SightError.moved }
      return hash
    default: throw Problem.malformed
    }
  }
}
