import Foundation

// Checks for PoseMath.swift over made-up poses. Run with ios/PoseChecks/run.sh.
// Units: the torso is 50 long in most poses here, so one unit is one cm.

var failures = 0
func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
  print(ok ? "ok   \(name)" : "FAIL \(name) \(detail())")
  if !ok { failures += 1 }
}
func near(_ a: Double?, _ b: Double, _ tol: Double = 1.5) -> Bool { a.map { abs($0 - b) <= tol } ?? false }
let up = Vec2(x: 0, y: 1)
func v(_ x: Double, _ y: Double) -> Vec2 { Vec2(x: x, y: y) }

// Facing the camera. Their left is on the picture's right (an unmirrored front camera).
func standing(leanLeft deg: Double = 0) -> [Joint: Vec2] {
  let r = deg * .pi / 180
  let s = v(50 * sin(r), 100 + 50 * cos(r))
  let across = v(cos(r), -sin(r))
  return [
    .leftHip: v(15, 100), .rightHip: v(-15, 100), .leftKnee: v(15, 55), .rightKnee: v(-15, 55),
    .leftAnkle: v(15, 10), .rightAnkle: v(-15, 10),
    .leftShoulder: s + across * 20, .rightShoulder: s - across * 20,
    .leftElbow: s + across * 22 - v(0, 30), .rightElbow: s - across * 22 - v(0, 30),
    .leftWrist: s + across * 22 - v(0, 55), .rightWrist: s - across * 22 - v(0, 55),
    .neck: s + v(0, 5), .nose: s + v(0, 25),
  ]
}

do {
  let m = PoseMath.measure(PoseFrame(joints: standing(), up: up))
  check("standing: torso upright", near(m.torsoFromUpright, 0))
  check("standing: no lean", near(m.lean, 0))
  check("standing: knees straight", near(m.leftKnee, 180) && near(m.rightKnee, 180))
  check("standing: hips straight", near(m.leftHip, 180, 7), "\(m.leftHip ?? -1)")
  check("standing: body line straight", near(m.bodyLine, 180))
  check("standing: hips 90 above heels", near(m.hipsAboveHeelsCm, 90))
  check("standing: no hip line when upright", m.hipLineCm == nil)
  check("standing: arms down", (m.leftArm ?? 99) < 15, "\(m.leftArm ?? -1)")
  check("standing: sees everything", m.missing.isEmpty, "\(m.missing)")
}

do {
  let m = PoseMath.measure(PoseFrame(joints: standing(leanLeft: 28), up: up))
  check("side bend left: lean +28", near(m.lean, 28), "\(m.lean ?? -1)")
  let r = PoseMath.measure(PoseFrame(joints: standing(leanLeft: -20), up: up))
  check("side bend right: lean -20", near(r.lean, -20), "\(r.lean ?? -1)")
}

do {
  // The same lean seen with the phone on its side: everything turned a quarter, up too.
  let turned = standing(leanLeft: 28).mapValues { $0.turnedClockwise(1) }
  let m = PoseMath.measure(PoseFrame(joints: turned, up: up.turnedClockwise(1)))
  check("phone sideways: same lean", near(m.lean, 28), "\(m.lean ?? -1)")
  check("upright turns: up is left", PoseMath.uprightTurns(for: v(-1, 0.1)) == 1)
  check("upright turns: up is right", PoseMath.uprightTurns(for: v(1, 0)) == 3)
  check("upright turns: upside down", PoseMath.uprightTurns(for: v(0.2, -1)) == 2)
  check("turning up left by one is up", v(-1, 0).turnedClockwise(1) == up)
}

// High plank, side on: shoulders over wrists, ankles far to the right.
func plank(hipY: Double) -> [Joint: Vec2] {
  [
    .leftShoulder: v(0, 50), .leftElbow: v(0, 25), .leftWrist: v(0, 0),
    .leftHip: v(50, hipY), .leftKnee: v(100, 50 - (50 - hipY) * 0), .leftAnkle: v(150, 50),
    .neck: v(-5, 52), .nose: v(-20, 52),
  ]
}

do {
  let flat = PoseMath.measure(PoseFrame(joints: plank(hipY: 50), up: up))
  check("plank flat: hip line 0", near(flat.hipLineCm, 0))
  check("plank flat: torso lying", near(flat.torsoFromUpright, 90))
  check("plank flat: no lean side on", flat.lean == nil)
  check("plank flat: arms straight", near(flat.leftElbow, 180))
  let pike = PoseMath.measure(PoseFrame(joints: plank(hipY: 58), up: up))
  check("plank pike: hips above line", (pike.hipLineCm ?? 0) > 6, "\(pike.hipLineCm ?? -1)")
  let sag = PoseMath.measure(PoseFrame(joints: plank(hipY: 42), up: up))
  check("plank sag: hips below line", (sag.hipLineCm ?? 0) < -6, "\(sag.hipLineCm ?? -1)")
  check("plank sag: body line bent", (sag.bodyLine ?? 180) < 170)
  check("plank side on: misses the far side only", flat.missing == [], "\(flat.missing)")
}

