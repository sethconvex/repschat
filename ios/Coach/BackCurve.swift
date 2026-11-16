import CoreVideo
import Foundation
import QuartzCore
import Vision
import simd

// How rounded or arched the back is, which joints alone can't show: every pose engine marks only
// the shoulders and hips on the torso, so a cat (back rounded up) and a cow (back sagging) look the
// same to them. The person's outline can: Vision's person segmentation gives a mask, and the back's
// edge in it, sampled square to the shoulder-to-hip line, bends one way or the other.
//
// Positive is flexion (cat: the back bulges away from the hands and knees), negative extension
// (cow: it sags toward them). Distances are in torso lengths (shoulders to hips). The math here
// takes a mask and joints, no camera, so it runs on the Mac too.
//
// Numbers only leave this file (pose.back in AudioLog); never the mask or the picture.

/// A person mask: 0...255 per pixel, row 0 at the top.
struct PersonMask {
  var width: Int
  var height: Int
  var bytes: [UInt8]

  /// One-channel 8-bit buffer (what VNGeneratePersonSegmentationRequest gives with
  /// kCVPixelFormatType_OneComponent8).
  init?(_ buffer: CVPixelBuffer) {
    guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_OneComponent8 else { return nil }
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    width = CVPixelBufferGetWidth(buffer)
    height = CVPixelBufferGetHeight(buffer)
    let row = CVPixelBufferGetBytesPerRow(buffer)
    var out = [UInt8](repeating: 0, count: width * height)
    let src = base.assumingMemoryBound(to: UInt8.self)
    for y in 0..<height { for x in 0..<width { out[y * width + x] = src[y * row + x] } }
    bytes = out
  }

  /// From VNGeneratePersonInstanceMaskRequest's label buffer (0 background, 1... each person):
  /// only the person at (x, y) (0...1 across, 0...1 up; the torso's middle), so someone else
  /// nearby can't merge into the back's edge. Nil when nobody's there.
  init?(instances buffer: CVPixelBuffer, at x: Double, _ y: Double) {
    guard let all = PersonMask(buffer) else { return nil }
    let cx = Int(x * Double(all.width)), cy = Int((1 - y) * Double(all.height))
    // The label under the point, else the most common one close around it.
    var counts: [UInt8: Int] = [:]
    let r = max(all.width, all.height) / 40
    for py in max(0, cy - r)...min(all.height - 1, max(0, cy + r)) {
      for px in max(0, cx - r)...min(all.width - 1, max(0, cx + r)) {
        let l = all.bytes[py * all.width + px]
        if l != 0 { counts[l, default: 0] += 1 }
      }
    }
    let here = cx >= 0 && cy >= 0 && cx < all.width && cy < all.height ? all.bytes[cy * all.width + cx] : 0
    guard let keep = here != 0 ? here : counts.max(by: { $0.value < $1.value })?.key else { return nil }
    self.init(width: all.width, height: all.height, bytes: all.bytes.map { $0 == keep ? 255 : 0 })
  }

  init(width: Int, height: Int, bytes: [UInt8]) {
    self.width = width
    self.height = height
    self.bytes = bytes
  }

  /// Whether the point (0...1 across, 0...1 up) is on the person. Off the picture is off.
  func on(x: Double, y: Double) -> Bool {
    let px = Int(x * Double(width)), py = Int((1 - y) * Double(height))
    guard px >= 0, py >= 0, px < width, py < height else { return false }
    return bytes[py * width + px] >= 128
  }
}

/// One frame's back, measured.
struct BackProfile: Equatable {
  /// Along the back, 0 at the shoulders to 1 at the hips, for each sample that found the edge.
  var along: [Double]
  /// Each sample's offset from the straight reference line, in torso lengths, + rounded (cat).
  var offsets: [Double]
  /// The back's edge and the straight reference line's two ends, in the upright picture's
  /// 0...1 (y up), for drawing.
  var edge: [Vec2]
  var lineFrom: Vec2
  var lineTo: Vec2
  /// The torso's angle from upright, degrees (90 is level, as on all fours).
  var tilt: Double
  /// How the back's side was told: "limbs" (away from the hands and knees) or "up" (gravity).
  var sideFrom: String
  /// How far the back's side points up, -1...1: about 1 on all fours.
  var backUp: Double

