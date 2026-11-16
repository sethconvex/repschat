import CoreVideo
import Foundation
import Vision
import simd

/// One person's skeleton in meters, from Apple's 3D body pose. Positions are relative to the
/// root (the point between the hips) in the body's own frame, as Vision gives them, so they don't
/// move when the person walks around the room: a squat's depth is the root's drop relative to
/// the ankles, a push-up's the shoulders' drop relative to the wrists.
struct Body3D: Equatable {
  /// Frame time in seconds (the capture clock), for speeds between frames.
  var t: Double
  /// Each joint's position relative to the root, in meters. Includes the joints with no 2D
  /// counterpart under their own names (topHead, centerHead, spine).
  var joints: [String: SIMD3<Double>]
  /// The same joints relative to the camera, in meters (x right, y up, z out of the screen, as
  /// Vision's camera space is).
  var fromCamera: [String: SIMD3<Double>]
  /// The person's height in meters. 1.8 unless `measuredHeight`: without depth, Vision scales
  /// every body to a 1.8 m person, so lengths are right in proportion, not in absolute meters.
  var height: Double
  /// True when Vision measured the height from depth (LiDAR) rather than assuming 1.8 m.
  var measuredHeight: Bool
  /// How sure Vision is that this is a person, 0...1.
  var confidence: Double

  subscript(_ j: Joint) -> SIMD3<Double>? { j.vision3D.flatMap { joints[$0.rawValue.rawValue] } }
}

/// Apple Vision's 3D body pose (VNDetectHumanBodyPose3DRequest, iOS 17+). Its 17 joints projected
/// onto the picture give the 2D joints every engine gives; the 3D skeleton is kept as `body3D`.
/// It has no nose (only the head's top and center), so the head counts as unseen for PoseMath.
/// Vision runs it with temporal smoothing across frames, so it goes through a sequence handler,
/// started over when the picture's shape or turn changes (checked on a Mac: after such a change
/// the old sequence found nobody).
final class Vision3DPoseEngine: PoseEngine {
  let kind = PoseEngineKind.vision3D
  /// Vision gives one confidence for the whole body, not per joint.
  let minConfidence = 0.3
  private var request = VNDetectHumanBodyPose3DRequest()
  private var sequence = VNSequenceRequestHandler()
  private var input: (Int, Int, CGImagePropertyOrientation)?
  private(set) var body3D: Body3D?

  func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]? {
    body3D = nil
    let now = (CVPixelBufferGetWidth(pixels), CVPixelBufferGetHeight(pixels), orientation)
    if let input, input != now {
      request = VNDetectHumanBodyPose3DRequest()
      sequence = VNSequenceRequestHandler()
    }
    input = now
    // The capture session gives no depth (no LiDAR camera in it), so Vision uses its reference
    // height. Depth would go in through VNImageRequestHandler(cvPixelBuffer:depthData:...).
    guard (try? sequence.perform([request], on: pixels, orientation: orientation)) != nil,
      let body = (request.results ?? []).max(by: { $0.confidence < $1.confidence })
    else { return nil }
    let sure = Double(body.confidence)
    var found: [Joint: FoundJoint] = [:]
    for j in Joint.allCases {
      guard let name = j.vision3D, let p = try? body.pointInImage(name) else { continue }
      found[j] = FoundJoint(x: p.x, y: p.y, confidence: sure)
    }
    var joints: [String: SIMD3<Double>] = [:]
    var fromCamera: [String: SIMD3<Double>] = [:]
    for name in body.availableJointNames {
      if let p = try? body.recognizedPoint(name) { joints[name.rawValue.rawValue] = Self.translation(p.position) }
      if let m = try? body.cameraRelativePosition(name) { fromCamera[name.rawValue.rawValue] = Self.translation(m) }
    }
    body3D = Body3D(
      t: t, joints: joints, fromCamera: fromCamera, height: Double(body.bodyHeight),
      measuredHeight: body.heightEstimation == .measured, confidence: sure)
    return found
  }

  private static func translation(_ m: simd_float4x4) -> SIMD3<Double> {
    SIMD3(Double(m.columns.3.x), Double(m.columns.3.y), Double(m.columns.3.z))
  }
}

extension Joint {
  /// The 3D request's joint with the same name. Neck is its center of the shoulders; it has no nose.
  var vision3D: VNHumanBodyPose3DObservation.JointName? {
    switch self {
    case .nose, .leftEar, .rightEar: return nil
    case .neck: return .centerShoulder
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
}
