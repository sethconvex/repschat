import CoreImage
import CoreVideo
import Foundation
import Vision

/// Which model finds the joints in a frame. Picked per device (CameraStage's engine menu, kept in
/// UserDefaults); Vision unless changed. Everything after the joints (PoseMath, rep counting, the
/// overlay, what goes to the coach) is the same whichever finds them.
enum PoseEngineKind: String, CaseIterable, Identifiable {
  case vision, yolo, mediapipeLite, mediapipeFull, rtmpose, vision3D

  var id: String { rawValue }

  var title: String {
    switch self {
    case .vision: return "Apple Vision"
    case .yolo: return "YOLO26n pose"
    case .mediapipeLite: return "MediaPipe lite"
    case .mediapipeFull: return "MediaPipe full"
    case .rtmpose: return "RTMPose-m"
    case .vision3D: return "Apple Vision 3D"
    }
  }

  /// The engines this build has. YOLO is AGPL-3.0, so it's in Debug builds only, until there's a
  /// license decision; project.yml leaves its model out of Release builds too.
  static var available: [PoseEngineKind] {
    #if DEBUG
      return allCases
    #else
      return allCases.filter { $0 != .yolo }
    #endif
  }

  private static let key = "poseEngine"

  static var saved: PoseEngineKind {
    get {
      let k = UserDefaults.standard.string(forKey: key).flatMap(PoseEngineKind.init(rawValue:)) ?? .vision
      return available.contains(k) ? k : .vision
    }
    set { UserDefaults.standard.set(newValue.rawValue, forKey: key) }
  }

  private static let compareKey = "poseCompareEngines"

  /// The engines Compare runs beside the primary (the primary always runs). Unless changed, all
  /// but MediaPipe lite (it would only repeat full) and Vision 3D (about 60 ms a frame on an M-series
  /// Mac against Vision's 6, and Compare waits for its slowest engine before taking a new frame).
  static var savedCompare: Set<PoseEngineKind> {
    get {
      let names = UserDefaults.standard.stringArray(forKey: compareKey)
      let set = names.map { Set($0.compactMap(PoseEngineKind.init(rawValue:))) } ?? Set(allCases).subtracting([.mediapipeLite, .vision3D])
      return set.intersection(available)
    }
    set { UserDefaults.standard.set(newValue.map(\.rawValue).sorted(), forKey: compareKey) }
  }

  func make() throws -> PoseEngine {
    switch self {
    case .vision: return VisionPoseEngine()
    case .yolo:
      #if DEBUG
        return try YOLOPoseEngine()
      #else
        throw PoseEngineError.notInThisBuild
      #endif
    case .mediapipeLite: return try MediaPipePoseEngine(model: "pose_landmarker_lite", kind: self)
    case .mediapipeFull: return try MediaPipePoseEngine(model: "pose_landmarker_full", kind: self)
    case .rtmpose: return try RTMPoseEngine()
    case .vision3D: return Vision3DPoseEngine()
    }
  }
}

enum PoseEngineError: Error {
  case notInThisBuild
  case missingModel(String)
}

/// One joint as an engine found it: 0...1 across the upright picture, y up (Vision's way), and
/// how sure it is, on the engine's own scale.
struct FoundJoint {
  var x: Double
  var y: Double
  var confidence: Double
}

/// Finds one person's joints in a frame. Runs on the capture queue, one frame at a time.
protocol PoseEngine: AnyObject {
  var kind: PoseEngineKind { get }
  /// Confidence at or above which a joint counts as found. The scales differ by model.
  var minConfidence: Double { get }
  /// The joints of the most visible person, in the picture turned upright by `orientation` (as
  /// Vision takes it), named by the person's own side as the picture shows them. Nil when nobody's
  /// there or the model failed. `t` is the frame's time in seconds.
  func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]?
  /// The same person in 3D, in meters, from the last `joints` call: nil for the 2D-only engines.
  var body3D: Body3D? { get }
}

extension PoseEngine {
  var body3D: Body3D? { nil }
}

/// Turns any engine's joints into what PoseMath takes, so no engine needs a case of its own after
/// this point.
enum PoseKeypoints {
  /// Only the joints found with good confidence; neck and root (which COCO and MediaPipe don't
  /// have) from between the shoulders and hips when the engine has no neck or root of its own.
  static func confident(_ found: [Joint: FoundJoint], min: Double) -> [Joint: FoundJoint] {
    var good = found.filter { $0.value.confidence >= min }
    func between(_ a: Joint, _ b: Joint) -> FoundJoint? {
      guard let p = good[a], let q = good[b] else { return nil }
      return FoundJoint(x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, confidence: Swift.min(p.confidence, q.confidence))
    }
    if good[.neck] == nil, found[.neck] == nil { good[.neck] = between(.leftShoulder, .rightShoulder) }
    if good[.root] == nil, found[.root] == nil { good[.root] = between(.leftHip, .rightHip) }
    return good
  }

  /// In square units (the upright picture's `width` by `height`), the way PoseMath measures. In a
  /// mirrored picture the person's left looks like a right, so sides are swapped back.
  static func frame(_ good: [Joint: FoundJoint], width: Double, height: Double, mirrored: Bool) -> [Joint: Vec2] {
    var joints: [Joint: Vec2] = [:]
    for (j, p) in good {
      let x = mirrored ? 1 - p.x : p.x
      joints[mirrored ? j.otherSide : j] = Vec2(x: x * width, y: p.y * height)
    }
    return joints
  }
}

// MARK: - Apple Vision

final class VisionPoseEngine: PoseEngine {
  let kind = PoseEngineKind.vision
  let minConfidence = 0.3
  private let request = VNDetectHumanBodyPoseRequest()