  /// The offset with the largest size, and where along the back it is.
  var peak: Double { zip(offsets, along).max { abs($0.0) < abs($1.0) }?.0 ?? 0 }
  var peakAt: Double { zip(offsets, along).max { abs($0.0) < abs($1.0) }?.1 ?? 0.5 }
  /// "upper", "mid" or "lower" back, from where the peak is.
  var region: String { peakAt < 1.0 / 3 ? "upper" : peakAt > 2.0 / 3 ? "lower" : "mid" }
  /// The frame's one number: the mean offset over the middle of the back (a quarter to three
  /// quarters of the way along), which a single stray sample moves less than the peak.
  var value: Double {
    let mid = zip(offsets, along).filter { $0.1 >= 0.25 && $0.1 <= 0.75 }.map(\.0)
    let use = mid.isEmpty ? offsets : mid
    return use.isEmpty ? 0 : use.reduce(0, +) / Double(use.count)
  }
}

enum BackCurve {
  /// Samples along the back, and how far along it the first and last sit (the very ends are the
  /// neck and buttocks, not the back).
  static let samples = 15
  static let ends = (from: 0.08, to: 0.92)

  /// The back's curve in one frame. `joints` are an engine's (0...1 of the upright picture, y up,
  /// as PoseKeypoints.confident gives them); `aspect` is that picture's width over height; `up`
  /// is which way is up in it (any length). Nil without shoulders and hips, or when it can't
  /// tell which side the back is on.
  static func profile(mask: PersonMask, joints: [Joint: FoundJoint], aspect: Double, up: Vec2) -> BackProfile? {
    // Square units: one unit is the picture's height.
    func sq(_ j: Joint) -> Vec2? { joints[j].map { Vec2(x: $0.x * aspect, y: $0.y) } }
    func mid(_ a: Joint, _ b: Joint) -> Vec2? {
      switch (sq(a), sq(b)) {
      case let (p?, q?): return (p + q) * 0.5
      case let (p?, nil): return p
      case let (nil, q?): return q
      default: return nil
      }
    }
    guard let s = mid(.leftShoulder, .rightShoulder) ?? sq(.neck), let h = mid(.leftHip, .rightHip) ?? sq(.root) else { return nil }
    let axis = h - s
    let length = axis.length
    // Too small in the picture to see the curve: a 0.03 offset must span at least a couple of
    // mask pixels, so the torso must span about 60.
    guard length * Double(mask.height) >= 60 else { return nil }
    let d = axis.unit
    let n = d.perpendicular
    let tilt = PoseMath.between(s - h, up) ?? 90

    // The back is the side away from the arms and legs. On all fours they hang well below the
    // torso; standing, they run beside it and say nothing, so then go by gravity (only when the
    // torso leans well over: upright, "up" is along the back, not across it).
    let limbs: [Joint] = [.leftWrist, .rightWrist, .leftKnee, .rightKnee, .leftAnkle, .rightAnkle, .leftElbow, .rightElbow]
    let across = limbs.compactMap(sq).map { ($0 - s).dot(n) }
    let lean = across.isEmpty ? 0 : across.reduce(0, +) / Double(across.count)
    var back: Vec2
    var sideFrom: String
    if abs(lean) > 0.2 * length {
      back = lean > 0 ? -n : n
      sideFrom = "limbs"
    } else if tilt > 45, tilt < 135 {
      back = PoseMath.upwardNormal(axis, up)
      sideFrom = "up"
    } else {
      return nil
    }
    let upUnit = up.unit
    let backUp = back.dot(upUnit)

    // Along each square, from inside the body out the back, to where the mask ends. The joints
    // sit inside the body, and a sagging back can dip below the shoulder-hip line, so start well
    // on the belly side and keep the run of "on" that holds (or is nearest) the line.
    let step = 1.0 / Double(mask.height)
    let inner = -0.45 * length, outer = 0.8 * length
    var along: [Double] = [], out: [Double] = []
    for i in 0..<samples {
      let u = ends.from + (ends.to - ends.from) * Double(i) / Double(samples - 1)
      let p = s + axis * u
      var runs: [(Double, Double)] = []
      var start: Double?
      var k = inner
      while k <= outer {
        let q = p + back * k
        let isOn = mask.on(x: q.x / aspect, y: q.y)
        if isOn, start == nil { start = k }
        if !isOn, let a = start { runs.append((a, k - step)); start = nil }
        k += step
      }
      // Still on the person at the far end: the back merged with something (an arm overhead, the
      // wall); no edge here.
      if start != nil { continue }
      guard let run = runs.min(by: { dist($0, 0) < dist($1, 0) }), dist(run, 0) < 0.15 * length else { continue }
      along.append(u)
      out.append(run.1)
    }
    guard along.count >= samples / 2 else { return nil }

    // The straight line: from the edge at the shoulder end to the edge at the hip end (each the
    // mean of the two nearest samples, so one ragged pixel doesn't tilt it).
    let m = min(2, along.count / 2)
    let u0 = along.prefix(m).reduce(0, +) / Double(m), e0 = out.prefix(m).reduce(0, +) / Double(m)
    let u1 = along.suffix(m).reduce(0, +) / Double(m), e1 = out.suffix(m).reduce(0, +) / Double(m)
    func line(_ u: Double) -> Double { u1 == u0 ? e0 : e0 + (e1 - e0) * (u - u0) / (u1 - u0) }
    let offsets = zip(along, out).map { ($0.1 - line($0.0)) / length }
    func picture(_ u: Double, _ k: Double) -> Vec2 { let q = s + axis * u + back * k; return Vec2(x: q.x / aspect, y: q.y) }
    return BackProfile(
      along: along, offsets: offsets,
      edge: zip(along, out).map { picture($0.0, $0.1) },
      lineFrom: picture(ends.from, line(ends.from)), lineTo: picture(ends.to, line(ends.to)),
      tilt: tilt, sideFrom: sideFrom, backUp: backUp)
  }

