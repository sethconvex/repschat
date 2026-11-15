import ImageIO
import SwiftUI
import UIKit

// The routine as it runs (convex/routineRun.ts), and pictures of exercises (convex/images.ts).

struct RunItem: Decodable, Hashable {
  let exercise: String
  let sets: Double?
  /// "Threaded needle, ten seconds a side, three sets"
  let label: String
}

struct RoutineRun: Decodable, Hashable {
  let _id: String
  let name: String
  let status: String
  let item: Double
  let set: Double
  let items: [RunItem]
}

/// The running routine, in one compact card: the step on now (picture, name, where it is in
/// the routine, its clock), the buttons to steer it, and the whole list folded away.
struct RoutinePanel: View {
  let run: RoutineRun
  /// The countdown timing this step, as the strip shows it: (title, clock, progress).
  var clock: (String, String, Double)?
  @State private var showSteps = false

  var body: some View {
    let now = Int(run.item)
    let item = now < run.items.count ? run.items[now] : nil
    VStack(alignment: .leading, spacing: 10) {
      NowRow(
        picture: item?.exercise, title: item?.label ?? run.name, subtitle: subtitle,
        clock: clock?.1, progress: clock?.2, color: .accent)
      HStack(spacing: 8) {
        if run.status == "waiting" { button("Done", "next", prominent: true) }
        if run.status == "running" { button("Pause", "pause") }
        if run.status == "paused" { button("Resume", "resume", prominent: true) }
        if run.status != "preparing" { button("Skip", "skip") }
        button("Stop", "stop")
        Spacer()
        Button { withAnimation(.snappy) { showSteps.toggle() } } label: {
          Label("\(run.items.count) steps", systemImage: showSteps ? "chevron.up" : "chevron.down")
            .font(.caption.bold()).foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
      }
      if showSteps { steps(now) }
    }
    .padding(10)
    .background(Color.card, in: RoundedRectangle(cornerRadius: 16))
  }

  /// "Step 3 of 6 · set 1 of 3 · Next: Cat-cow", or what it's waiting for.
  private var subtitle: String {
    let now = Int(run.item)
    switch run.status {
    case "preparing": return "\(run.name) · starting…"
    case "paused": return "\(run.name) · paused"
    case "waiting": return "Say “done” when you finish"
    default:
      var parts = ["Step \(min(now + 1, run.items.count)) of \(run.items.count)"]
      if now < run.items.count, let sets = run.items[now].sets, sets > 1 { parts.append("set \(Int(run.set) + 1) of \(Int(sets))") }
      if now + 1 < run.items.count { parts.append("Next: \(run.items[now + 1].exercise)") }
      return parts.joined(separator: " · ")
    }
  }

  private func steps(_ now: Int) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(Array(run.items.enumerated()), id: \.offset) { i, it in
        HStack(spacing: 10) {
          ZStack {
            Circle().fill(i < now ? Color.green : i == now ? Color.accent : Color.clear)
            Circle().stroke(Color.white.opacity(i <= now ? 0 : 0.3))
            Text(i < now ? "✓" : "\(i + 1)").font(.caption2.bold())
          }
          .frame(width: 20, height: 20)
          Text(it.label)
            .strikethrough(i < now)
            .fontWeight(i == now ? .semibold : .regular)
            .foregroundStyle(i == now ? .primary : .secondary)
            .lineLimit(1)
        }
        .font(.footnote)
      }
    }
  }

  @ViewBuilder private func button(_ title: String, _ action: String, prominent: Bool = false) -> some View {
    let b = Button(title) {
      Task {
        try? await Backend.client.run(
          "routineRun:press", with: ["action": action, "item": run.item + 1])
      }
    }
    .font(.footnote.bold())
    .controlSize(.small)
    if prominent { b.buttonStyle(.borderedProminent) } else { b.buttonStyle(.bordered) }
  }
}

/// One line of what's happening now: a picture of the exercise, what it is, and its clock.
struct NowRow: View {
  let picture: String?
  let title: String
  var subtitle: String? = nil
  var clock: String? = nil
  var progress: Double? = nil
  var color: Color = .accent

  var body: some View {
    HStack(spacing: 12) {
      if let picture {
        ExercisePicture(name: picture, size: 52, thumbnail: true)
      } else {
        Image(systemName: "timer").font(.title3).foregroundStyle(color)
          .frame(width: 52, height: 52)
          .background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 12))
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.subheadline.weight(.semibold)).lineLimit(2)
        if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
      }
      Spacer(minLength: 6)
      if let clock {
        VStack(alignment: .trailing, spacing: 4) {
          Text(clock).font(.title2.monospacedDigit().bold()).foregroundStyle(color)
          if let progress {
            Capsule().fill(color.opacity(0.2)).frame(width: 56, height: 4)
              .overlay(alignment: .leading) { Capsule().fill(color).frame(width: 56 * max(0, min(1, progress)), height: 4) }
          }
        }
      }
    }
  }
}

