import AppKit

let out = URL(fileURLWithPath: "Zip.iconset")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
let wing = NSImage(contentsOfFile: "Resources/Wing.svg")!
for n in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let k = CGFloat(n * scale)
    let bmp = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int(k), pixelsHigh: Int(k), bitsPerSample: 8,
      samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    let ctx = NSGraphicsContext(bitmapImageRep: bmp)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = ctx
    let square = NSRect(x: k * 0.081, y: k * 0.081, width: k * 0.838, height: k * 0.838)
    let tile = NSBezierPath(roundedRect: square, xRadius: k * 0.194, yRadius: k * 0.194)
    NSGradient(colors: [
      NSColor(calibratedRed: 0.065, green: 0.13, blue: 0.72, alpha: 1),
      NSColor(calibratedRed: 0.09, green: 0.36, blue: 1, alpha: 1),
      NSColor(calibratedRed: 0.32, green: 0.78, blue: 1, alpha: 1),
    ])!.draw(in: tile, angle: 73)
    NSColor.white.withAlphaComponent(0.62).setStroke()
    tile.lineWidth = k * 0.008
    tile.stroke()
    let box = NSRect(x: k * 0.165, y: k * 0.185, width: k * 0.69, height: k * 0.69)
    NSGraphicsContext.saveGraphicsState()
    let tinted = NSImage(size: box.size)
    tinted.lockFocus()
    let r = NSRect(origin: .zero, size: box.size)
    wing.draw(in: r)
    NSColor.white.setFill()
    r.fill(using: .sourceAtop)
    tinted.unlockFocus()
    tinted.draw(in: box)
    NSGraphicsContext.restoreGraphicsState()
    NSGraphicsContext.restoreGraphicsState()
    let name = "icon_\(n)x\(n)" + (scale == 2 ? "@2x" : "") + ".png"
    try bmp.representation(using: .png, properties: [:])!.write(
      to: out.appendingPathComponent(name))
  }
}
