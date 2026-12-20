import Foundation

// A trailing timer alone never fires during uninterrupted speech. The deadline starts
// with the first unserved edit, and subsequent edits cannot push that deadline back.
struct Cadence {
  var pending: Double?
  var last: Double = -100
  var sent = 0
  mutating func delay(now: Double, speaking: Bool) -> Double {
    if pending == nil { pending = now }
    let pause: Double = speaking ? 0.19 : 0.23
    let at = min(now + pause, (pending ?? now) + (sent == 0 ? 0.46 : 1.15))
    return max(0, max(at, last + (sent < 10 ? 1.18 : 2.25)) - now)
  }
  mutating func begin(now: Double) {
    pending = nil
    last = now
    sent += 1
  }
  static func eligible(_ text: String) -> Bool {
    let chars = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return chars.count >= 2
  }
}
@MainActor final class Live: ObservableObject {
  typealias Infer = @MainActor (String, @escaping @MainActor (String) -> Void) async throws -> Reply
  @Published var enabled = false
  @Published var preview = ""
  @Published var prompt = ""
  @Published var waiting = false
  @Published var message = ""
  @Published var sent = 0
  @Published var first: Int?
  @Published var committed = false
  var complete: ((String, Reply) -> Void)?
  var active: Bool { waiting || committed || !preview.isEmpty }
  private var visible = 0
  private var serial = 0
  private var pendingTask: Task<Void, Never>?
  private var typing = ""
  private var inflight: [Int: (q: String, task: Task<Void, Never>)] = [:]
  private var result: (String, Reply)?
  private var cadence = Cadence()
  private var generation = UUID()
  private var keep: Int?
  private var now: Double { ProcessInfo.processInfo.systemUptime }

  func clear(off: Bool = false) {
    generation = UUID()
    pendingTask?.cancel()
    pendingTask = nil
    for j in inflight.values { j.task.cancel() }
    inflight.removeAll()
    keep = nil
    result = nil
    typing = ""
    preview = ""
    prompt = ""
    first = nil
    waiting = false
    message = ""
    committed = false
    if off {
      enabled = false
      cadence = Cadence()
      sent = 0
    } else {
      cadence.pending = nil
    }
  }
  func start() {
    clear(off: true)
    enabled = true
  }
  func schedule(_ input: String, speaking: Bool, run: @escaping Infer) {
    guard enabled, !committed else { return }
    let query = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard query != typing else { return }
    pendingTask?.cancel()
    if !Cadence.eligible(query) {
      clear()
      return
    }
    if !typing.isEmpty
      && !(query.hasPrefix(typing) || typing.hasPrefix(query)
        || query.prefix(10) == typing.prefix(10))
    {
      clear()
    }
    typing = query
    if inflight.values.contains(where: { $0.q == query }) || result?.0 == query {
      for k in Array(inflight.keys) where inflight[k]?.q != query { drop(k) }
      if let r = result, r.0 == query {
        prompt = query
        preview = r.1.text
        first = r.1.first
      }
      waiting = !inflight.isEmpty
      return
    }
    waiting = true
    let delay = max(query.count < 6 ? 0.42 : 0, cadence.delay(now: now, speaking: speaking))
    let token = generation
    pendingTask = Task { [weak self] in
      do { try await Task.sleep(for: .seconds(delay)) } catch { return }
      guard let self, self.generation == token, self.enabled, query == self.typing else { return }
      self.launch(query, run)
    }
  }
  private func drop(_ key: Int) { inflight.removeValue(forKey: key)?.task.cancel() }
  private func launch(_ query: String, _ run: @escaping Infer) {
    serial += 1
    let n = serial
    let token = generation
    cadence.begin(now: now)
    sent = cadence.sent
    if inflight.count >= 2, let old = inflight.keys.min() { drop(old) }
    let job = Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        let response = try await run(query) { [weak self] chunk in
          guard let self, token == self.generation, self.inflight[n] != nil, n >= self.visible
          else { return }
          if n != self.visible {
            self.visible = n
            self.prompt = query
            self.preview = ""
            self.first = nil
            self.result = nil
            for old in Array(self.inflight.keys) where old < n { self.drop(old) }
          }
          self.preview += chunk
        }
        guard token == self.generation, self.inflight[n] != nil else { return }
        self.inflight[n] = nil
        if self.keep == n {
          self.finish(query, response)
          return
        }
        if n >= self.visible {
          self.visible = n
          self.result = (query, response)
          self.prompt = query
          self.preview = response.text
          self.first = response.first
        }
        self.waiting = !self.inflight.isEmpty || (self.typing != self.prompt)
      } catch {
        guard token == self.generation, self.inflight[n] != nil else { return }
        self.inflight[n] = nil
        if query == self.typing || self.keep == n {
          self.clear(off: true)
          self.message = messageFor(error)
        }
      }
    }
    inflight[n] = (query, job)
  }
  // Return adopts a matching in-progress stream instead of making a duplicate call.
  func accept(_ text: String) -> Bool {
    guard enabled, !committed else { return false }
    if let r = result, r.0 == text {
      finish(text, r.1)
      return true
    }
    guard let n = inflight.first(where: { $0.value.q == text })?.key else { return false }
    pendingTask?.cancel()
    keep = n
    committed = true
    for j in Array(inflight.keys) where n != j { drop(j) }
    return true
  }
  private func finish(_ query: String, _ r: Reply) {
    clear()
    complete?(query, r)
  }
}