  /// The person mask for a frame, in the picture stood upright by `orientation` (as the joints
  /// are). Instance masks keep only the person whose torso the joints mark.
  static func mask(
    _ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, joints: [Joint: FoundJoint], segmenter: BackCurveWorker.Segmenter,
    person: VNGeneratePersonSegmentationRequest, instances: VNGeneratePersonInstanceMaskRequest
  ) -> PersonMask? {
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation)
    switch segmenter {
    case .instance:
      let torso = [Joint.leftShoulder, .rightShoulder, .leftHip, .rightHip, .neck, .root].compactMap { joints[$0] }
      guard !torso.isEmpty, (try? handler.perform([instances])) != nil, let r = instances.results?.first else { return nil }
      let x = torso.map(\.x).reduce(0, +) / Double(torso.count), y = torso.map(\.y).reduce(0, +) / Double(torso.count)
      return PersonMask(instances: r.instanceMask, at: x, y)
    case .balanced, .fast:
      person.qualityLevel = segmenter == .fast ? .fast : .balanced
      person.outputPixelFormat = kCVPixelFormatType_OneComponent8
      guard (try? handler.perform([person])) != nil else { return nil }
      return person.results?.first.flatMap { PersonMask($0.pixelBuffer) }
    }
  }

  /// How far a run (a, b) is from k: 0 inside it.
  private static func dist(_ r: (Double, Double), _ k: Double) -> Double { k < r.0 ? r.0 - k : k > r.1 ? k - r.1 : 0 }

  // MARK: Apple 3D

  /// The 3D skeleton's spine joint off the straight root-to-shoulders line, in torso lengths, +
  /// rounded (away from the hands and knees, like `profile`). Joints by Vision's 3D joint names
  /// (VNHumanBodyPose3DObservation.JointName's raw value), in meters, any frame. Nil without a
  /// spine joint, or when the hands and knees don't show which side the back is on.
  static func spine3D(_ joints: [String: SIMD3<Double>]) -> Double? {
    typealias N = VNHumanBodyPose3DObservation.JointName
    func at(_ n: N) -> SIMD3<Double>? { joints[n.rawValue.rawValue] }
    guard let root = at(.root), let top = at(.centerShoulder), let spine = at(.spine) else { return nil }
    let axis = top - root
    let length = simd_length(axis)
    guard length > 0 else { return nil }
    let d = axis / length
    func square(_ p: SIMD3<Double>) -> SIMD3<Double> { let v = p - root; return v - d * simd_dot(v, d) }
    let off = square(spine)
    let limbs = [N.leftWrist, .rightWrist, .leftKnee, .rightKnee].compactMap(at).map(square)
    guard !limbs.isEmpty else { return nil }
    let toward = limbs.reduce(SIMD3<Double>(repeating: 0), +) / Double(limbs.count)
    guard simd_length(toward) > 0.2 * length else { return nil }
    return -simd_dot(off, simd_normalize(toward)) / length
  }

  /// The 3D request run on its own (when the primary engine isn't Apple 3D): the spine's offset.
  static func spine3D(in pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation) -> Double? {
    let request = VNDetectHumanBodyPose3DRequest()
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation)
    guard (try? handler.perform([request])) != nil, let body = (request.results ?? []).max(by: { $0.confidence < $1.confidence })
    else { return nil }
    var joints: [String: SIMD3<Double>] = [:]
    for name in body.availableJointNames {
      if let p = try? body.recognizedPoint(name) {
        joints[name.rawValue.rawValue] = SIMD3(Double(p.position.columns.3.x), Double(p.position.columns.3.y), Double(p.position.columns.3.z))
      }
    }
    return spine3D(joints)
  }
}

