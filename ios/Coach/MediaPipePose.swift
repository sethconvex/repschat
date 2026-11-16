import CoreVideo
import Foundation
import MediaPipeTasksVision

/// Google's MediaPipe Pose Landmarker (Apache-2.0), in video mode on the GPU, with the lite or
/// full model from PoseModels/. Its 33 landmarks are mapped onto Joint (Joint.mediapipe33).
final class MediaPipePoseEngine: PoseEngine {
  let kind: PoseEngineKind
  let minConfidence = 0.5
  private let landmarker: PoseLandmarker
  private let picture = UprightPicture()
  private var lastMs = -1

  init(model: String, kind: PoseEngineKind) throws {
    guard let path = Bundle.main.path(forResource: model, ofType: "task") else { throw PoseEngineError.missingModel(model) }
    let options = PoseLandmarkerOptions()
    options.baseOptions.modelAssetPath = path
    options.baseOptions.delegate = .GPU
    options.runningMode = .video
    options.numPoses = 1
    landmarker = try PoseLandmarker(options: options)
    self.kind = kind
  }

  func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]? {
    // MediaPipe wants BGRA, and its orientation is UIKit's, not Vision's: hand it the picture
    // already upright (same shape, long side 640) so it needs no turning of its own.
    guard let (input, placed) = picture.render(pixels, orientation: orientation, size: nil),
      let image = try? MPImage(pixelBuffer: input)
    else { return nil }
    // Video mode needs strictly increasing timestamps.
    let ms = max(Int(t * 1000), lastMs + 1)
    lastMs = ms
    guard let result = try? landmarker.detect(videoFrame: image, timestampInMilliseconds: ms),
      let pose = result.landmarks.first
    else { return nil }
    let w = Double(CVPixelBufferGetWidth(input)), h = Double(CVPixelBufferGetHeight(input))
    var found: [Joint: FoundJoint] = [:]
    for (i, joint) in Joint.mediapipe33 where i < pose.count {
      let l = pose[i]
      // Landmarks are 0...1 of the picture from its top left.
      let p = placed.normalized(px: Double(l.x) * w, py: Double(l.y) * h)
      found[joint] = FoundJoint(x: p.x, y: p.y, confidence: Double(l.visibility?.floatValue ?? l.presence?.floatValue ?? 0))
    }
    return found
  }
}
