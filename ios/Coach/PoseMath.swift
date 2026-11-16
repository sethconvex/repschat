import Foundation

// The geometry of a body pose, as pure functions over 2D joint points. No camera or Vision
// here, so it can be checked anywhere: `ios/PoseChecks/run.sh` compiles this file with a few
// checks and runs them on the Mac.

struct Vec2: Equatable {
  var x: Double
  var y: Double

  static func + (a: Vec2, b: Vec2) -> Vec2 { Vec2(x: a.x + b.x, y: a.y + b.y) }
  static func - (a: Vec2, b: Vec2) -> Vec2 { Vec2(x: a.x - b.x, y: a.y - b.y) }
  static func * (a: Vec2, k: Double) -> Vec2 { Vec2(x: a.x * k, y: a.y * k) }
  static prefix func - (a: Vec2) -> Vec2 { Vec2(x: -a.x, y: -a.y) }

  var length: Double { (x * x + y * y).squareRoot() }
  var unit: Vec2 { length > 0 ? self * (1 / length) : self }
  func dot(_ b: Vec2) -> Double { x * b.x + y * b.y }
  /// A quarter turn counterclockwise (y points up).
  var perpendicular: Vec2 { Vec2(x: -y, y: x) }
  /// Quarter turns clockwise (y points up).
  func turnedClockwise(_ turns: Int) -> Vec2 {
    var v = self
    for _ in 0..<((turns % 4 + 4) % 4) { v = Vec2(x: v.y, y: -v.x) }
    return v
  }
}

/// The joints the measures use, named from the person's own side (their left, not the picture's).
enum Joint: String, CaseIterable {
  case nose, neck, root
  /// Where the head is held: unlike the nose, an ear doesn't swing toward the camera when they look at it.
  case leftEar, rightEar
  case leftShoulder, rightShoulder, leftElbow, rightElbow, leftWrist, rightWrist
  case leftHip, rightHip, leftKnee, rightKnee, leftAnkle, rightAnkle

  /// The same joint on the other side: in a mirrored picture, the person's left looks like a right.
  var otherSide: Joint {
    let r = rawValue
    if r.hasPrefix("left") { return Joint(rawValue: "right" + r.dropFirst(4))! }
    if r.hasPrefix("right") { return Joint(rawValue: "left" + r.dropFirst(5))! }
    return self
  }
}

/// One frame: joint positions in units that are the same size across and up (not the 0...1
/// image fractions, which stretch with the picture's shape), and which way is up in that frame.
struct PoseFrame {
  var joints: [Joint: Vec2]
  var up: Vec2
}

/// What the camera measured. Angles in degrees, distances in cm. Nil when the joints it needs
/// aren't visible or the posture makes it meaningless.
struct PoseMeasures: Equatable {
  /// Torso (hips to shoulders) from upright: 0 standing or sitting tall, 90 lying flat, more with the head below the hips.
  var torsoFromUpright: Double?
  /// Sideways lean, + toward their left. Only when roughly upright and facing the camera.
  var lean: Double?
  /// Shoulder-hip-ankle angle. 180 is a straight line.
  var bodyLine: Double?
  /// How far the hips are from the shoulder-to-ankle line, + above it. Only when that line is closer to flat than upright.
  var hipLineCm: Double?
  /// Hips above the heels (ankles), and the straight distance between them.
  var hipsAboveHeelsCm: Double?
  var hipsToHeelsCm: Double?
  /// Shoulder line against hip line: twist or tilt of the upper body over the hips.
  var shoulderTwist: Double?
  /// Head against the line of the back, + lifted, - dropped. Only when the back is closer to flat than upright.
  var headLift: Double?
  var leftElbow: Double?, rightElbow: Double?
  var leftKnee: Double?, rightKnee: Double?
  /// Shoulder-hip-knee. 180 standing straight, 90 sitting, smaller folded forward.
  var leftHip: Double?, rightHip: Double?
  /// Arm from the side of the body: 0 hanging down, 90 straight out, 180 overhead.
  var leftArm: Double?, rightArm: Double?
  /// Body parts it can't see.
  var missing: [String] = []

