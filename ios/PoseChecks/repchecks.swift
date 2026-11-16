import Foundation

// Checks for RepMath.swift over made-up squats, run from main.swift (ios/PoseChecks/run.sh).
// A squat seen side on: ankles fixed, shins 45 and thighs 45 long, torso 50 (so one torso length
// is 50 units). Each rep: a pause at the top, the way down, a beat at the bottom, the way up.

struct SquatRep {
  var bottomKnee = 90.0
  /// Left knee's bottom minus the right's: + means the left goes less deep.
  var leftLess = 0.0
  var down = 1.5
  var up = 1.0
  var pause = 0.6
  /// Extra forward lean of the torso at the bottom, degrees.
  var lean = 0.0
}

/// The joints of a side-on squat at knee angle `knee` (180 standing), torso leaning `lean` extra.
func squatJoints(knee: Double, leftKnee: Double? = nil, lean: Double = 0) -> [Joint: Vec2] {
  func leg(_ k: Double, dx: Double) -> (ankle: Vec2, knee: Vec2, hip: Vec2) {
    let bend = (180 - k) * .pi / 180
    let shin = bend * 0.45  // shin forward of vertical
    let ankle = Vec2(x: dx, y: 10)
    let kneeP = ankle + Vec2(x: sin(shin), y: cos(shin)) * 45
    let thigh = shin - bend  // the thigh tilts back by the knee's bend
    let hip = kneeP + Vec2(x: sin(thigh), y: cos(thigh)) * 45
    return (ankle, kneeP, hip)
  }
  let r = leg(knee, dx: -2), l = leg(leftKnee ?? knee, dx: 2)
  let hips = (r.hip + l.hip) * 0.5
  let tilt = ((180 - knee) * 0.35 + lean) * .pi / 180
  let shoulders = hips + Vec2(x: sin(tilt), y: cos(tilt)) * 50
  return [
    .leftAnkle: l.ankle, .rightAnkle: r.ankle, .leftKnee: l.knee, .rightKnee: r.knee,
    .leftHip: l.hip, .rightHip: r.hip, .leftShoulder: shoulders + Vec2(x: 1, y: 0), .rightShoulder: shoulders - Vec2(x: 1, y: 0),
    .leftElbow: shoulders + Vec2(x: 10, y: -25), .rightElbow: shoulders + Vec2(x: 8, y: -25),
    .leftWrist: shoulders + Vec2(x: 30, y: -20), .rightWrist: shoulders + Vec2(x: 28, y: -20),
    .neck: shoulders + Vec2(x: 0, y: 5), .nose: shoulders + Vec2(x: 6, y: 22),
  ]
}

/// One frame of a set: the joints, and how far through which rep.
struct SquatFrame {
  var t: Double
  var joints: [Joint: Vec2]
  var rep: Int?
  var phase: String
}

/// A set of reps at 15 frames a second, then `restAfter` seconds standing. `jitter` is the spread
/// of the noise on every joint, in units (a torso is 50).
func squatSet(_ reps: [SquatRep], start: Double = 0, restAfter: Double = 12, jitter: Double = 0, seed: UInt64 = 1, fps: Double = 15) -> [SquatFrame] {
  var rng = SeededRandom(seed)
  var out: [SquatFrame] = []
  var t = start
  let dt = 1 / fps
  func emit(_ knee: Double, _ leftLess: Double, _ lean: Double, _ rep: Int?, _ phase: String) {
    var j = squatJoints(knee: knee, leftKnee: knee + leftLess, lean: lean)
    if jitter > 0 { for k in j.keys { j[k] = j[k]! + Vec2(x: rng.gauss() * jitter, y: rng.gauss() * jitter) } }
    out.append(SquatFrame(t: t, joints: j, rep: rep, phase: phase))
    t += dt
  }
  // Standing a moment first.
  for _ in 0..<Int(1.5 * fps) { emit(180, 0, 0, nil, "top") }
  for (i, r) in reps.enumerated() {
    for _ in 0..<Int(r.pause * fps) { emit(180, 0, 0, nil, "top") }
    let n = Int(r.down * fps)
    for k in 0..<n {
      let u = (1 - cos(.pi * Double(k) / Double(n))) / 2
      emit(180 - (180 - r.bottomKnee) * u, r.leftLess * u, r.lean * u, i + 1, "down")
    }
    for _ in 0..<2 { emit(r.bottomKnee, r.leftLess, r.lean, i + 1, "bottom") }
    let m = Int(r.up * fps)
    for k in 0...m {
      let u = (1 - cos(.pi * Double(k) / Double(m))) / 2
      emit(r.bottomKnee + (180 - r.bottomKnee) * u, r.leftLess * (1 - u), r.lean * (1 - u), i + 1, "up")
    }
  }
  for _ in 0..<Int(restAfter * fps) { emit(180, 0, 0, nil, "top") }
  return out
}

