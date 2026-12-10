//
//  ScreenAnnotations.swift
//  leanring-buddy
//
//  On-screen drawing: circles, highlight boxes and arrows that the AI can
//  draw over the user's screen while it talks. The AI embeds tags like
//  [CIRCLE:x,y,radius] in its reply; this file parses those tags, and draws
//  the resulting shapes inside the full-screen cursor overlay.
//

import SwiftUI

/// One shape drawn over the user's screen, already converted to AppKit
/// global screen coordinates (bottom-left origin) so every overlay window
/// can decide whether the shape falls on its own screen.
struct ScreenAnnotation: Identifiable, Equatable {
    enum Shape: Equatable {
        /// A ring around a point. `radiusInPoints` is in display points.
        case circle(centerInGlobalCoordinates: CGPoint, radiusInPoints: CGFloat)
        /// A translucent box over a rectangular area.
        case highlight(rectInGlobalCoordinates: CGRect)
        /// An arrow from one point to another.
        case arrow(startInGlobalCoordinates: CGPoint, endInGlobalCoordinates: CGPoint)
        /// A plain line, for underlining text or connecting two things.
        case line(startInGlobalCoordinates: CGPoint, endInGlobalCoordinates: CGPoint)
    }

    let id = UUID()
    let shape: Shape
}

/// A drawing tag as the AI wrote it: still in screenshot pixel coordinates,
/// before mapping to a display. Mapping needs the screen captures, which
/// CompanionManager owns.
struct ParsedScreenAnnotationTag {
    enum Kind {
        case circle
        case highlight
        case arrow
        case line
    }

    let kind: Kind
    /// The tag's numbers in screenshot pixel space:
    /// circle → [centerX, centerY, radius], highlight → [x, y, width, height],
    /// arrow → [fromX, fromY, toX, toY].
    let numbersInScreenshotPixels: [CGFloat]
    /// 1-based screen number from a trailing `:screenN`, or nil for the cursor's screen.
    let screenNumber: Int?
}

enum ScreenAnnotationTagParser {
    /// Matches [CIRCLE:x,y,r], [HIGHLIGHT:x,y,w,h], [ARROW:x1,y1,x2,y2] and [LINE:x1,y1,x2,y2],
    /// each with an optional :screenN suffix. Case-insensitive.
    private static let drawingTagPattern =
        #"\[(CIRCLE|HIGHLIGHT|ARROW|LINE):\s*(-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)*)\s*(?::\s*screen(\d+))?\s*\]"#

    /// Removes every drawing tag from `responseText` and returns the text
    /// without them (so text-to-speech never reads coordinates aloud) plus
    /// the parsed tags. Tags with the wrong number of values are dropped.
    static func extractDrawingTags(from responseText: String) -> (textWithoutDrawingTags: String, drawingTags: [ParsedScreenAnnotationTag]) {
        guard let drawingTagRegex = try? NSRegularExpression(pattern: drawingTagPattern, options: [.caseInsensitive]) else {
            return (responseText, [])
        }

        let fullRange = NSRange(responseText.startIndex..., in: responseText)
        var drawingTags: [ParsedScreenAnnotationTag] = []

        for match in drawingTagRegex.matches(in: responseText, range: fullRange) {
            guard let kindRange = Range(match.range(at: 1), in: responseText),
                  let numbersRange = Range(match.range(at: 2), in: responseText) else { continue }

            let kindName = responseText[kindRange].uppercased()
            let numbers = responseText[numbersRange]
                .split(separator: ",")
                .compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
                .map { CGFloat($0) }

            var screenNumber: Int?
            if let screenNumberRange = Range(match.range(at: 3), in: responseText) {
                screenNumber = Int(responseText[screenNumberRange])
            }

            let kind: ParsedScreenAnnotationTag.Kind
            let expectedNumberCount: Int
            switch kindName {
            case "CIRCLE":
                kind = .circle
                expectedNumberCount = 3
            case "HIGHLIGHT":
                kind = .highlight
                expectedNumberCount = 4
            case "LINE":
                kind = .line
                expectedNumberCount = 4
            default:
                kind = .arrow
                expectedNumberCount = 4
            }

            guard numbers.count == expectedNumberCount else { continue }
            drawingTags.append(ParsedScreenAnnotationTag(kind: kind, numbersInScreenshotPixels: numbers, screenNumber: screenNumber))
        }

        let textWithoutDrawingTags = drawingTagRegex
            .stringByReplacingMatches(in: responseText, range: fullRange, withTemplate: "")
            .replacingOccurrences(of: "  ", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return (textWithoutDrawingTags, drawingTags)
    }
}

/// Draws the active annotations that fall on one screen. Lives inside each
/// screen's overlay window, on top of everything else but below the buddy.
struct ScreenAnnotationLayerView: View {
    let annotations: [ScreenAnnotation]
    /// This overlay window's screen frame in AppKit global coordinates.
    let screenFrame: CGRect

    private let annotationColor = Color(red: 1.0, green: 0.27, blue: 0.35)

    var body: some View {
        ZStack {
            ForEach(annotations) { annotation in
                annotationShapeView(for: annotation)
            }
        }
        // Fill the overlay window so .position() and the arrow path use the
        // window's full coordinate space.
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .allowsHitTesting(false)
    }

