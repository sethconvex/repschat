import Foundation
import QuartzCore

// Measuring the pose engines against each other: how long each takes per frame, how many joints
// it finds, and (comparing) how far its joints are from Vision's on the same frame. Logged to
// AudioLog (convex audioLog table) as pose.engine, pose.stats and pose.compare. Numbers only.

/// The joints every engine can find: neck and root are left out, since COCO and MediaPipe only
/// have them as the midpoint of the shoulders and hips.
let coreJoints: [Joint] = Joint.allCases.filter { $0 != .neck && $0 != .root }

/// One engine on one frame.
struct EngineResult {
  var kind: PoseEngineKind
  var ms: Double
  /// The joints found with good confidence (PoseKeypoints.confident), 0...1 of the upright picture.
  var good: [Joint: FoundJoint]
  /// The 3D skeleton in meters, from the engines that have one (Vision 3D).
  var body3D: Body3D? = nil
  var coreCount: Int { coreJoints.filter { good[$0] != nil }.count }
}

/// What the camera stage shows per engine while comparing.
struct EngineView: Equatable, Identifiable {
  var kind: PoseEngineKind
  var skeleton: Skeleton?
  var ms: Double
  var joints: Int
  var id: String { kind.rawValue }
}

/// How the upright picture an engine saw maps onto PoseMath's units and the preview.
struct FrameGeometry {
  var width: Double
  var height: Double
  var mirrored: Bool
  /// Quarter turns from the upright picture back to the preview (Skeleton.onScreen).
  var back: Int
  var mirroredPreview: Bool

  func joints(_ good: [Joint: FoundJoint]) -> [Joint: Vec2] {
    PoseKeypoints.frame(good, width: width, height: height, mirrored: mirrored)
  }

  func skeleton(_ good: [Joint: FoundJoint]) -> Skeleton? {
    let j = joints(good)
    return j.count >= 4 ? Skeleton.onScreen(j, width: width, height: height, turns: back, mirroredPreview: mirroredPreview) : nil
  }
}

/// Each engine's ms per frame, frames per second and joints found, between reports. Engines
/// running side by side add from their own queues.
final class EngineMeters: @unchecked Sendable {
  private struct Tally { var frames = 0, ms = 0.0, maxMs = 0.0, joints = 0, seen = 0 }
  private let lock = NSLock()
  private var tallies: [PoseEngineKind: Tally] = [:]
  private var since = CACurrentMediaTime()

  func add(_ r: EngineResult) {
    lock.withLock {
      var t = tallies[r.kind] ?? Tally()
      t.frames += 1
      t.ms += r.ms
      t.maxMs = max(t.maxMs, r.ms)
      t.joints += r.coreCount
      if r.coreCount >= 4 { t.seen += 1 }
      tallies[r.kind] = t
    }
  }

  var elapsed: Double { lock.withLock { CACurrentMediaTime() - since } }

  /// One line per engine since the last report: (engine, average ms, detail JSON).
  func report(primary: PoseEngineKind, comparing: Bool, camera: String) -> [(PoseEngineKind, Double, String)] {
    lock.withLock {
      let now = CACurrentMediaTime(), secs = max(now - since, 0.001)
      defer { tallies = [:]; since = now }
      return PoseEngineKind.allCases.compactMap { k in
        guard let t = tallies[k], t.frames > 0 else { return nil }
        let n = Double(t.frames)
        let detail = json([
          "engine": k.rawValue, "primary": k == primary, "compare": comparing, "camera": camera,
          "ms": round1(t.ms / n), "maxMs": round1(t.maxMs), "fps": round1(n / secs),
          "joints": round1(Double(t.joints) / n), "of": coreJoints.count, "seen": round1(Double(t.seen) / n),
          "frames": t.frames, "seconds": round1(secs),
        ])
        return (k, t.ms / n, detail)
      }
    }
  }
}