struct SeededRandom {
  var state: UInt64
  init(_ seed: UInt64) { state = seed &* 6364136223846793005 &+ 1442695040888963407 }
  mutating func next() -> Double {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return Double(state >> 11) / Double(1 << 53)
  }
  mutating func gauss() -> Double { (-2 * log(max(next(), 1e-12))).squareRoot() * cos(2 * .pi * next()) }
}

func frame(_ f: SquatFrame) -> RepFrame {
  RepFrame(t: f.t, measures: PoseMath.measure(PoseFrame(joints: f.joints, up: Vec2(x: 0, y: 1))), joints: f.joints, up: Vec2(x: 0, y: 1))
}

/// Runs frames through the pipeline; the sets that ended, and per frame whether it said mid-rep.
func run(_ frames: [SquatFrame], pipeline: inout RepPipeline, rival: ((SquatFrame) -> [Joint: Vec2]?)? = nil) -> (sets: [RepPipeline.FinishedReps], mid: [(SquatFrame, Bool, Bool)]) {
  var sets: [RepPipeline.FinishedReps] = []
  var mid: [(SquatFrame, Bool, Bool)] = []
  for f in frames {
    let rf = frame(f)
    if let rival {
      var ms = ["vision": rf.measures]
      if let j = rival(f) { ms["yolo"] = PoseMath.measure(PoseFrame(joints: j, up: Vec2(x: 0, y: 1))) }
      pipeline.addAgreement(AgreementFrame(t: f.t, primary: "vision", measures: ms))
    }
    if let s = pipeline.add(rf) { sets.append(s) }
    mid.append((f, pipeline.midRep, pipeline.still))
  }
  return (sets, mid)
}