    @ViewBuilder
    private func annotationShapeView(for annotation: ScreenAnnotation) -> some View {
        switch annotation.shape {
        case .circle(let centerInGlobalCoordinates, let radiusInPoints):
            if screenFrame.contains(centerInGlobalCoordinates) {
                let localCenter = convertGlobalPointToLocalSwiftUIPoint(centerInGlobalCoordinates)
                DrawingAnimatedStroke {
                    Circle()
                        .trim(from: 0, to: $0)
                        .stroke(annotationColor, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
                .frame(width: radiusInPoints * 2, height: radiusInPoints * 2)
                .shadow(color: annotationColor.opacity(0.6), radius: 6)
                .position(localCenter)
            }

        case .highlight(let rectInGlobalCoordinates):
            if screenFrame.intersects(rectInGlobalCoordinates) {
                let localTopLeft = convertGlobalPointToLocalSwiftUIPoint(
                    CGPoint(x: rectInGlobalCoordinates.minX, y: rectInGlobalCoordinates.maxY)
                )
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.yellow.opacity(0.22))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(Color.yellow.opacity(0.9), lineWidth: 2.5)
                    )
                    .frame(width: rectInGlobalCoordinates.width, height: rectInGlobalCoordinates.height)
                    .position(
                        x: localTopLeft.x + rectInGlobalCoordinates.width / 2,
                        y: localTopLeft.y + rectInGlobalCoordinates.height / 2
                    )
                    .transition(.opacity)
            }

        case .arrow(let startInGlobalCoordinates, let endInGlobalCoordinates):
            if screenFrame.contains(endInGlobalCoordinates) || screenFrame.contains(startInGlobalCoordinates) {
                let localStart = convertGlobalPointToLocalSwiftUIPoint(startInGlobalCoordinates)
                let localEnd = convertGlobalPointToLocalSwiftUIPoint(endInGlobalCoordinates)
                DrawingAnimatedStroke {
                    ArrowShape(startPoint: localStart, endPoint: localEnd)
                        .trim(from: 0, to: $0)
                        .stroke(annotationColor, style: StrokeStyle(lineWidth: 4, lineCap: .round, lineJoin: .round))
                }
                .shadow(color: annotationColor.opacity(0.6), radius: 6)
            }

        case .line(let startInGlobalCoordinates, let endInGlobalCoordinates):
            if screenFrame.contains(endInGlobalCoordinates) || screenFrame.contains(startInGlobalCoordinates) {
                let localStart = convertGlobalPointToLocalSwiftUIPoint(startInGlobalCoordinates)
                let localEnd = convertGlobalPointToLocalSwiftUIPoint(endInGlobalCoordinates)
                DrawingAnimatedStroke {
                    StraightLineShape(startPoint: localStart, endPoint: localEnd)
                        .trim(from: 0, to: $0)
                        .stroke(annotationColor, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                }
                .shadow(color: annotationColor.opacity(0.6), radius: 6)
            }
        }
    }

    /// AppKit global (bottom-left origin) → this window's SwiftUI space (top-left origin).
    private func convertGlobalPointToLocalSwiftUIPoint(_ globalPoint: CGPoint) -> CGPoint {
        CGPoint(
            x: globalPoint.x - screenFrame.origin.x,
            y: (screenFrame.origin.y + screenFrame.height) - globalPoint.y
        )
    }
}

/// Animates a stroke from 0 to 1 when it first appears, so shapes look
/// hand-drawn instead of popping in.
private struct DrawingAnimatedStroke<StrokedContent: View>: View {
    let strokedContent: (CGFloat) -> StrokedContent
    @State private var drawnFraction: CGFloat = 0

    init(@ViewBuilder strokedContent: @escaping (CGFloat) -> StrokedContent) {
        self.strokedContent = strokedContent
    }

    var body: some View {
        strokedContent(drawnFraction)
            .onAppear {
                withAnimation(.easeOut(duration: 0.6)) {
                    drawnFraction = 1
                }
            }
    }
}

/// A straight line with a two-stroke arrowhead at `endPoint`.
private struct ArrowShape: SwiftUI.Shape {
    let startPoint: CGPoint
    let endPoint: CGPoint

    func path(in rect: CGRect) -> Path {
        var arrowPath = Path()
        arrowPath.move(to: startPoint)
        arrowPath.addLine(to: endPoint)

        let arrowheadLength: CGFloat = 16
        let arrowheadSpreadRadians: CGFloat = .pi / 7
        let lineAngle = atan2(endPoint.y - startPoint.y, endPoint.x - startPoint.x)

        for arrowheadSide in [-1.0, 1.0] {
            let arrowheadAngle = lineAngle + .pi + CGFloat(arrowheadSide) * arrowheadSpreadRadians
            arrowPath.move(to: endPoint)
            arrowPath.addLine(to: CGPoint(
                x: endPoint.x + arrowheadLength * cos(arrowheadAngle),
                y: endPoint.y + arrowheadLength * sin(arrowheadAngle)
            ))
        }
        return arrowPath
    }
}

/// A straight line from `startPoint` to `endPoint`, for [LINE:...] underlines.
private struct StraightLineShape: SwiftUI.Shape {
    let startPoint: CGPoint
    let endPoint: CGPoint

    func path(in rect: CGRect) -> Path {
        var linePath = Path()
        linePath.move(to: startPoint)
        linePath.addLine(to: endPoint)
        return linePath
    }
}
