import SwiftUI

/// Draws the server's screen nodes (convex/uiNodes.ts) that fit a watch: stacks, text, clocks,
/// buttons and the watch's own slots. Anything else is skipped, or its `fallback` drawn.
struct WNode: View {
  let node: WJSON
  @EnvironmentObject var link: PhoneLink

  var body: some View {
    if visible { content } else { EmptyView() }
  }

  private var visible: Bool {
    let now = link.serverNowMs
    if let f = node["showFrom"]?.double, now < f { return false }
    if let u = node["showUntil"]?.double, now > u { return false }
    return true
  }

  @ViewBuilder private var content: some View {
    switch node["t"]?.string ?? "" {
    case "stack":
      let kids = Array((node["children"]?.array ?? []).enumerated())
      let gap = CGFloat(node["gap"]?.double ?? 6)
      if node["dir"]?.string == "h" {
        HStack(spacing: gap) { ForEach(kids, id: \.offset) { WNode(node: $1) } }
      } else {
        VStack(alignment: .leading, spacing: gap) { ForEach(kids, id: \.offset) { WNode(node: $1) } }
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    case "spacer": Spacer(minLength: 0)
    case "text":
      Text(node["text"]?.string ?? "")
        .font(wFont(node["style"]?.string))
        .fontWeight(node["bold"]?.bool == true ? .bold : nil)
        .italic(node["italic"]?.bool == true)
        .foregroundStyle(color(node["tone"]?.string, default: .primary))
        .lineLimit(node["lines"]?.double.map { Int($0) })
        .minimumScaleFactor(0.7)
    case "timer": WTimer(node: node)
    case "stopwatch": WStopwatch(node: node)
    case "button":
      Button {
        link.run(node["action"])
      } label: {
        Text(node["label"]?.string ?? "").font(.footnote.bold()).lineLimit(1).minimumScaleFactor(0.7)
      }
      .tint(node["style"]?.string == "primary" ? .orange : .gray)
    case "slot": WSlot(name: node["name"]?.string ?? "")
    case "picture":
      // Only a saved picture has an address; the phone asks for one when it shows the same screen.
      if let s = node["url"]?.string, let url = URL(string: s) {
        let size = CGFloat(node["size"]?.double ?? 64)
        AsyncImage(url: url) { $0.resizable().scaledToFit() } placeholder: { Color.clear }
          .frame(width: size, height: size)
          .clipShape(RoundedRectangle(cornerRadius: 8))
      }
    default:
      if let f = node["fallback"] { WNode(node: f) } else { EmptyView() }
    }
  }
}

/// The watch's own pieces: live heart rate, and dictation to the coach.
struct WSlot: View {
  let name: String
  @EnvironmentObject var heart: HeartRate
  @EnvironmentObject var link: PhoneLink
  @EnvironmentObject var talk: Talk

  var body: some View {
    switch name {
    case "heartRate":
      Button {
        heart.running ? heart.stop() : heart.start()
      } label: {
        Label(heart.bpm.map { "\(Int($0))" } ?? "--", systemImage: "heart.fill")
          .font(.footnote.monospacedDigit())
          .foregroundStyle(heart.running ? .red : .secondary)
      }
      .buttonStyle(.plain)
    case "talk":
      Button {
        talk.toggle()
      } label: {
        Image(systemName: talk.phase == .recording ? "waveform" : talk.phase == .sending ? "arrow.up.circle" : "mic.fill")
          .font(.title3)
          .symbolEffect(.variableColor, isActive: talk.phase == .recording)
          .frame(width: 44, height: 44)
          .background(Circle().fill(talk.phase == .recording ? Color.red : Color.orange))
      }
      .buttonStyle(.plain)
    default: EmptyView()
    }
  }
}

struct WTimer: View {
  let node: WJSON
  @EnvironmentObject var link: PhoneLink

  var body: some View {
    TimelineView(.periodic(from: .now, by: 0.5)) { _ in
      let now = link.serverNowMs
      let starts = node["startsAt"]?.double ?? now
      let ends = node["endsAt"]?.double ?? now
      let resting = now < starts
      let left = max(0, ((resting ? starts : ends) - now) / 1000)
      VStack(spacing: 0) {
        Text(resting ? "Get ready" : (node["label"]?.string ?? "")).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        Text(clock(left))
          .font(.system(size: 54, weight: .bold, design: .rounded).monospacedDigit())
          .foregroundStyle(resting ? .yellow : .orange)
          .minimumScaleFactor(0.5)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity)
    }
  }
}

struct WStopwatch: View {
  let node: WJSON
  @EnvironmentObject var link: PhoneLink

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { _ in
      let elapsed = max(0, (link.serverNowMs - (node["startedAt"]?.double ?? 0)) / 1000)
      Text(clock(elapsed))
        .font(.system(size: 54, weight: .bold, design: .rounded).monospacedDigit())
        .foregroundStyle(.blue)
        .minimumScaleFactor(0.5)
        .lineLimit(1)
        .frame(maxWidth: .infinity)
    }
  }
}

func clock(_ s: Double) -> String {
  let t = Int(s.rounded(.up))
  return String(format: "%d:%02d", t / 60, t % 60)
}

private func wFont(_ style: String?) -> Font {
  switch style {
  case "giant", "largeTitle", "title": return .title2
  case "title2", "headline": return .headline
  case "subheadline", "callout", "body": return .body
  case "footnote": return .footnote
  case "caption", "caption2": return .caption2
  default: return .body
  }
}

private func color(_ tone: String?, default d: Color) -> Color {
  switch tone {
  case "accent": return .orange
  case "green": return .green
  case "yellow": return .yellow
  case "red": return .red
  case "pink": return .pink
  case "blue": return .blue
  case "gray", "secondary": return .secondary
  default: return d
  }
}