func repChecks() {
  do {
    // Five clean reps, 1.5 s down and 1.0 s up, to 90°.
    var p = RepPipeline()
    let (sets, mid) = run(squatSet(Array(repeating: SquatRep(), count: 5)), pipeline: &p)
    check("squat: one set", sets.count == 1, "\(sets.count)")
    let reps = sets.first?.reps ?? []
    check("squat: five reps", reps.count == 5, "\(reps.count) on \(sets.first?.signal ?? "-")")
    check("squat: numbered from 1", reps.map(\.index) == [1, 2, 3, 4, 5], "\(reps.map(\.index))")
    check("squat: moving point is the hips or shoulders", reps.allSatisfy { $0.movingPoint == "hips" || $0.movingPoint == "shoulders" }, "\(reps.map(\.movingPoint))")
    // The thresholds clip about a fifth off each phase (10% of the range at each end of a cosine).
    check("squat: lowering about 1.5 s", reps.allSatisfy { $0.eccentricSec > 1.0 && $0.eccentricSec < 1.7 }, "\(reps.map(\.eccentricSec))")
    check("squat: lifting about 1.0 s", reps.allSatisfy { $0.concentricSec > 0.6 && $0.concentricSec < 1.2 }, "\(reps.map(\.concentricSec))")
    check("squat: lowering slower than lifting", reps.allSatisfy { $0.eccentricSec > $0.concentricSec * 1.2 })
    // The hips drop about a torso length at 90° knees.
    check("squat: depth in torso lengths", reps.allSatisfy { $0.depth > 0.4 && $0.depth < 1.5 }, "\(reps.map(\.depth))")
    check("squat: same depth each rep", (reps.map(\.depth).max() ?? 0) - (reps.map(\.depth).min() ?? 0) < 0.05, "\(reps.map(\.depth))")
    check("squat: no asymmetry", reps.allSatisfy { ($0.asymmetry ?? 1) < 0.05 }, "\(reps.map { $0.asymmetry ?? -1 })")
    check("squat: no doubts", reps.allSatisfy(\.doubts.isEmpty), "\(reps.map(\.doubts))")
    check("squat: rep 1 has no drift, later ones near 0", reps.first?.drift == nil && reps.dropFirst().allSatisfy { ($0.drift ?? [:]).values.allSatisfy { abs($0) < 3 } }, "\(reps.map { $0.drift ?? [:] })")
    check("squat: no engine agreement without compare", reps.allSatisfy { $0.engineAgreement == nil })
    // Live: mid-rep during the way down and up of reps 2-5 (rep 1 has no lead yet), not at the top.
    let later = mid.filter { ($0.0.rep ?? 0) >= 2 }
    let moving = later.filter { $0.0.phase == "down" || $0.0.phase == "up" || $0.0.phase == "bottom" }
    let midShare = Double(moving.filter(\.1).count) / Double(max(1, moving.count))
    check("live: mid-rep most of the way down and up", midShare > 0.6, "\(midShare)")
    let tops = mid.filter { $0.0.phase == "top" && $0.0.t > 4 }
    let falseMid = Double(tops.filter(\.1).count) / Double(max(1, tops.count))
    check("live: not mid-rep at the top", falseMid < 0.15, "\(falseMid)")
    let stillTop = mid.filter { $0.0.phase == "top" && $0.0.t > 20 }
    check("live: still while standing after the set", stillTop.allSatisfy(\.2), "\(stillTop.filter { !$0.2 }.count) not still")
    check("live: never both mid-rep and still on the way down", later.filter { $0.0.phase == "down" && $0.1 && $0.2 }.count < 2)
  }

  do {
    // Slowing down: the lift goes 0.8 s to 1.6 s. Velocity falls with it.
    var p = RepPipeline()
    let set = (0..<6).map { SquatRep(up: 0.8 + 0.16 * Double($0)) }
    let reps = run(squatSet(set), pipeline: &p).sets.first?.reps ?? []
    let v = reps.map(\.meanConcentricVelocity)
    check("fatigue: six reps", reps.count == 6, "\(reps.count)")
    check("fatigue: velocity falls rep to rep", zip(v.dropFirst(), v).allSatisfy { $0 < $1 * 1.02 }, "\(v)")
    check("fatigue: last rep at least 35% slower", (v.last ?? 1) < 0.65 * (v.first ?? 0), "\(v)")
  }

  do {
    // A half rep in the middle: the counter doesn't count it, and the rep after it is in doubt.
    var p = RepPipeline()
    var set = Array(repeating: SquatRep(), count: 5)
    set[2].bottomKnee = 150
    let reps = run(squatSet(set), pipeline: &p).sets.first?.reps ?? []
    check("half rep: not counted", reps.count == 4, "\(reps.count)")
    check("half rep: the next rep has swingBefore, others clean", reps.map { $0.doubts.contains("swingBefore") } == [false, false, true, false], "\(reps.map(\.doubts))")
  }

  do {
    // Left knee goes 20° less deep: its range is 70 against the right's 90.
    var p = RepPipeline()
    let reps = run(squatSet(Array(repeating: SquatRep(leftLess: 20), count: 4)), pipeline: &p).sets.first?.reps ?? []
    check("asymmetry: about 0.22", reps.count == 4 && reps.allSatisfy { abs(($0.asymmetry ?? 0) - 20.0 / 90) < 0.05 }, "\(reps.map { $0.asymmetry ?? -1 })")
  }

  do {
    // Leaning further forward each rep: the torso's drift at the bottom grows.
    var p = RepPipeline()
    let set = (0..<5).map { SquatRep(lean: 4 * Double($0)) }
    let reps = run(squatSet(set), pipeline: &p).sets.first?.reps ?? []
    let d = reps.compactMap { $0.drift?["torsoFromUpright"] }
    check("drift: torso drift grows to about 16°", d.count == 4 && abs((d.last ?? 0) - 16) < 3 && zip(d.dropFirst(), d).allSatisfy { $0 > $1 }, "\(d)")
  }

  do {
    // Noisy joints (a torso is 50; 1.0 is about what Vision jitters) still count right.
    var p = RepPipeline()
    let reps = run(squatSet(Array(repeating: SquatRep(), count: 6), jitter: 1.0, seed: 7), pipeline: &p).sets.first?.reps ?? []
    check("jitter: six reps", reps.count == 6, "\(reps.count)")
    check("jitter: phases still close", reps.allSatisfy { $0.eccentricSec > 0.9 && $0.eccentricSec < 1.9 && $0.concentricSec > 0.5 && $0.concentricSec < 1.4 }, "\(reps.map { ($0.eccentricSec, $0.concentricSec) })")
  }

  do {
    // Compare: a second engine that sees the same body agrees; one that sees only half the depth
    // on rep 3 doesn't, and that rep is in doubt.
    var p = RepPipeline()
    let frames = squatSet(Array(repeating: SquatRep(), count: 4))
    let reps = run(frames, pipeline: &p, rival: { f in
      guard f.rep == 3 else { return f.joints }
      let knee = PoseMath.measure(PoseFrame(joints: f.joints, up: Vec2(x: 0, y: 1))).leftKnee ?? 180
      return squatJoints(knee: 180 - (180 - knee) / 2)
    }).sets.first?.reps ?? []
    check("compare: four reps", reps.count == 4, "\(reps.count)")
    let a = reps.map { $0.engineAgreement ?? -1 }
    check("compare: agreeing reps near 1", [0, 1, 3].allSatisfy { $0 < a.count && a[$0] > 0.9 }, "\(a)")
    check("compare: rep 3 low and in doubt", a.count == 4 && a[2] < 0.6 && reps[2].doubts.contains("enginesDisagree"), "\(a) \(reps.map(\.doubts))")
  }

  do {
    // The person lost for half a second at the bottom of rep 2.
    var p = RepPipeline()
    var frames = squatSet(Array(repeating: SquatRep(), count: 4))
    if let i = frames.firstIndex(where: { $0.rep == 2 && $0.phase == "bottom" }) { frames.removeSubrange(max(0, i - 5)...(i + 3)) }
    let reps = run(frames, pipeline: &p).sets.first?.reps ?? []
    check("gap: rep 2 in doubt", reps.count == 4 && reps[1].doubts.contains("trackingGaps") && reps[0].doubts.isEmpty, "\(reps.map(\.doubts))")
  }

  do {
    // Two sets with a rest between: the second set's rep 1 is followed live (the last set's lead).
    var p = RepPipeline()
    let first = squatSet(Array(repeating: SquatRep(), count: 3), restAfter: 15)
    let second = squatSet(Array(repeating: SquatRep(), count: 3), start: (first.last?.t ?? 0) + 1 / 15)
    let (sets, mid) = run(first + second, pipeline: &p)
    check("two sets", sets.count == 2 && sets.allSatisfy { $0.reps.count == 3 }, "\(sets.map(\.reps.count))")
    let rep1 = mid.filter { $0.0.t > (first.last?.t ?? 0) && $0.0.rep == 1 && $0.0.phase != "top" }
    check("set 2 rep 1 followed live", Double(rep1.filter(\.1).count) / Double(max(1, rep1.count)) > 0.6)
  }

  do {
    // The camera stopping mid-set sends what it has.
    var p = RepPipeline()
    let frames = squatSet(Array(repeating: SquatRep(), count: 4), restAfter: 1)
    _ = run(frames, pipeline: &p)
    let flushed = p.flush(at: (frames.last?.t ?? 0) + 0.1)
    check("stop: flushes the set under way", flushed?.reps.count == 4, "\(flushed?.reps.count ?? -1)")
  }

  do {
    // Ghost: the best rep is the deepest with a decent lift, and replays from the hips.
    var p = RepPipeline()
    var set = Array(repeating: SquatRep(bottomKnee: 100), count: 5)
    set[1].bottomKnee = 85  // deepest, normal speed
    set[3].bottomKnee = 75
    set[3].up = 3.0  // deeper still, but a grinder
    let reps = run(squatSet(set), pipeline: &p).sets.first?.reps ?? []
    let best = GhostRep.best(of: reps)
    check("ghost: best is rep 2 (deepest that wasn't a grind)", best?.index == 2, "\(best?.index ?? -1) depths \(reps.map(\.depth)) v \(reps.map(\.meanConcentricVelocity))")
    if let best, let g = GhostRep(best, savedAt: 0) {
      let start = best.frames[0]
      let anchor = GhostRep.anchor(start)!
      let torso = RepMath.median(best.frames.compactMap(RepMath.torso))!
      let at0 = g.joints(at: 0, anchor: anchor, torso: torso)
      check("ghost: frame 0 lies on the rep's first frame", at0[.leftKnee].map { ($0 - start.joints[.leftKnee]!).length < 0.2 } ?? false)
      // Laid on a body twice as big somewhere else, the hips land on the new anchor.
      let moved = g.joints(at: 0, anchor: Vec2(x: 300, y: 300), torso: torso * 2)
      let hips = PoseMath.mid(PoseFrame(joints: moved, up: Vec2(x: 0, y: 1)), .leftHip, .rightHip)
      check("ghost: anchored and scaled", hips.map { ($0 - Vec2(x: 300, y: 300)).length < 0.5 } ?? false, "\(String(describing: hips))")
      let end = g.joints(at: 99, anchor: anchor, torso: torso)
      check("ghost: holds its last frame past the end", end[.leftKnee].map { ($0 - best.frames.last!.joints[.leftKnee]!).length < 0.2 } ?? false)
      check("ghost: knows which way it faced", g.facing == 1, "\(String(describing: g.facing))")
      let turned = g.joints(at: 0.5, anchor: anchor, torso: torso, liveFacing: -1)
      let same = g.joints(at: 0.5, anchor: anchor, torso: torso, liveFacing: 1)
      check("ghost: turned to face the other way", turned[.nose].map { abs(($0.x - anchor.x) + (same[.nose]!.x - anchor.x)) < 0.2 } ?? false)
      let data = try? JSONEncoder().encode(g)
      check("ghost: small enough to keep", (data?.count ?? 0) < 30_000, "\(data?.count ?? 0) bytes")
      check("ghost: round-trips", data.flatMap { try? JSONDecoder().decode(GhostRep.self, from: $0) }?.frames.count == g.frames.count)
      var deeper = best
      deeper.depth += 0.1
      check("ghost: beaten by a deeper rep", g.beaten(by: deeper) && !g.beaten(by: best))
    }
  }

  do {
    // Standing still with jitter: no reps, never mid-rep.
    var p = RepPipeline()
    let (sets, mid) = run(squatSet([], restAfter: 30, jitter: 1.0, seed: 3), pipeline: &p)
    check("still: no sets, never mid-rep", sets.isEmpty && !mid.contains { $0.1 })
  }
}
