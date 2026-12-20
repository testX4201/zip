import AppKit

@MainActor func fixture() -> Data {
  let img = NSImage(size: NSSize(width: 750, height: 336))
  img.lockFocus()
  NSColor.white.setFill()
  NSRect(x: 0, y: 0, width: 750, height: 336).fill()
  func label(_ text: String, _ x: CGFloat, _ y: CGFloat, _ size: CGFloat, _ color: NSColor = .black)
  {
    (text as NSString).draw(
      at: NSPoint(x: x, y: y),
      withAttributes: [
        .font: NSFont.systemFont(ofSize: size, weight: .semibold), .foregroundColor: color,
      ])
  }
  label("Invoices", 34, 264, 36)
  for (i, row) in [
    ["Pine & Pixel", "08 Jan", "$860", "Paid"], ["Leto & Co.", "14 Jan", "$2,180", "Unpaid"],
    ["Healy Audio", "21 Jan", "$1,090", "Unpaid"],
  ].enumerated() {
    let y = CGFloat(190 - i * 72)
    for (c, x) in [34, 309, 438, 602].enumerated() {
      label(row[c], CGFloat(x), y, 25, c == 3 ? .systemBlue : .black)
    }
  }
  img.unlockFocus()
  return NSBitmapImageRep(data: img.tiffRepresentation!)!.representation(
    using: .jpeg, properties: [.compressionFactor: 0.92])!
}
@MainActor func probe(_ key: String, _ model: Model, progress: @escaping (String) -> Void)
  async throws -> String
{
  progress("Checking text streaming…")
  let a = try await Provider.ask(
    key: key, model: model, system: "Return only the requested value.",
    prompt: "What is 19 + 23? Reply only with the digits.", limit: 192)
  guard a.text.trimmingCharacters(in: .whitespacesAndNewlines).contains("42") else {
    throw Problem.badTest
  }
  progress("Text passed · Checking a sample invoice image…")
  let b = try await Provider.ask(
    key: key, model: model,
    system: "Read the supplied fictional invoice screenshot. Reply only with the requested value.",
    prompt: "Which unpaid invoice is due first? Return just that client's name.", image: fixture(),
    limit: 256)
  guard b.text.localizedCaseInsensitiveContains("Leto") else { throw Problem.badTest }
  return "Text \(a.first) ms  ·  Vision \(b.first) ms"
}

// A generated UI with no connection to any Mac application. Only the in-memory
// driver can reveal the second image, and only by hitting the correct button.
@MainActor func invoiceWindow(code: String?) throws -> Data {
  let image = NSImage(size: NSSize(width: 900, height: 500))
  image.lockFocus()
  NSColor.white.setFill()
  CGRect(x: 0, y: 0, width: 900, height: 500).fill()
  func line(_ value: String, _ x: Int, _ top: Int, _ size: CGFloat, _ color: NSColor = .black) {
    (value as NSString).draw(
      at: NSPoint(x: x, y: 500 - top - Int(size * 1.2)),
      withAttributes: [
        .font: NSFont.systemFont(ofSize: size, weight: .semibold), .foregroundColor: color,
      ])
  }
  if let code {
    line("Leto & Co.   /   Invoice details", 45, 42, 36)
    line("Unpaid     $2,180     Due January 14", 45, 160, 25)
    line("Reference code", 45, 265, 23)
    line(code, 45, 310, 49, .systemBlue)
  } else {
    line("January invoices", 45, 39, 37)
    for (index, row) in [
      ["Pine & Pixel", "Jan 08", "Paid"], ["Leto & Co.", "Jan 14", "Unpaid"],
      ["Healy Audio", "Jan 21", "Unpaid"],
    ].enumerated() {
      let y = 129 + index * 103
      line(row[0], 45, y + 20, 26)
      line(row[1], 330, y + 20, 26)
      line(row[2], 499, y + 20, 26)
      NSColor.systemBlue.setFill()
      NSBezierPath(
        roundedRect: CGRect(x: 662, y: 500 - y - 74, width: 182, height: 74), xRadius: 15,
        yRadius: 15
      ).fill()
      line("Open", 720, y + 20, 26, .white)
    }
  }
  image.unlockFocus()
  guard let tiff = image.tiffRepresentation,
    let data = NSBitmapImageRep(data: tiff)?.representation(
      using: .jpeg, properties: [.compressionFactor: 0.93])
  else { throw Problem.badTest }
  return data
}
@MainActor func testInvoiceLoop(
  _ engine: Engine, _ secret: String, _ model: Model, session: URLSession,
  progress: @escaping (String) -> Void
) async throws -> Int {
  let code = "LETO-" + String(Int.random(in: 10000...99999))
  let target: Packet = [
    "pid": -1, "name": "Sample invoices", "bundle": "dev.zip.fixture",
    "bounds": ["x": 0, "y": 0, "width": 900, "height": 500],
  ]
  let sample: Packet = [
    "op": "sample",
    "text":
      "Click Open for the earliest unpaid invoice, then read its reference code on the detail screen. Return only the reference code.",
    "target": target, "model": model.rawValue,
  ]
  let start = ProcessInfo.processInfo.systemUptime
  var revealed = false
  var requests = 0
  let answer = try await engine.request(sample) { packet in
    try Task.checkCancellation()
    switch packet["op"] as? String {
    case "frame":
      revealed = packet["clicked"] as? Bool == true
      if revealed { progress("Correct simulated click · checking updated image") }
      return "data:image/jpeg;base64,"
        + (try invoiceWindow(code: revealed ? code : nil)).base64EncodedString()
    case "inference":
      requests += 1
      guard requests <= 4, let body = packet["body"] as? Packet else { throw Problem.badTest }
      let then = ProcessInfo.processInfo.systemUptime
      let result = try await Provider.desktop(body, key: secret, model: model, session: session)
      let elapsed = Int((ProcessInfo.processInfo.systemUptime - then) * 1000)
      progress("Fireworks tool turn " + String(requests) + " · " + String(elapsed) + " ms")
      return result
    case "activate", "guard": return true
    case "patch": return "fictional"
    case "review":
      guard let step = packet["step"] as? Packet, step["action"] as? String == "click", !revealed
      else { throw Problem.badTest }
      return true
    default: throw Problem.badTest
    }
  }
  guard revealed, requests >= 2, answer["applied"] as? Int == 1,
    (answer["text"] as? String)?.contains(code) == true
  else { throw Problem.badTest }
  return Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
}