  /// Every measure by the name the backend uses (convex/poseShape.ts).
  var fields: [(String, Double?)] {
    [
      ("torsoFromUpright", torsoFromUpright), ("lean", lean), ("bodyLine", bodyLine),
      ("hipLineCm", hipLineCm), ("hipsAboveHeelsCm", hipsAboveHeelsCm), ("hipsToHeelsCm", hipsToHeelsCm),
      ("shoulderTwist", shoulderTwist), ("headLift", headLift),
      ("leftElbow", leftElbow), ("rightElbow", rightElbow), ("leftKnee", leftKnee), ("rightKnee", rightKnee),
      ("leftHip", leftHip), ("rightHip", rightHip), ("leftArm", leftArm), ("rightArm", rightArm),
    ]
  }
}

enum PoseMath {
  /// Distances are scaled from the torso, taken as this long (shoulders to hips on an adult).
  /// Rough, so the backend calls the cm figures estimates.
  static let torsoCm = 50.0

  /// Angle between two directions, 0...180.
  static func between(_ u: Vec2, _ v: Vec2) -> Double? {
    let d = u.length * v.length
    guard d > 0 else { return nil }
    return acos(max(-1, min(1, u.dot(v) / d))) * 180 / .pi
  }

  /// The angle at b in a-b-c, 0...180.
  static func angle(_ a: Vec2?, _ b: Vec2?, _ c: Vec2?) -> Double? {
    guard let a, let b, let c else { return nil }
    return between(a - b, c - b)
  }

  /// Between a left and right joint; just the one that's visible if only one is (side on, the
  /// two nearly overlap anyway).
  static func mid(_ f: PoseFrame, _ l: Joint, _ r: Joint) -> Vec2? {
    switch (f.joints[l], f.joints[r]) {
    case let (a?, b?): return (a + b) * 0.5
    case let (a?, nil): return a
    case let (nil, b?): return b
    default: return nil
    }
  }

  /// The unit direction square to `line` on the side that points up.
  static func upwardNormal(_ line: Vec2, _ up: Vec2) -> Vec2 {
    let n = line.perpendicular.unit
    return n.dot(up) >= 0 ? n : -n
  }

  static func measure(_ f: PoseFrame) -> PoseMeasures {
    let j = f.joints
    let up = f.up.unit
    var m = PoseMeasures()
    let shoulders = mid(f, .leftShoulder, .rightShoulder) ?? j[.neck]
    let hips = mid(f, .leftHip, .rightHip) ?? j[.root]
    let ankles = mid(f, .leftAnkle, .rightAnkle)

    var cm: Double?
    if let s = shoulders, let h = hips {
      let torso = s - h
      if torso.length > 0 {
        cm = torsoCm / torso.length
        let fromUp = between(torso, up)
        m.torsoFromUpright = fromUp
        // Their own left, from the hips (or shoulders) across. Too narrow means side on.
        let across = [(j[.leftHip], j[.rightHip]), (j[.leftShoulder], j[.rightShoulder])]
          .compactMap { l, r in l.flatMap { l in r.map { l - $0 } } }
          .first { $0.length > 0.25 * torso.length }
        if let fromUp, fromUp < 60, let across {
          m.lean = torso.dot(across) >= 0 ? fromUp : -fromUp
        }
        if let ls = j[.leftShoulder], let rs = j[.rightShoulder], let lh = j[.leftHip], let rh = j[.rightHip] {
          let sl = ls - rs, hl = lh - rh
          if sl.length > 0.25 * torso.length, hl.length > 0.25 * torso.length { m.shoulderTwist = between(sl, hl) }
        }
      }
    }

    if let s = shoulders, let h = hips, let a = ankles {
      m.bodyLine = angle(s, h, a)
      let line = a - s
      if let tilt = between(line, up), tilt > 40, tilt < 140, let cm {
        m.hipLineCm = (h - s).dot(upwardNormal(line, up)) * cm
      }
    }
    if let h = hips, let a = ankles, let cm {
      m.hipsAboveHeelsCm = (h - a).dot(up) * cm
      m.hipsToHeelsCm = (h - a).length * cm
    }

    // From the ear, not the nose: looking at the propped-up phone swings the nose down and
    // toward it, so a lifted head read as dropped. The ear moves only with how the head is held.
    let ear = mid(f, .leftEar, .rightEar)
    if let neck = j[.neck] ?? shoulders, let ear, let h = hips {
      let back = neck - h, head = ear - neck
      if let tilt = between(back, up), tilt > 45, tilt < 135, let a = between(back, head) {
        m.headLift = head.dot(upwardNormal(back, up)) >= 0 ? a : -a
      }
    }

    m.leftElbow = angle(j[.leftShoulder], j[.leftElbow], j[.leftWrist])
    m.rightElbow = angle(j[.rightShoulder], j[.rightElbow], j[.rightWrist])
    m.leftKnee = angle(j[.leftHip], j[.leftKnee], j[.leftAnkle])
    m.rightKnee = angle(j[.rightHip], j[.rightKnee], j[.rightAnkle])
    m.leftHip = angle(j[.leftShoulder], j[.leftHip], j[.leftKnee])
    m.rightHip = angle(j[.rightShoulder], j[.rightHip], j[.rightKnee])
    m.leftArm = angle(j[.leftHip], j[.leftShoulder], j[.leftWrist] ?? j[.leftElbow])
    m.rightArm = angle(j[.rightHip], j[.rightShoulder], j[.rightWrist] ?? j[.rightElbow])

    let parts: [(String, [Joint])] = [
      ("head", [.nose, .leftEar, .rightEar]), ("shoulders", [.leftShoulder, .rightShoulder]), ("hands", [.leftWrist, .rightWrist]),
      ("hips", [.leftHip, .rightHip]), ("knees", [.leftKnee, .rightKnee]), ("ankles", [.leftAnkle, .rightAnkle]),
    ]
    m.missing = parts.filter { _, js in js.allSatisfy { j[$0] == nil } }.map(\.0)
    return m
  }