  func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]? {
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation)
    guard (try? handler.perform([request])) != nil,
      let body = (request.results ?? []).max(by: { visible($0) < visible($1) }),
      let points = try? body.recognizedPoints(.all)
    else { return nil }
    var out: [Joint: FoundJoint] = [:]
    for j in Joint.allCases {
      if let p = points[j.vision] { out[j] = FoundJoint(x: Double(p.location.x), y: Double(p.location.y), confidence: Double(p.confidence)) }
    }
    return out
  }

  private func visible(_ o: VNHumanBodyPoseObservation) -> Int {
    ((try? o.recognizedPoints(.all)) ?? [:]).values.filter { Double($0.confidence) >= minConfidence }.count
  }
}

extension Joint {
  var vision: VNHumanBodyPoseObservation.JointName {
    switch self {
    case .nose: return .nose
    case .leftEar: return .leftEar
    case .rightEar: return .rightEar
    case .neck: return .neck
    case .root: return .root
    case .leftShoulder: return .leftShoulder
    case .rightShoulder: return .rightShoulder
    case .leftElbow: return .leftElbow
    case .rightElbow: return .rightElbow
    case .leftWrist: return .leftWrist
    case .rightWrist: return .rightWrist
    case .leftHip: return .leftHip
    case .rightHip: return .rightHip
    case .leftKnee: return .leftKnee
    case .rightKnee: return .rightKnee
    case .leftAnkle: return .leftAnkle
    case .rightAnkle: return .rightAnkle
    }
  }

  /// COCO-17's keypoint order (YOLO pose), by index. Eyes have no Joint.
  static let coco17: [Int: Joint] = [
    0: .nose, 3: .leftEar, 4: .rightEar, 5: .leftShoulder, 6: .rightShoulder, 7: .leftElbow, 8: .rightElbow, 9: .leftWrist, 10: .rightWrist,
    11: .leftHip, 12: .rightHip, 13: .leftKnee, 14: .rightKnee, 15: .leftAnkle, 16: .rightAnkle,
  ]

  /// MediaPipe Pose's 33 landmarks, by index: the ones with a Joint.
  static let mediapipe33: [Int: Joint] = [
    0: .nose, 7: .leftEar, 8: .rightEar, 11: .leftShoulder, 12: .rightShoulder, 13: .leftElbow, 14: .rightElbow, 15: .leftWrist, 16: .rightWrist,
    23: .leftHip, 24: .rightHip, 25: .leftKnee, 26: .rightKnee, 27: .leftAnkle, 28: .rightAnkle,
  ]
}

// MARK: - The picture stood upright

/// Stands a camera frame upright (as Vision's orientation means it) into a BGRA picture of a given
/// size, scaled to fit and centered, for the engines that don't turn pictures themselves. Reuses
/// its buffers; one frame at a time.
final class UprightPicture {
  /// Where the upright frame landed in the output, in output pixels from the top left.
  struct Placement {
    var x: Double, y: Double, width: Double, height: Double
    /// The output pixel (from the top left) as 0...1 across the upright frame, y up.
    func normalized(px: Double, py: Double) -> (x: Double, y: Double) {
      ((px - x) / width, 1 - (py - y) / height)
    }
  }

  private let context = CIContext(options: [.cacheIntermediates: false])
  private var pool: CVPixelBufferPool?
  private var poolSize: (Int, Int) = (0, 0)
  private let fill = CIImage(color: CIColor(red: 114 / 255, green: 114 / 255, blue: 114 / 255))

  /// `size` nil: the upright frame's own shape with its long side `longSide`.
  func render(_ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, size: (Int, Int)?, longSide: Double = 640)
    -> (CVPixelBuffer, Placement)?
  {
    var image = CIImage(cvPixelBuffer: pixels).oriented(orientation)
    image = image.transformed(by: CGAffineTransform(translationX: -image.extent.minX, y: -image.extent.minY))
    let w = image.extent.width, h = image.extent.height
    let (ow, oh) = size ?? (Int((w * longSide / max(w, h)).rounded()), Int((h * longSide / max(w, h)).rounded()))
    let s = min(Double(ow) / w, Double(oh) / h)
    let pw = w * s, ph = h * s
    let px = (Double(ow) - pw) / 2, py = (Double(oh) - ph) / 2
    // Core Image's y runs up; centered, the gap is the same at the top and bottom.
    image = image.transformed(by: CGAffineTransform(scaleX: s, y: s).concatenating(CGAffineTransform(translationX: px, y: py)))
    let out = image.composited(over: fill).cropped(to: CGRect(x: 0, y: 0, width: ow, height: oh))
    guard let buffer = makeBuffer(ow, oh) else { return nil }
    context.render(out, to: buffer, bounds: CGRect(x: 0, y: 0, width: ow, height: oh), colorSpace: CGColorSpaceCreateDeviceRGB())
    return (buffer, Placement(x: px, y: py, width: pw, height: ph))
  }

  private func makeBuffer(_ w: Int, _ h: Int) -> CVPixelBuffer? {
    if pool == nil || poolSize != (w, h) {
      let attrs: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: w, kCVPixelBufferHeightKey as String: h,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
        kCVPixelBufferMetalCompatibilityKey as String: true,
      ]
      var p: CVPixelBufferPool?
      CVPixelBufferPoolCreate(nil, [kCVPixelBufferPoolMinimumBufferCountKey as String: 2] as CFDictionary, attrs as CFDictionary, &p)
      pool = p
      poolSize = (w, h)
    }
    guard let pool else { return nil }
    var b: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &b)
    return b
  }
}