do {
  // Child's pose, side on: shins on the floor, hips back over the heels, arms long in front.
  let j: [Joint: Vec2] = [
    .leftAnkle: v(0, 0), .leftKnee: v(40, 0), .leftHip: v(4, 12),
    .leftShoulder: v(52, 8), .leftElbow: v(80, 4), .leftWrist: v(105, 1),
    .neck: v(56, 8), .nose: v(62, 2),
  ]
  let m = PoseMath.measure(PoseFrame(joints: j, up: up))
  check("child's pose: hips about 12 above heels", near(m.hipsAboveHeelsCm, 12.5, 1), "\(m.hipsAboveHeelsCm ?? -1)")
  check("child's pose: arms long overhead", (m.leftArm ?? 0) > 160, "\(m.leftArm ?? -1)")
  check("child's pose: elbows straight", (m.leftElbow ?? 0) > 165, "\(m.leftElbow ?? -1)")
  check("child's pose: hips folded", (m.leftHip ?? 180) < 50, "\(m.leftHip ?? -1)")
}

do {
  // Cat-cow on all fours, side on: head lifts (cow) and drops (cat) against the back.
  // `nose`: where the nose points, which is `head` unless they look somewhere else.
  func allFours(head: Double, nose: Double? = nil) -> PoseMeasures {
    let r = head * .pi / 180, n = (nose ?? head) * .pi / 180
    let neck = v(50, 50)
    return PoseMath.measure(PoseFrame(joints: [
      .leftHip: v(0, 50), .leftKnee: v(0, 0), .leftShoulder: v(48, 50), .leftWrist: v(48, 0),
      .neck: neck, .leftEar: neck + v(cos(r), sin(r)) * 12, .nose: neck + v(cos(n), sin(n)) * 15,
    ], up: up))
  }
  check("cow: head lifted", near(allFours(head: 30).headLift, 30))
  check("cat: head dropped", near(allFours(head: -35).headLift, -35))
  // Side on, head lifted, looking down toward the phone on the floor: the nose drops, the ear doesn't.
  check("looking at the phone: still lifted", near(allFours(head: 20, nose: -30).headLift, 20), "\(allFours(head: 20, nose: -30).headLift ?? -999)")

  var t = RepTracker()
  var time = 0.0
  while time < 26 {  // six cycles, four seconds each
    t.update(allFours(head: 30 * sin(time * 2 * .pi / 4)), at: time)
    time += 1.0 / 15
  }
  let now = t.current(at: time)
  check("cat-cow: counts head swings", now?.signal == "headLift" && now?.count == 6, "\(String(describing: now))")
  while time < 40 {  // still in neutral
    t.update(allFours(head: 0), at: time)
    time += 1.0 / 15
  }
  check("cat-cow: stopping ends the set", t.current(at: time) == nil && t.lastSet?.count == 6, "\(String(describing: t.lastSet))")
}

do {
  // Seated side bends, alternating: lean counts as the movement.
  var t = RepTracker()
  var time = 0.0
  while time < 21 {
    let lean = 25 * sin(time * 2 * .pi / 5)
    t.update(PoseMath.measure(PoseFrame(joints: standing(leanLeft: lean), up: up)), at: time)
    time += 1.0 / 15
  }
  let now = t.current(at: time)
  check("side bends: counted as lean", now?.signal == "lean" && now?.count == 4, "\(String(describing: now))")
  while time < 35 {
    t.update(PoseMath.measure(PoseFrame(joints: standing(), up: up)), at: time)
    time += 1.0 / 15
  }
  check("side bends: the set is the lean's", t.lastSet?.signal == "lean" && t.lastSet?.count == 4, "\(String(describing: t.lastSet))")
}

do {
  // Holding still with jitter counts nothing.
  var c = RepCounter(minRange: 15)
  var g = SystemRandomNumberGenerator()
  for i in 0..<600 { c.add(120 + Double.random(in: -4...4, using: &g), at: Double(i) / 15) }
  check("still with jitter: no reps", c.count == 0, "\(c.count)")
}

do {
  // One bad frame in a second doesn't move the median.
  var frames = Array(repeating: PoseMeasures(lean: 20), count: 9)
  frames.append(PoseMeasures(lean: 80))
  check("median ignores one bad frame", PoseMath.median(frames)?.lean == 20)
}

repChecks()
await motionChecks()

print(failures == 0 ? "All pose checks passed." : "\(failures) pose checks failed.")
exit(failures == 0 ? 0 : 1)