/// Puts each compared frame's results together once every engine has returned, for the overlay,
/// and sums them up for pose.compare.
final class PoseComparison: @unchecked Sendable {
  private struct Pending {
    var geometry: FrameGeometry
    var t = 0.0
    var up = Vec2(x: 0, y: 1)
    var primary = PoseEngineKind.vision
    var results: [PoseEngineKind: EngineResult] = [:]
  }
  private struct Sum { var frames = 0, ms = 0.0, joints = 0, dist = 0.0, distFrames = 0, common = 0 }
  private let lock = NSLock()
  private var kinds: [PoseEngineKind] = []
  private var pending: [Int: Pending] = [:]
  private var sums: [PoseEngineKind: Sum] = [:]
  private var frames = 0
  /// Each finished frame's measures per engine, for the rep analyzer's engine agreement. Taken
  /// by the capture queue (takeAgreements).
  private var agreements: [AgreementFrame] = []

  func reset(_ kinds: [PoseEngineKind]) {
    lock.withLock {
      self.kinds = PoseEngineKind.allCases.filter(kinds.contains)
      pending = [:]
      sums = [:]
      frames = 0
    }
  }

  func begin(_ id: Int, _ geometry: FrameGeometry, t: Double, up: Vec2, primary: PoseEngineKind) {
    lock.withLock {
      pending[id] = Pending(geometry: geometry, t: t, up: up, primary: primary)
      pending = pending.filter { $0.key > id - 60 }
    }
  }

  /// The frame's views once all engines are in, nil until then.
  func add(_ id: Int, _ r: EngineResult) -> [EngineView]? {
    lock.withLock {
      guard var p = pending[id], kinds.contains(r.kind) else { return nil }
      p.results[r.kind] = r
      guard p.results.count == kinds.count else { pending[id] = p; return nil }
      pending[id] = nil
      tally(p.results)
      var measures: [String: PoseMeasures] = [:]
      for (k, r) in p.results {
        let j = p.geometry.joints(r.good)
        if j.count >= 4 { measures[k.rawValue] = PoseMath.measure(PoseFrame(joints: j, up: p.up)) }
      }
      agreements.append(AgreementFrame(t: p.t, primary: p.primary.rawValue, measures: measures))
      if agreements.count > 300 { agreements.removeFirst(agreements.count - 300) }
      return kinds.compactMap { k in
        p.results[k].map { EngineView(kind: k, skeleton: p.geometry.skeleton($0.good), ms: $0.ms, joints: $0.coreCount) }
      }
    }
  }

  func takeAgreements() -> [AgreementFrame] {
    lock.withLock {
      defer { agreements = [] }
      return agreements
    }
  }

  /// The joints all engines found, and each engine's mean distance from Vision's on them, in
  /// 0...1 of the upright picture.
  private func tally(_ results: [PoseEngineKind: EngineResult]) {
    frames += 1
    let common = coreJoints.filter { j in results.values.allSatisfy { $0.good[j] != nil } }
    let vision = results[.vision]
    for (k, r) in results {
      var s = sums[k] ?? Sum()
      s.frames += 1
      s.ms += r.ms
      s.joints += r.coreCount
      if let vision, k != .vision, !common.isEmpty {
        let d = common.reduce(0.0) { acc, j in
          let a = r.good[j]!, b = vision.good[j]!
          return acc + ((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)).squareRoot()
        }
        s.dist += d / Double(common.count)
        s.distFrames += 1
        s.common += common.count
      }
      sums[k] = s
    }
  }

  /// The comparisons since the last call, as (text, detail JSON); nil when none finished.
  func flush() -> (String, String)? {
    lock.withLock {
      defer { sums = [:]; frames = 0 }
      guard frames > 0 else { return nil }
      var engines: [String: Any] = [:]
      var parts: [String] = []
      for k in kinds {
        guard let s = sums[k], s.frames > 0 else { continue }
        let n = Double(s.frames)
        var e: [String: Any] = ["ms": round1(s.ms / n), "joints": round1(Double(s.joints) / n)]
        var part = String(format: "%@ %.0fms %.1fj", k.rawValue, s.ms / n, Double(s.joints) / n)
        if s.distFrames > 0 {
          let d = s.dist / Double(s.distFrames)
          e["distToVision"] = (d * 1000).rounded() / 1000
          e["commonJoints"] = round1(Double(s.common) / Double(s.distFrames))
          part += String(format: " d%.3f", d)
        }
        engines[k.rawValue] = e
        parts.append(part)
      }
      return (parts.joined(separator: " | "), json(["frames": frames, "engines": engines]))
    }
  }
}

private func round1(_ x: Double) -> Double { (x * 10).rounded() / 10 }

func json(_ o: [String: Any]) -> String {
  (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
}
