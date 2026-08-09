// Generates the iconset. A card on paper: the whole app in one mark.
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.iconset"
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

func draw(_ size: Int) -> Data? {
    let s = CGFloat(size)
    guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    let inset = s * 0.055
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)

    // warm paper ground
    ctx.addPath(CGPath(roundedRect: rect, cornerWidth: s * 0.22, cornerHeight: s * 0.22, transform: nil))
    ctx.clip()
    ctx.setFillColor(red: 0.969, green: 0.965, blue: 0.953, alpha: 1)
    ctx.fill(rect)

    // dot grid
    ctx.setFillColor(red: 0.82, green: 0.81, blue: 0.78, alpha: 1)
    let step = s * 0.085, r = s * 0.0075
    var y = rect.minY + step / 2
    while y < rect.maxY { var x = rect.minX + step / 2
        while x < rect.maxX { ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)); x += step }
        y += step }

    // one card, lifted
    let card = CGRect(x: s * 0.20, y: s * 0.30, width: s * 0.46, height: s * 0.34)
    ctx.setShadow(offset: CGSize(width: 0, height: -s * 0.012), blur: s * 0.05,
                  color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.18))
    ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.addPath(CGPath(roundedRect: card, cornerWidth: s * 0.045, cornerHeight: s * 0.045, transform: nil))
    ctx.fillPath()
    ctx.setShadow(offset: .zero, blur: 0, color: nil)

    // its components, as bars
    ctx.setFillColor(red: 0.11, green: 0.10, blue: 0.10, alpha: 1)
    ctx.fill(CGRect(x: card.minX + s * 0.05, y: card.maxY - s * 0.10, width: card.width * 0.52, height: s * 0.035))
    ctx.setFillColor(red: 0.84, green: 0.83, blue: 0.80, alpha: 1)
    for i in 0..<2 {
        ctx.fill(CGRect(x: card.minX + s * 0.05, y: card.maxY - s * 0.165 - CGFloat(i) * s * 0.055,
                        width: card.width * (i == 1 ? 0.55 : 0.78), height: s * 0.022))
    }

    // the camera's next stop, and the arrow to it
    ctx.setStrokeColor(red: 0.231, green: 0.357, blue: 0.859, alpha: 1)
    ctx.setLineWidth(s * 0.022)
    ctx.setLineCap(.round)
    ctx.move(to: CGPoint(x: card.maxX + s * 0.03, y: card.midY))
    ctx.addLine(to: CGPoint(x: s * 0.76, y: card.midY))
    ctx.strokePath()
    ctx.setFillColor(red: 0.231, green: 0.357, blue: 0.859, alpha: 1)
    ctx.fillEllipse(in: CGRect(x: s * 0.74, y: card.midY - s * 0.055, width: s * 0.11, height: s * 0.11))

    guard let img = ctx.makeImage() else { return nil }
    return NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])
}

for (size, name) in [(16,"16x16"),(32,"16x16@2x"),(32,"32x32"),(64,"32x32@2x"),
                     (128,"128x128"),(256,"128x128@2x"),(256,"256x256"),(512,"256x256@2x"),
                     (512,"512x512"),(1024,"512x512@2x")] {
    if let d = draw(size) { try? d.write(to: URL(fileURLWithPath: "\(out)/icon_\(name).png")) }
}
print("iconset written to \(out)")