// MARK: - Cat, cow, neutral

/// The smoothed value, cat / cow / neutral with a gap between going in and coming out (so a
/// value sitting on a threshold doesn't flicker), and full cat-cow cycles.
struct BackCurveTracker {
  enum Shape: String { case neutral, cat, cow }
  /// In torso lengths. Set from two photos (cat about +0.05, cow about -0.05 on the mid-back
  /// mean); a real session should set them.
  static let enter = 0.03
  static let leave = 0.015
  /// The share of each new frame in the smoothed value.
  static let smoothing = 0.35

  private(set) var smooth: Double?
  private(set) var shape = Shape.neutral
  private(set) var cycles = 0
  private var sinceCycle: Set<Shape> = []

  mutating func add(_ v: Double) {
    let s = smooth.map { $0 + Self.smoothing * (v - $0) } ?? v
    smooth = s
    var next = shape
    switch shape {
    case .neutral: next = s > Self.enter ? .cat : s < -Self.enter ? .cow : .neutral
    case .cat: next = s < -Self.enter ? .cow : s < Self.leave ? .neutral : .cat
    case .cow: next = s > Self.enter ? .cat : s > -Self.leave ? .neutral : .cow
    }
    if next != shape, next != .neutral {
      sinceCycle.insert(next)
      // A cat and a cow since the last count: one cycle.
      if sinceCycle.count == 2 {
        cycles += 1
        sinceCycle = []
      }
    }
    shape = next
  }

  mutating func reset() { self = BackCurveTracker() }
}

// MARK: - On the camera's frames

/// What the camera stage draws: the back's edge and the straight line, in the preview's 0...1
/// (as Skeleton's points are), and the label.
struct BackCurveShown: Equatable {
  var edge: [CGPoint]
  /// Each edge point's offset, + cat, for its color.
  var offsets: [Double]
  var lineFrom: CGPoint
  var lineTo: CGPoint
  var aspect: Double
  var mirroredPreview: Bool
  var label: String
  var shape: BackCurveTracker.Shape
}

/// Runs person segmentation beside the primary engine on its own queue, on whichever frames it's
/// free for (dropping the rest), measures the back, and logs pose.back about once a second.
final class BackCurveWorker: @unchecked Sendable {
  private let queue = DispatchQueue(label: "coach.pose.back", qos: .userInitiated)
  private let lock = NSLock()
  private var _enabled = false
  private var _busy = false
  /// Set on the main thread; frames are only taken while on.
  var enabled: Bool {
    get { lock.withLock { _enabled } }
    set { lock.withLock { _enabled = newValue } }
  }
  /// The drawing for each measured frame (nil when it lost the back). Called on its own queue.
  var onShown: ((BackCurveShown?) -> Void)?
  /// (kind, text, detail JSON) for AudioLog.
  var log: ((String, String, String) -> Void)?
  /// Which mask: everyone as one at Vision's .balanced quality (the default: its edge follows
  /// the back closest) or .fast (a quarter of the pixels), or each person apart (`instance`: no
  /// one behind them can merge into the back, but its edge is blockier and cut into the back on
  /// the test photos, overstating a sag).
  enum Segmenter: String { case balanced, fast, instance }
  var segmenter = Segmenter.balanced

  // Its queue only.
  private let request = VNGeneratePersonSegmentationRequest()
  private let instances = VNGeneratePersonInstanceMaskRequest()
  private var tracker = BackCurveTracker()
  private var second = Second()
  private struct Second {
    var start = 0.0, frames = 0, found = 0, ms = 0.0, ms3D = 0.0, n3D = 0
    var values: [Double] = []
    var last: BackProfile?
    var spine3D: Double?
  }

