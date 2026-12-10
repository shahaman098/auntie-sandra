import AppKit
import SwiftUI

struct VisualExplanation: Decodable {
    struct Step: Decodable {
        let label, detail: String
    }
    let title: String
    let layout: String?
    let steps: [Step]
    let screen, x, y, width, height: Int

    static func extract(from reply: String) -> (VisualExplanation?, String) {
        guard let range = reply.range(of: #"\[VISUAL:[^\]]*\]"#, options: .regularExpression) else {
            return (nil, reply)
        }
        let encoded = reply[range].dropFirst(8).dropLast()
        let body = Data(base64Encoded: String(encoded)).flatMap { try? JSONDecoder().decode(Self.self, from: $0) }
        return (body, reply.replacingCharacters(in: range, with: ""))
    }
}

private final class VisualExplanationWindow: NSPanel {
    override var canBecomeKey: Bool { true }
}

@MainActor
final class VisualExplanationPanel {
    private var panel: NSPanel?

    func dismiss() {
        panel?.orderOut(nil)
        panel = nil
    }

    func showMessage(_ message: String, sample: Bool = false) {
        show(Text(message).padding(.vertical, 8), heading: "Mybro", title: "Visual explanation", sample: sample)
    }

    func present(_ diagram: VisualExplanation, captures: [CompanionScreenCapture], sample: Bool) {
        let capture = diagram.screen > 0 && diagram.screen <= captures.count ? captures[diagram.screen - 1] : nil
        let content = VStack(alignment: .leading, spacing: 10) {
            if let capture, let image = NSImage(data: capture.imageData) {
                let source = CGSize(width: capture.screenshotWidthInPixels, height: capture.screenshotHeightInPixels)
                Image(nsImage: image)
                    .resizable()
                    .aspectRatio(source, contentMode: .fit)
                    .overlay {
                        GeometryReader { proxy in
                            let sx = proxy.size.width / source.width
                            let sy = proxy.size.height / source.height
                            let rect = CGRect(x: diagram.x, y: diagram.y, width: diagram.width, height: diagram.height)
                                .intersection(CGRect(origin: .zero, size: source))
                            if !rect.isNull {
                                RoundedRectangle(cornerRadius: 3)
                                    .strokeBorder(Color.orange, lineWidth: 3)
                                    .background(Color.orange.opacity(0.12))
                                    .frame(width: rect.width * sx, height: rect.height * sy)
                                    .offset(x: rect.minX * sx, y: rect.minY * sy)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: 166)
                    .accessibilityLabel(sample ? "Highlighted area of the sample CV" : "Highlighted area of your screen")
            }
            VisualStepMap(diagram: diagram)

        }
        show(content, heading: sample ? "Mybro  /  Sample CV" : "Mybro  /  Visual explanation", title: diagram.title, sample: sample)
    }

    private func show<Content: View>(_ content: Content, heading: String, title: String, sample: Bool) {
        let screen = sample ? NSScreen.screens.first
            : (NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main)
        guard let bounds = screen?.visibleFrame else { return }
        let view = VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label(heading, systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Color.mint)
                Spacer()
                Button { [weak self] in self?.dismiss() } label: {
                    Image(systemName: "xmark.circle.fill").font(.title3)
                }
                .buttonStyle(.plain).accessibilityLabel("Close explanation")
            }
            Text(title).font(.title2.bold()).fixedSize(horizontal: false, vertical: true)
            content
        }
        .padding(18)
        .frame(width: min(390, bounds.width - 24), alignment: .leading)
        .foregroundStyle(.white)
        .background(Color(red: 0.075, green: 0.11, blue: 0.13))
        .clipShape(RoundedRectangle(cornerRadius: 17))
        .environment(\.colorScheme, .dark)

        let host = NSHostingView(rootView: view)
        let window = panel ?? VisualExplanationWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                                       backing: .buffered, defer: false)
        window.title = "Mybro visual explanation"
        window.contentView = host
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.level = .floating
        window.isMovableByWindowBackground = true
        window.hidesOnDeactivate = false
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let size = host.fittingSize
        let y = sample ? bounds.maxY - size.height - 20 : bounds.minY + 20
        window.setFrame(NSRect(x: bounds.maxX - size.width - 18, y: y,
                               width: size.width, height: size.height), display: true)
        panel = window
        if sample {
            window.makeKeyAndOrderFront(nil)
        } else {
            window.orderFrontRegardless()
        }
    }
}

private struct VisualStepMap: View {
    let diagram: VisualExplanation
    @State private var selected = 0

