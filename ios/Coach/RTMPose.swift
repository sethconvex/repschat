import CoreImage
import CoreML
import CoreVideo
import Foundation
import Vision

/// RTMPose-m (OpenMMLab mmpose, Apache-2.0), body7 weights, 256x192 input:
/// PoseModels/rtmpose-m-body7.mlpackage, converted to Core ML (fp16) from the official ONNX at
/// https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504.zip
/// (listed in https://github.com/open-mmlab/mmpose/tree/main/projects/rtmpose). The model takes
/// RGB 0...255 (the mean/std normalization is inside it) and gives SimCC logits: for each of the
/// 17 COCO keypoints, 384 bins across and 512 down (two per input pixel).
///
/// It's top-down: it needs a box around the person, and it finds a body in whatever box it's
/// given, so a wrong box gives confident-looking joints in the wrong place. The box comes from the
/// last frame's seen keypoints. RTMPose's own scores say whether that box still holds the person:
/// when they drop, and every so often anyway, other boxes are tried (the whole picture, a half of
/// it, Vision's human rectangle, the last box grown) and the one whose joints score best wins.
/// Vision's rectangle is only one candidate: it's made for people standing and often misses, or
/// boxes part of, someone lying down. Joints outside the picture (the crop runs past its edge, and
/// the model guesses limbs into the black there) count as not found.
final class RTMPoseEngine: PoseEngine {
  let kind = PoseEngineKind.rtmpose
  /// SimCC scores aren't probabilities (they run a little over 1); 0.3 is rtmlib's cutoff.
  let minConfidence = 0.3
  private let model: MLModel
  private let crop = UprightCrop(width: 192, height: 256)
  private let people = VNDetectHumanRectanglesRequest()
  /// The box around the person's seen keypoints in the upright picture (pixels from the top
  /// left), from the last frame, before padding.
  private var tracked: CGRect?
  private var sinceSearch = 0
  private var searches = 0

  /// One run of the model on one box: the 17 keypoints in upright pixels, and how good they are.
  struct Result {
    var box: CGRect
    /// Score 0 for a keypoint outside the picture.
    var points: [(x: Double, y: Double, score: Double)]
    /// Keypoints at or above the confidence cutoff.
    var seen: Int
    /// The mean score of all 17: low when the box holds no one, or only a part of someone.
    var quality: Double
    /// Enough to track from: a box around fewer joints than this is a guess.
    var tracks: Bool { seen >= 6 }
    /// Enough to keep the box without looking elsewhere.
    var holds: Bool { seen >= 9 && quality >= 0.45 }
  }

  init() throws {
    guard let url = Bundle.main.url(forResource: "rtmpose-m-body7", withExtension: "mlmodelc") else {
      throw PoseEngineError.missingModel("rtmpose-m-body7")
    }
    let config = MLModelConfiguration()
    config.computeUnits = .all
    model = try MLModel(contentsOf: url, configuration: config)
    people.upperBodyOnly = false
  }