  /// Quarter turns clockwise that stand the picture upright, given which way is up in it.
  static func uprightTurns(for up: Vec2) -> Int {
    if abs(up.y) >= abs(up.x) { return up.y >= 0 ? 0 : 2 }
    return up.x < 0 ? 1 : 3
  }

  /// The middle value of each measure over a stretch of frames, so one bad frame doesn't show.
  static func median(_ frames: [PoseMeasures]) -> PoseMeasures? {
    guard let last = frames.last else { return nil }
    func med(_ key: KeyPath<PoseMeasures, Double?>) -> Double? {
      let vs = frames.compactMap { $0[keyPath: key] }.sorted()
      // Seen in under half the frames: not steady enough to report.
      guard vs.count * 2 >= frames.count, !vs.isEmpty else { return nil }
      return vs[vs.count / 2]
    }
    var m = PoseMeasures(missing: last.missing)
    m.torsoFromUpright = med(\.torsoFromUpright)
    m.lean = med(\.lean)
    m.bodyLine = med(\.bodyLine)
    m.hipLineCm = med(\.hipLineCm)
    m.hipsAboveHeelsCm = med(\.hipsAboveHeelsCm)
    m.hipsToHeelsCm = med(\.hipsToHeelsCm)
    m.shoulderTwist = med(\.shoulderTwist)
    m.headLift = med(\.headLift)
    m.leftElbow = med(\.leftElbow)
    m.rightElbow = med(\.rightElbow)
    m.leftKnee = med(\.leftKnee)
    m.rightKnee = med(\.rightKnee)
    m.leftHip = med(\.leftHip)
    m.rightHip = med(\.rightHip)
    m.leftArm = med(\.leftArm)
    m.rightArm = med(\.rightArm)
    return m
  }
}

// MARK: - Reps

/// Counts full back-and-forth cycles of one measure: down past the low mark, then up past the
/// high mark is one. The marks come from the range it has moved through lately, so it works for
/// any measure and any range of motion, and holding still (a range under `minRange`) counts nothing.
struct RepCounter {
  let minRange: Double
  private(set) var count = 0
  private(set) var lastRepAt: Double?
  /// The range moved through during this set.
  private(set) var low = Double.infinity
  private(set) var high = -Double.infinity

  private var samples: [(t: Double, v: Double)] = []
  private var smooth: Double?
  private var wasLow = false
  private let window = 8.0

