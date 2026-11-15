import ImageIO
import SwiftUI
import UIKit

// Pictures of exercises (convex/images.ts).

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
