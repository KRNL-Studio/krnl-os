// Generates the iconset: two cards and the arrow between them.
//
// Drawn in the Brutalist palette because that is the default theme and the only
// one that survives being 32 points wide in a Dock. The earlier version was a
// white card on pale paper, which at icon size was a white square with nothing
// in it. Everything here is heavy black on butter for that reason: the mark has
// to read as a silhouette before it reads as a picture.
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.iconset"
try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)

let ink    = CGColor(red: 0.078, green: 0.075, blue: 0.059, alpha: 1)   // #14130F
let butter = CGColor(red: 1.000, green: 0.894, blue: 0.361, alpha: 1)   // #FFE45C
let paper  = CGColor(red: 1.000, green: 1.000, blue: 1.000, alpha: 1)
let accent = CGColor(red: 0.122, green: 0.169, blue: 1.000, alpha: 1)   // #1F2BFF

func draw(_ size: Int) -> Data? {
    let s = CGFloat(size)
    guard let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }

    // macOS leaves a margin around the squircle; without it the icon looks
    // oversized next to every other app in the Dock.
    let inset = s * 0.085
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = rect.width * 0.235

    ctx.saveGState()
    ctx.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
    ctx.clip()
    ctx.setFillColor(butter)
    ctx.fill(rect)

    // Stroke weights are a fraction of the icon, so the mark keeps its
    // proportions from 16px to 1024px instead of turning into hairlines.
    let w = rect.width
    let stroke = max(s * 0.028, 1.25)

    // The big card, top left: black rule, white fill, three bars of content.
    let big = CGRect(x: rect.minX + w * 0.13, y: rect.minY + w * 0.44,
                     width: w * 0.50, height: w * 0.34)
    ctx.setFillColor(paper); ctx.fill(big)
    ctx.setStrokeColor(ink); ctx.setLineWidth(stroke)
    ctx.stroke(big.insetBy(dx: stroke / 2, dy: stroke / 2))

    ctx.setFillColor(ink)
    let barH = big.height * 0.115
    ctx.fill(CGRect(x: big.minX + w * 0.055, y: big.maxY - big.height * 0.30,
                    width: big.width * 0.56, height: barH))          // the heading
    ctx.setFillColor(CGColor(red: 0.078, green: 0.075, blue: 0.059, alpha: 0.30))
    ctx.fill(CGRect(x: big.minX + w * 0.055, y: big.maxY - big.height * 0.52,
                    width: big.width * 0.74, height: barH * 0.8))
    ctx.fill(CGRect(x: big.minX + w * 0.055, y: big.maxY - big.height * 0.71,
                    width: big.width * 0.44, height: barH * 0.8))

    // The second card, bottom right: solid, because a filled block holds up at
    // 16px where a second outline would just be noise.
    let small = CGRect(x: rect.minX + w * 0.52, y: rect.minY + w * 0.15,
                       width: w * 0.34, height: w * 0.21)
    ctx.setFillColor(ink); ctx.fill(small)

    // The arrow: down out of the first card, across, into the second. An elbow
    // rather than a straight line, because routing round corners is what the
    // arrows in the app actually do.
    let sx = big.minX + big.width * 0.34
    let ey = small.midY
    ctx.setStrokeColor(accent)
    ctx.setLineWidth(stroke * 1.15)
    ctx.setLineCap(.square)
    ctx.setLineJoin(.miter)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: sx, y: big.minY))
    ctx.addLine(to: CGPoint(x: sx, y: ey))
    ctx.addLine(to: CGPoint(x: small.minX - stroke * 0.5, y: ey))
    ctx.strokePath()

    // Arrowhead, sized off the stroke so it never detaches from the line.
    let head = stroke * 2.1
    ctx.setFillColor(accent)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: small.minX + stroke * 0.4, y: ey))
    ctx.addLine(to: CGPoint(x: small.minX - head, y: ey + head * 0.62))
    ctx.addLine(to: CGPoint(x: small.minX - head, y: ey - head * 0.62))
    ctx.closePath()
    ctx.fillPath()

    ctx.restoreGState()

    // A hairline round the squircle so the butter does not bleed into a light
    // Dock background.
    ctx.setStrokeColor(CGColor(red: 0.078, green: 0.075, blue: 0.059, alpha: 0.22))
    ctx.setLineWidth(max(s * 0.006, 0.75))
    ctx.addPath(CGPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5),
                       cornerWidth: radius, cornerHeight: radius, transform: nil))
    ctx.strokePath()

    guard let img = ctx.makeImage() else { return nil }
    return NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])
}

for (size, name) in [(16,"16x16"),(32,"16x16@2x"),(32,"32x32"),(64,"32x32@2x"),
                     (128,"128x128"),(256,"128x128@2x"),(256,"256x256"),(512,"256x256@2x"),
                     (512,"512x512"),(1024,"512x512@2x")] {
    if let d = draw(size) { try? d.write(to: URL(fileURLWithPath: "\(out)/icon_\(name).png")) }
}
print("iconset written to \(out)")