  init(minRange: Double) { self.minRange = minRange }

  /// Adds a reading; true when it finished a rep.
  @discardableResult
  mutating func add(_ raw: Double, at t: Double) -> Bool {
    let v = smooth.map { $0 + 0.35 * (raw - $0) } ?? raw
    smooth = v
    samples.append((t, v))
    samples.removeAll { $0.t < t - window }
    guard let lo = samples.map(\.v).min(), let hi = samples.map(\.v).max(), hi - lo >= minRange else { return false }
    low = min(low, v)
    high = max(high, v)
    let range = hi - lo
    if v <= lo + 0.3 * range {
      wasLow = true
    } else if v >= hi - 0.3 * range, wasLow {
      wasLow = false
      count += 1
      lastRepAt = t
      return true
    }
    return false
  }

  /// Ends the set: the count starts again from zero.
  mutating func reset() {
    count = 0
    lastRepAt = nil
    low = .infinity
    high = -.infinity
    wasLow = false
  }
}

struct RepReport: Equatable {
  var signal: String
  var count: Int
  var low: Double
  var high: Double
  var secondsSinceLast: Double
}

struct FinishedSet: Equatable {
  var signal: String
  var count: Int
  var endedAt: Double
}

/// A rep counter on every measure that can swing. The one that swings the most (against its own
/// threshold) is the movement being done: an unsigned measure like the torso angle swings twice
/// per side-to-side cycle, so going by the count would double it. A set ends after `setGap`
/// seconds with no rep.
struct RepTracker {
  static let signals: [(key: String, minRange: Double, value: (PoseMeasures) -> Double?)] = [
    ("lean", 15, { $0.lean }),
    ("torsoFromUpright", 20, { $0.torsoFromUpright }),
    ("hip", 20, { avg($0.leftHip, $0.rightHip) }),
    ("knee", 20, { avg($0.leftKnee, $0.rightKnee) }),
    ("elbow", 25, { avg($0.leftElbow, $0.rightElbow) }),
    ("arm", 25, { avg($0.leftArm, $0.rightArm) }),
    ("headLift", 15, { $0.headLift }),
    ("hipLineCm", 6, { $0.hipLineCm }),
  ]
  static let setGap = 10.0
  /// Fewer than this isn't reported: a single swing is usually just getting into position.
  static let minReps = 2

  private var counters: [String: RepCounter] = Dictionary(
    uniqueKeysWithValues: RepTracker.signals.map { ($0.key, RepCounter(minRange: $0.minRange)) })
  private(set) var lastSet: FinishedSet?
  /// The signals whose counter counted a rep on the latest update (RepAnalyzer cuts the rep out).
  private(set) var fired: [String] = []

  mutating func update(_ m: PoseMeasures, at t: Double) {
    fired = []
    // The movement stopped: that's the set, and every count starts over (the other measures
    // were swinging along with it).
    if let lead = current(at: t), lead.secondsSinceLast > Self.setGap {
      lastSet = FinishedSet(signal: lead.signal, count: lead.count, endedAt: t)
      for k in counters.keys { counters[k]?.reset() }
    }
    for s in Self.signals {
      guard var c = counters[s.key] else { continue }
      if let last = c.lastRepAt, t - last > Self.setGap { c.reset() }
      if let v = s.value(m), c.add(v, at: t) { fired.append(s.key) }
      counters[s.key] = c
    }
  }

  /// The movement going on now, if any.
  func current(at t: Double) -> RepReport? {
    func swing(_ c: RepCounter) -> Double { (c.high - c.low) / c.minRange }
    let live = counters.filter { $0.value.count >= Self.minReps }
    guard let (key, c) = live.max(by: { swing($0.value) < swing($1.value) }) else { return nil }
    return RepReport(signal: key, count: c.count, low: c.low, high: c.high, secondsSinceLast: t - (c.lastRepAt ?? t))
  }

  private static func avg(_ a: Double?, _ b: Double?) -> Double? {
    switch (a, b) {
    case let (a?, b?): return (a + b) / 2
    case let (a?, nil): return a
    case let (nil, b?): return b
    default: return nil
    }
  }
}
