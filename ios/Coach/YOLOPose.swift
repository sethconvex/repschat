#if DEBUG
  // Ultralytics YOLO is AGPL-3.0: Debug builds only until there's a license decision (project.yml
  // also leaves the model out of Release builds).
  import CoreML
  import CoreVideo
  import Foundation

  /// Ultralytics YOLO26n pose (PoseModels/yolo26n-pose.mlpackage, exported to Core ML without
  /// NMS): one 640x640 picture in, 8400 candidates out, each a box, a person score and the 17
  /// COCO keypoints as x, y (input pixels) and visibility (0...1). One person is wanted, so the
  /// best-scoring candidate is taken and no NMS is needed.
  final class YOLOPoseEngine: PoseEngine {
    let kind = PoseEngineKind.yolo
    let minConfidence = 0.5
    private let model: MLModel
    private let inputName: String
    private let outputName: String
    private let side = 640
    private let picture = UprightPicture()

    init() throws {
      guard let url = Bundle.main.url(forResource: "yolo26n-pose", withExtension: "mlmodelc") else {
        throw PoseEngineError.missingModel("yolo26n-pose")
      }
      let config = MLModelConfiguration()
      config.computeUnits = .all
      model = try MLModel(contentsOf: url, configuration: config)
      inputName = model.modelDescription.inputDescriptionsByName.keys.first ?? "image"
      outputName = model.modelDescription.outputDescriptionsByName.keys.first ?? ""
    }

    func joints(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double) -> [Joint: FoundJoint]? {
      guard let (input, placed) = picture.render(pixels, orientation: orientation, size: (side, side)),
        let features = try? MLDictionaryFeatureProvider(dictionary: [inputName: MLFeatureValue(pixelBuffer: input)]),
        let result = try? model.prediction(from: features),
        let out = result.featureValue(for: outputName)?.multiArrayValue,
        out.shape.count == 3, out.shape[1].intValue == 56
      else { return nil }
      let n = out.shape[2].intValue
      let rowStride = out.strides[1].intValue, colStride = out.strides[2].intValue
      let minVisible = Float(minConfidence)
      return read(out) { v in
        // Row 4 is the person score. Of the candidates that are a person, the one with the most
        // keypoints seen (then the best score), the same rule as Vision's most visible person.
        var best = -1, bestSeen = -1
        var bestScore: Float = 0
        for i in 0..<n {
          let s = v(4 * rowStride + i * colStride)
          guard s >= 0.25 else { continue }
          var seen = 0
          for k in 0..<17 where v((7 + k * 3) * rowStride + i * colStride) >= minVisible { seen += 1 }
          if seen > bestSeen || (seen == bestSeen && s > bestScore) { best = i; bestSeen = seen; bestScore = s }
        }
        guard best >= 0 else { return nil }
        var found: [Joint: FoundJoint] = [:]
        for (k, joint) in Joint.coco17 {
          let row = 5 + k * 3
          let px = Double(v(row * rowStride + best * colStride))
          let py = Double(v((row + 1) * rowStride + best * colStride))
          let p = placed.normalized(px: px, py: py)
          found[joint] = FoundJoint(x: p.x, y: p.y, confidence: Double(v((row + 2) * rowStride + best * colStride)))
        }
        return found
      }
    }

    /// Element reader for the output, which is Float16 as exported (Float32 also handled).
    private func read<T>(_ a: MLMultiArray, _ body: ((Int) -> Float) -> T) -> T {
      switch a.dataType {
      case .float16:
        return a.withUnsafeBufferPointer(ofType: Float16.self) { p in body { Float(p[$0]) } }
      case .float32:
        return a.withUnsafeBufferPointer(ofType: Float.self) { p in body { p[$0] } }
      default:
        return body { a[$0].floatValue }
      }
    }
  }
#endif