/// Live routine run for the signed-in user, or nil.
@MainActor
final class RoutineRunStore: ObservableObject {
  @Published var run: RoutineRun?
  private var task: Task<Void, Never>?

  func start() {
    task?.cancel()
    task = Task { [weak self] in
      for await value in Backend.client.live("routineRun:current", as: RoutineRun?.self) {
        guard let self, let value else { continue }
        self.run = value
      }
    }
  }
}

// MARK: - Pictures

struct Picture: Decodable {
  let urls: [String]
  let credit: String?
}

/// One request per exercise for the app's lifetime, like the web app.
@MainActor
enum PictureCache {
  private static var tasks: [String: Task<UIImage?, Never>] = [:]
  private static var credits: [String: String] = [:]

  static func image(for name: String) async -> (UIImage, String?)? {
    let key = name.trimmed.lowercased()
    let task =
      tasks[key]
      ?? Task {
        let pic: Picture?
        do {
          pic = try await Backend.client.action("images:forExercise", with: ["name": name])
        } catch {
          print("Picture for \(name) failed: \(error)")
          return nil
        }
        guard let pic else { return nil }
        if let c = pic.credit { credits[key] = c }
        return await load(pic.urls)
      }
    tasks[key] = task
    guard let img = await task.value else { return nil }
    return (img, credits[key])
  }

  /// A GIF plays its own frames; several stills (start and end positions) alternate every second.
  private static func load(_ urls: [String]) async -> UIImage? {
    var frames: [UIImage] = []
    for s in urls {
      guard let url = URL(string: s), let (data, _) = try? await URLSession.shared.data(from: url) else { continue }
      if let gif = animated(data) {
        if urls.count == 1 { return gif }
        frames.append(gif.images?.first ?? gif)
      } else if let img = UIImage(data: data) {
        frames.append(img)
      }
    }
    if frames.count > 1 { return UIImage.animatedImage(with: frames, duration: Double(frames.count)) }
    return frames.first
  }

  private static func animated(_ data: Data) -> UIImage? {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let n = CGImageSourceGetCount(src)
    guard n > 1 else { return nil }
    var frames: [UIImage] = []
    var total = 0.0
    for i in 0..<n {
      guard let cg = CGImageSourceCreateImageAtIndex(src, i, nil) else { continue }
      frames.append(UIImage(cgImage: cg))
      let props = CGImageSourceCopyPropertiesAtIndex(src, i, nil) as? [CFString: Any]
      let gif = props?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
      let d =
        (gif?[kCGImagePropertyGIFUnclampedDelayTime] as? Double)
        ?? (gif?[kCGImagePropertyGIFDelayTime] as? Double) ?? 0.1
      total += d > 0.01 ? d : 0.1
    }
    return UIImage.animatedImage(with: frames, duration: total)
  }
}

/// What the exercise looks like, with its credit. In the chat a picture keeps its own shape,
/// `size` wide. A thumbnail is a `size` square, cropped to fill it.
struct ExercisePicture: View {
  let name: String
  var size: CGFloat = 160
  var thumbnail = false
  @State private var loaded: (UIImage, String?)?
  /// Looked, and there's no picture: a thumbnail shows the exercise icon, not an empty square.
  @State private var none = false

  var body: some View {
    Group {
      if let (img, credit) = loaded {
        if thumbnail {
          AnimatedImage(image: img, fill: true)
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: 12))
        } else {
          VStack(alignment: .leading, spacing: 4) {
            AnimatedImage(image: img, fill: false)
              .frame(width: size, height: size * img.size.height / max(img.size.width, 1))
              .clipShape(RoundedRectangle(cornerRadius: 14))
            if let credit {
              let parts = credit.components(separatedBy: " — ")
              if parts.count == 2, let url = URL(string: parts[1]) {
                Link(parts[0], destination: url).font(.caption2).foregroundStyle(.secondary)
              } else {
                Text(credit).font(.caption2).foregroundStyle(.secondary)
              }
            }
          }
        }
      } else if thumbnail {
        RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(0.08)).frame(width: size, height: size)
          .overlay {
            if none { Image(systemName: "figure.flexibility").font(.title2).foregroundStyle(Color.accent) }
          }
      } else {
        // Something has to be on screen: SwiftUI never runs `.task` on an empty view.
        Color.clear.frame(width: 1, height: 1)
      }
    }
    .task(id: name) {
      none = false
      loaded = await PictureCache.image(for: name)
      none = loaded == nil
    }
  }
}

/// UIImageView plays animated UIImages; SwiftUI's Image shows only the first frame.
private struct AnimatedImage: UIViewRepresentable {
  let image: UIImage
  var fill = false
  func makeUIView(context: Context) -> UIImageView {
    let v = UIImageView()
    v.contentMode = fill ? .scaleAspectFill : .scaleAspectFit
    v.clipsToBounds = true
    v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    v.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    return v
  }
  func updateUIView(_ v: UIImageView, context: Context) {
    if v.image !== image {
      v.image = image
      v.startAnimating()
    }
  }
}