  func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]? {
    let upright = crop.upright(pixels, orientation: orientation)
    let W = upright.extent.width, H = upright.extent.height
    let whole = CGRect(x: 0, y: 0, width: W, height: H)
    sinceSearch += 1
    var best = tracked.flatMap { run(upright, box: Self.padded($0)) }
    // Look elsewhere when the box has lost the person or slid onto a part of them (at most every
    // few frames while it still tracks something, so a close-up that only shows half the body
    // doesn't pay for a search every frame), and every couple of seconds anyway.
    let lost = !(best?.tracks ?? false)
    let weak = !(best?.holds ?? false)
    if lost || (weak && sinceSearch >= 5) || sinceSearch >= 30 {
      sinceSearch = 0
      searches += 1
      // The whole picture, then in turn one of: each half of it the long way (a person small in
      // the picture, seen at twice the size) and Vision's human rectangle. One at a time keeps a
      // search to three runs while nobody's there.
      var boxes = [Self.padded(whole, by: 1)]
      switch searches % 3 {
      case 0:
        if let r = person(pixels, orientation: orientation, width: W, height: H) { boxes.append(Self.padded(r, by: 1.25)) }
      case let i:
        let far = i == 2
        let half = H > W
          ? CGRect(x: 0, y: far ? H * 0.45 : 0, width: W, height: H * 0.55)
          : CGRect(x: far ? W * 0.45 : 0, y: 0, width: W * 0.55, height: H)
        boxes.append(Self.padded(half, by: 1))
      }
      if let r = tracked { boxes.append(Self.padded(r, by: 2.2)) }
      for b in boxes {
        if let r = run(upright, box: b), r.quality > (best?.quality ?? -1) { best = r }
      }
    }
    guard let best else { return nil }
    tracked = best.tracks ? Self.keypointBox(best) : nil
    var found: [Joint: FoundJoint] = [:]
    for (k, p) in best.points.enumerated() {
      if let j = Joint.coco17[k] { found[j] = FoundJoint(x: p.x / W, y: 1 - p.y / H, confidence: p.score) }
    }
    return found
  }

  /// The model on `box` of the upright picture (pixels from the top left).
  func run(_ upright: CIImage, box: CGRect) -> Result? {
    guard let input = crop.render(upright, box: box),
      let features = try? MLDictionaryFeatureProvider(dictionary: ["image": MLFeatureValue(pixelBuffer: input)]),
      let result = try? model.prediction(from: features),
      let sx = result.featureValue(for: "simcc_x")?.multiArrayValue,
      let sy = result.featureValue(for: "simcc_y")?.multiArrayValue
    else { return nil }
    let picture = upright.extent
    // Input pixels back to the upright picture.
    let points = Self.decode(sx, sy).map { p in
      let x = box.minX + p.x * box.width / 192, y = box.minY + p.y * box.height / 256
      let inside = x >= 0 && y >= 0 && x <= picture.width && y <= picture.height
      return (x: x, y: y, score: inside ? p.score : 0)
    }
    let seen = points.filter { $0.score >= minConfidence }.count
    let quality = points.map { min($0.score, 1) }.reduce(0, +) / Double(max(points.count, 1))
    return Result(box: box, points: points, seen: seen, quality: quality)
  }

  /// The box around the seen keypoints.
  private static func keypointBox(_ r: Result) -> CGRect {
    let use = r.points.filter { $0.score >= 0.3 }
    let xs = use.map(\.x), ys = use.map(\.y)
    guard let x0 = xs.min(), let x1 = xs.max(), let y0 = ys.min(), let y1 = ys.max() else { return r.box }
    return CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
  }

  /// The most confident person Vision sees, in upright pixels from the top left.
  private func person(_ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, width W: Double, height H: Double) -> CGRect? {
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation)
    guard (try? handler.perform([people])) != nil,
      let best = (people.results ?? []).max(by: { $0.confidence < $1.confidence })
    else { return nil }
    let b = best.boundingBox  // 0...1, origin bottom left
    return CGRect(x: b.minX * W, y: (1 - b.maxY) * H, width: b.width * W, height: b.height * H)
  }

  /// mmpose's top-down box: the box's center, grown to the input's 3:4 shape, then by `by`.
  /// mmpose uses 1.25 on a detector's box; a box from keypoints gets more, since it stops at the
  /// joints (not the head, hands and feet) and the person moves before the next frame.
  static func padded(_ r: CGRect, by s: Double = 1.4) -> CGRect {
    var w = max(r.width, 1) * s, h = max(r.height, 1) * s
    if w > h * 0.75 { h = w / 0.75 } else { w = h * 0.75 }
    return CGRect(x: r.midX - w / 2, y: r.midY - h / 2, width: w, height: h)
  }

  /// SimCC decoding as mmpose does it: the best bin on each axis (two bins per input pixel), and
  /// the smaller of the two bins' values as the score.
  private static func decode(_ sx: MLMultiArray, _ sy: MLMultiArray) -> [(x: Double, y: Double, score: Double)] {
    func best(_ a: MLMultiArray, _ k: Int) -> (Int, Float) {
      let n = a.shape[2].intValue, ks = a.strides[1].intValue, s = a.strides[2].intValue
      return read(a) { v in
        var i = 0
        var m = -Float.infinity
        for b in 0..<n {
          let x = v(k * ks + b * s)
          if x > m { m = x; i = b }
        }
        return (i, m)
      }
    }
    return (0..<min(sx.shape[1].intValue, 17)).map { k in
      let (bx, vx) = best(sx, k), (by, vy) = best(sy, k)
      return (Double(bx) / 2, Double(by) / 2, Double(min(vx, vy)))
    }
  }

  private static func read<T>(_ a: MLMultiArray, _ body: ((Int) -> Float) -> T) -> T {
    switch a.dataType {
    case .float16: return a.withUnsafeBufferPointer(ofType: Float16.self) { p in body { Float(p[$0]) } }
    case .float32: return a.withUnsafeBufferPointer(ofType: Float.self) { p in body { p[$0] } }
    default: return body { a[$0].floatValue }
    }
  }
}

/// A box of the upright picture, scaled into a BGRA buffer of a fixed size (black outside the
/// picture, as mmpose's affine crop leaves it). Reuses its buffers; one frame at a time.
final class UprightCrop {
  let width: Int, height: Int
  private let context = CIContext(options: [.cacheIntermediates: false])
  private var pool: CVPixelBufferPool?

  init(width: Int, height: Int) {
    self.width = width
    self.height = height
    let attrs: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
      kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
    ]
    CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey as String: 2] as CFDictionary, attrs as CFDictionary, &pool)
  }

  /// The frame stood upright, its corner at the origin.
  func upright(_ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation) -> CIImage {
    let image = CIImage(cvPixelBuffer: pixels).oriented(orientation)
    return image.transformed(by: CGAffineTransform(translationX: -image.extent.minX, y: -image.extent.minY))
  }

  /// `box` in upright pixels from the top left.
  func render(_ upright: CIImage, box: CGRect) -> CVPixelBuffer? {
    // Core Image's y runs up: the box's bottom edge is H - maxY.
    let H = upright.extent.height
    let sx = Double(width) / box.width, sy = Double(height) / box.height
    let moved = upright.transformed(
      by: CGAffineTransform(translationX: -box.minX, y: -(H - box.maxY)).concatenating(CGAffineTransform(scaleX: sx, y: sy)))
    let out = moved.composited(over: CIImage(color: .black)).cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    guard let pool else { return nil }
    var b: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &b)
    guard let b else { return nil }
    context.render(out, to: b, bounds: CGRect(x: 0, y: 0, width: width, height: height), colorSpace: CGColorSpaceCreateDeviceRGB())
    return b
  }
}
