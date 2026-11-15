import Foundation
import UIKit

/// Exercise pictures the app saves for the Live Activity, which can't download anything itself.
/// They live in the app group's container, shared by the app and the widget extension.
enum SharedPictures {
  static let group = "group.com.magicseth.repschat"

  private static var folder: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?
      .appendingPathComponent("pictures", isDirectory: true)
  }

  static func fileName(for exercise: String) -> String {
    exercise.lowercased().filter { $0.isLetter || $0.isNumber } + ".png"
  }

  static func url(_ file: String) -> URL? { folder?.appendingPathComponent(file) }

  static func has(_ exercise: String) -> Bool {
    url(fileName(for: exercise)).map { FileManager.default.fileExists(atPath: $0.path) } ?? false
  }

  /// A small still (the first frame of an animation), sized for the lock screen.
  static func save(_ image: UIImage, for exercise: String) {
    guard let folder, let dest = url(fileName(for: exercise)) else { return }
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let still = image.images?.first ?? image
    let side: CGFloat = 160
    let format = UIGraphicsImageRendererFormat()
    format.scale = 2
    let small = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { _ in
      UIColor.white.setFill()
      UIRectFill(CGRect(x: 0, y: 0, width: side, height: side))
      let s = still.size, k = min(side / max(s.width, 1), side / max(s.height, 1))
      let w = s.width * k, h = s.height * k
      still.draw(in: CGRect(x: (side - w) / 2, y: (side - h) / 2, width: w, height: h))
    }
    try? small.pngData()?.write(to: dest, options: .atomic)
  }

  static func image(_ file: String) -> UIImage? {
    url(file).flatMap { UIImage(contentsOfFile: $0.path) }
  }
}
