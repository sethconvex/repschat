import SwiftUI

/// The "Back curve" debug overlay (BackCurve.swift): the back's edge as dots, red where it
/// rounds up past the straight line (cat), blue where it sags below it (cow), the straight line
/// in white, and the live label. Drawn over the preview the way SkeletonOverlay draws joints.
struct BackCurveOverlay: View {
  let shown: BackCurveShown?
  let picture: CameraPicture

  var body: some View {
    ZStack(alignment: .bottom) {
      Canvas { ctx, size in
        guard let shown else { return }
        let scale = max(size.width / shown.aspect, size.height)
        let w = shown.aspect * scale, h = scale
        let ox = (size.width - w) / 2, oy = (size.height - h) / 2
        func at(_ p: CGPoint) -> CGPoint {
          CGPoint(x: ox + (shown.mirroredPreview ? 1 - p.x : p.x) * w, y: oy + (1 - p.y) * h)
        }
        var line = Path()
        line.move(to: at(shown.lineFrom))
        line.addLine(to: at(shown.lineTo))
        ctx.stroke(line, with: .color(.white.opacity(0.9)), style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
        var edge = Path()
        for (i, p) in shown.edge.enumerated() { i == 0 ? edge.move(to: at(p)) : edge.addLine(to: at(p)) }
        ctx.stroke(edge, with: .color(.white.opacity(0.5)), lineWidth: 1.5)
        for (p, o) in zip(shown.edge, shown.offsets) {
          let q = at(p), r = 4.0
          ctx.fill(Path(ellipseIn: CGRect(x: q.x - r, y: q.y - r, width: 2 * r, height: 2 * r)), with: .color(Self.color(o)))
        }
      }
      if let shown {
        Text(shown.label)
          .font(.title3.bold()).monospacedDigit()
          .padding(.horizontal, 12).padding(.vertical, 6)
          .background(Self.color(shown.shape == .cat ? 1 : shown.shape == .cow ? -1 : 0).opacity(0.85), in: Capsule())
          .foregroundStyle(.white)
          .padding(.bottom, 170)
      }
    }
    .allowsHitTesting(false)
  }

  /// Red up (cat), blue down (cow), gray near the line.
  static func color(_ offset: Double) -> Color {
    offset > BackCurveTracker.leave ? .red : offset < -BackCurveTracker.leave ? .blue : .gray
  }
}