  /// One frame, from the capture queue: the primary engine's joints, the upright picture's shape
  /// and which way is up in it, how to turn it back for the preview, and the 3D skeleton when the
  /// primary engine is Apple's 3D. Returns at once; skipped while the last frame is still going.
  func offer(
    _ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, joints: [Joint: FoundJoint],
    width: Double, height: Double, up: Vec2, mirrored: Bool, back: Int, mirroredPreview: Bool,
    body3D: [String: SIMD3<Double>]?, at t: Double
  ) {
    let take: Bool = lock.withLock {
      guard _enabled, !_busy else { return false }
      _busy = true
      return true
    }
    guard take else { return }
    queue.async { [self] in
      defer { lock.withLock { _busy = false } }
      let start = CACurrentMediaTime()
      let mask = BackCurve.mask(pixels, orientation: orientation, joints: joints, segmenter: segmenter, person: request, instances: instances)
      let profile = mask.flatMap { BackCurve.profile(mask: $0, joints: joints, aspect: width / height, up: up) }
      let ms = (CACurrentMediaTime() - start) * 1000
      if second.start == 0 { second.start = t }
      second.frames += 1
      second.ms += ms
      if let profile {
        second.found += 1
        second.values.append(profile.value)
        second.last = profile
        tracker.add(profile.value)
      }
      // The 3D estimate: from the primary engine's skeleton each frame it has one, else Vision's
      // 3D request run here once a second (it costs about what segmentation does).
      if let body3D, let v = BackCurve.spine3D(body3D) {
        second.spine3D = v
      } else if body3D == nil, second.n3D == 0, profile != nil {
        let s3 = CACurrentMediaTime()
        second.spine3D = BackCurve.spine3D(in: pixels, orientation: orientation)
        second.ms3D += (CACurrentMediaTime() - s3) * 1000
        second.n3D += 1
      }
      onShown?(profile.map { shown($0, width: width, height: height, mirrored: mirrored, turns: back, mirroredPreview: mirroredPreview) })
      if t - second.start >= 1 { flush(at: t) }
    }
  }

  func reset() {
    queue.async { [self] in
      tracker.reset()
      second = Second()
    }
  }

  private func flush(at t: Double) {
    defer { second = Second(); second.start = t }
    var d: [String: Any] = [
      "frames": second.frames, "found": second.found, "ms": r3(second.ms / Double(max(second.frames, 1))),
      "segmenter": segmenter.rawValue,
      "shape": tracker.shape.rawValue, "cycles": tracker.cycles,
    ]
    var text = "no back"
    if let p = second.last, let smooth = tracker.smooth {
      let vs = second.values.sorted()
      d["value"] = r3(vs[vs.count / 2])
      d["smooth"] = r3(smooth)
      d["peak"] = r3(p.peak)
      d["peakAt"] = r3(p.peakAt)
      d["region"] = p.region
      d["profile"] = p.offsets.map(r3)
      d["tilt"] = Int(p.tilt.rounded())
      d["side"] = p.sideFrom
      d["backUp"] = r3(p.backUp)
      text = label(smooth, p.region)
    }
    if let s = second.spine3D { d["spine3D"] = r3(s); text += String(format: " · 3D %+.3f", s) }
    if second.n3D > 0 { d["ms3D"] = r3(second.ms3D / Double(second.n3D)) }
    log?("pose.back", text, json(d))
  }

  private func label(_ v: Double, _ region: String) -> String {
    let name = tracker.shape == .neutral ? "neutral" : tracker.shape.rawValue
    return String(format: "%@ %+.2f (%@ back)", name, v, region) + (tracker.cycles > 0 ? " · \(tracker.cycles) cycles" : "")
  }

  /// Into the preview's 0...1, the way Skeleton.onScreen turns the joints.
  private func shown(_ p: BackProfile, width: Double, height: Double, mirrored: Bool, turns: Int, mirroredPreview: Bool) -> BackCurveShown {
    let odd = turns % 2 == 1
    let (sw, sh) = odd ? (height, width) : (width, height)
    func at(_ v: Vec2) -> CGPoint {
      var d = Vec2(x: (mirrored ? 1 - v.x : v.x) * width - width / 2, y: v.y * height - height / 2)
      for _ in 0..<(turns % 4) { d = Vec2(x: -d.y, y: d.x) }
      return CGPoint(x: (d.x + sw / 2) / sw, y: (d.y + sh / 2) / sh)
    }
    return BackCurveShown(
      edge: p.edge.map(at), offsets: p.offsets, lineFrom: at(p.lineFrom), lineTo: at(p.lineTo), aspect: sw / sh,
      mirroredPreview: mirroredPreview, label: label(tracker.smooth ?? p.value, p.region), shape: tracker.shape)
  }

  private func r3(_ x: Double) -> Double { (x * 1000).rounded() / 1000 }
}