    var body: some View {
        let steps = Array(diagram.steps.prefix(3))
        let triangular = steps.count == 3 && (diagram.layout == "cycle" || diagram.layout == "branch")
        VStack(alignment: .leading, spacing: 12) {
            GeometryReader { proxy in
                let width = proxy.size.width
                let nodeWidth = width * 0.285
                let centers = triangular
                    ? [CGPoint(x: width / 2, y: 18), CGPoint(x: width * 0.20, y: 70), CGPoint(x: width * 0.80, y: 70)]
                    : steps.indices.map { CGPoint(x: width * (CGFloat($0) + 0.5) / CGFloat(steps.count), y: 22) }
                let edges = triangular
                    ? (diagram.layout == "cycle" ? [(0,1),(1,2),(2,0)] : [(0,1),(0,2)])
                    : Array(steps.indices.dropLast()).map { ($0, $0 + 1) }
                ZStack(alignment: .topLeading) {
                    Canvas { context, _ in
                        for (from, to) in edges {
                            let a = centers[from], b = centers[to]
                            let dx = b.x - a.x, dy = b.y - a.y
                            let length = hypot(dx, dy)
                            let ux = dx / length, uy = dy / length
                            let inset = min(nodeWidth / (2 * max(0.001, abs(ux))), 17 / max(0.001, abs(uy))) + 2
                            let end = CGPoint(x: b.x - ux * inset, y: b.y - uy * inset)
                            var path = Path()
                            path.move(to: CGPoint(x: a.x + ux * inset, y: a.y + uy * inset))
                            path.addLine(to: end)
                            for side: CGFloat in [-1, 1] {
                                path.move(to: end)
                                path.addLine(to: CGPoint(x: end.x - 4 * ux + side * 3 * uy, y: end.y - 4 * uy - side * 3 * ux))
                            }
                            context.stroke(path, with: .color(.mint), lineWidth: 1.5)
                        }
                    }
                    ForEach(steps.indices, id: \.self) { i in
                        Button { selected = i } label: {
                            Text(steps[i].label).font(.system(size: 11, weight: .semibold))
                                .multilineTextAlignment(.center).lineLimit(2).minimumScaleFactor(0.8)
                                .padding(.horizontal, 3).frame(width: nodeWidth, height: 34)
                                .foregroundStyle(i == selected ? Color.black : Color.white)
                                .background(RoundedRectangle(cornerRadius: 8).fill(i == selected ? Color.mint : Color(white: 0.22)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Show this step’s explanation")
                        .position(centers[i])
                    }
                }
            }
            .frame(height: triangular ? 89 : 44)
            if steps.indices.contains(selected) {
                Text(steps[selected].detail)
                    .font(.system(size: 14)).foregroundStyle(Color.white.opacity(0.9))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, minHeight: 48, alignment: .topLeading)
            }
        }
    }
}

// A sparse pixel ruler gives the hosted vision model a coordinate reference.
// The user sees the original image with only the returned highlight.
@MainActor
func visualReferenceImage(_ capture: CompanionScreenCapture) -> Data {
    guard let image = NSImage(data: capture.imageData) else { return capture.imageData }
    let size = NSSize(width: capture.screenshotWidthInPixels, height: capture.screenshotHeightInPixels)
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width), pixelsHigh: Int(size.height),
                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                  bytesPerRow: 0, bitsPerPixel: 0)
    guard let bitmap, let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return capture.imageData }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    image.draw(in: NSRect(origin: .zero, size: size))
    let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.monospacedSystemFont(ofSize: 9, weight: .semibold),
        .foregroundColor: NSColor.cyan, .backgroundColor: NSColor.black.withAlphaComponent(0.80)]
    for x in stride(from: 100, to: Int(size.width), by: 100) {
        for y in stride(from: 100, to: Int(size.height), by: 100) {
            let location = NSPoint(x: CGFloat(x), y: size.height - CGFloat(y))
            NSColor.systemTeal.setFill()
            NSRect(x: location.x - 3, y: location.y, width: 7, height: 1).fill()
            NSRect(x: location.x, y: location.y - 3, width: 1, height: 7).fill()
            if x % 200 == 0 && y % 200 == 0 {
                ("\(x),\(y)" as NSString).draw(at: location, withAttributes: attributes)
            }
        }
    }
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.85]) ?? capture.imageData
}

struct VisualExplanationActions: View {
    @ObservedObject var companionManager: CompanionManager

    var body: some View {
        HStack {
            Button("Explain my screen") { companionManager.submitTypedQuestion("Explain my screen visually") }
            Button("Try sample CV") { companionManager.showSampleVisualExplanation() }
        }
    }
}
