import Foundation

// Each rep's numbers, from the frames the rep counter saw (RepTracker in PoseMath.swift), in the
// shape convex/repShape.ts takes: depth, lowering and lifting times, concentric speed, left-right
// asymmetry, drift, and (comparing engines) how well the engines agreed. Also what the phone needs
// live: whether a rep is under way (to time the coach's voice) and the best rep's skeleton (the
// ghost). Pure functions over joint numbers, no camera, so `ios/PoseChecks/run.sh` checks it on
// the Mac.

/// One frame the primary engine found a person in: what PoseMath measured, the joints in its
/// square units, and which way is up.
struct RepFrame {
  var t: Double
  var measures: PoseMeasures
  var joints: [Joint: Vec2]
  var up: Vec2
  /// Each rep signal's value, smoothed the way RepCounter smooths it.
  var smooth: [String: Double] = [:]
}

/// One frame every engine looked at (compare mode): each engine's measures, by engine name.
struct AgreementFrame {
  var t: Double
  var primary: String
  var measures: [String: PoseMeasures]
}

/// One rep, as convex/repShape.ts takes it (plus what the phone keeps for itself).
struct RepFeatures: Equatable {
  var index: Int
  var signal: String
  /// Media-clock seconds: leaving the top, the turnaround, back at the top.
  var startT: Double
  var turnT: Double
  var endT: Double
  /// Range of motion of the moving point, in torso lengths.
  var depth: Double
  var eccentricSec: Double
  var concentricSec: Double
  /// Concentric distance of the moving point over concentric time, torso lengths per second.
  var meanConcentricVelocity: Double
  /// |left - right| / max(left, right) of the paired angle's range of motion.
  var asymmetry: Double?
  /// Per angle: degrees it moved at the turnaround since the same point in rep 1.
  var drift: [String: Double]?
  /// Comparing engines: how closely the others saw the same rep, 0...1.
  var engineAgreement: Double?
  /// Why the count might be wrong: "trackingGaps" (lost the person mid-rep), "enginesDisagree",
  /// "quick" (under half a second), "noTop" (never got back up), "swingBefore" (an uncounted swing
  /// just before it). Shallow reps the server finds from depth itself.
  var doubts: [String] = []
  /// The torso length over this rep, in the frame's units. Depth and velocity are scaled by the
  /// mean over the set so far (the contract's rule), so this rep's own is kept to redo that.
  var torso: Double
  /// Which point moved ("hips", "shoulders", "wrists", "elbows") and the signal's own range.
  var movingPoint: String
  var signalRange: Double
  /// The angles at the turnaround, for drift.
  var turnAngles: [String: Double]
  /// The rep's frames, leaving the top to back at it, for the ghost.
  var frames: [RepFrame]

  static func == (a: RepFeatures, b: RepFeatures) -> Bool {
    a.index == b.index && a.signal == b.signal && a.startT == b.startT && a.endT == b.endT
  }

  var uncertain: Bool { !doubts.isEmpty }
}

enum RepMath {
  /// The signal's left and right halves, for asymmetry; nil for signals with no sides.
  static func sides(_ signal: String, _ m: PoseMeasures) -> (Double?, Double?)? {
    switch signal {
    case "knee": return (m.leftKnee, m.rightKnee)
    case "hip": return (m.leftHip, m.rightHip)
    case "elbow": return (m.leftElbow, m.rightElbow)
    case "arm": return (m.leftArm, m.rightArm)
    default: return nil
    }
  }

  static func value(_ signal: String, _ m: PoseMeasures) -> Double? {
    RepTracker.signals.first { $0.key == signal }?.value(m)
  }

  /// The angles drift is measured on (names as in PoseMeasures.fields).
  static let driftAngles: [(String, KeyPath<PoseMeasures, Double?>)] = [
    ("leftKnee", \.leftKnee), ("rightKnee", \.rightKnee), ("leftHip", \.leftHip), ("rightHip", \.rightHip),
    ("leftElbow", \.leftElbow), ("rightElbow", \.rightElbow), ("leftArm", \.leftArm), ("rightArm", \.rightArm),
    ("torsoFromUpright", \.torsoFromUpright),
  ]

  /// The points that can be "the moving point", each the middle of a left-right pair.
  static let points: [(String, Joint, Joint)] = [
    ("hips", .leftHip, .rightHip), ("shoulders", .leftShoulder, .rightShoulder),
    ("wrists", .leftWrist, .rightWrist), ("elbows", .leftElbow, .rightElbow),
  ]

  static func point(_ f: RepFrame, _ l: Joint, _ r: Joint) -> Vec2? {
    PoseMath.mid(PoseFrame(joints: f.joints, up: f.up), l, r)
  }

  static func torso(_ f: RepFrame) -> Double? {
    let p = PoseFrame(joints: f.joints, up: f.up)
    guard let s = PoseMath.mid(p, .leftShoulder, .rightShoulder) ?? f.joints[.neck],
      let h = PoseMath.mid(p, .leftHip, .rightHip) ?? f.joints[.root]
    else { return nil }
    let d = (s - h).length
    return d > 0 ? d : nil
  }

  static func median(_ xs: [Double]) -> Double? {
    guard !xs.isEmpty else { return nil }
    let s = xs.sorted()
    return s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
  }

  /// The middle of a point's positions over the frames nearest `t` (up to `n` each side), so one
  /// jittery frame doesn't decide where the turnaround was.
  static func position(_ frames: [RepFrame], near t: Double, _ l: Joint, _ r: Joint, n: Int = 1) -> Vec2? {
    guard let i = frames.indices.min(by: { abs(frames[$0].t - t) < abs(frames[$1].t - t) }) else { return nil }
    let ps = frames[max(0, i - n)...min(frames.count - 1, i + n)].compactMap { point($0, l, r) }
    guard !ps.isEmpty, let x = median(ps.map(\.x)), let y = median(ps.map(\.y)) else { return nil }
    return Vec2(x: x, y: y)
  }

  /// One rep from the frames between the last rep's end (or a while before) and the moment it was
  /// counted plus a little after. Nil when the frames don't hold a whole rep.
  static func features(signal: String, frames: [RepFrame], agreement: [AgreementFrame], index: Int, first: RepFeatures?) -> RepFeatures? {
    let fs = frames.filter { $0.smooth[signal] != nil }
    guard fs.count >= 4 else { return nil }
    let v = { (i: Int) in fs[i].smooth[signal]! }
    // The turnaround: the lowest point. The tops on either side of it: the highest before and after.
    let turn = fs.indices.min { v($0) < v($1) }!
    guard turn > 0, turn < fs.count - 1 else { return nil }
    let low = v(turn)
    let topBefore = (0..<turn).map(v).max()!
    let topAfter = ((turn + 1)..<fs.count).map(v).max()!
    let range = min(topBefore, topAfter) - low
    guard range > 0 else { return nil }
    // Leaving the top: walking back from the turnaround, the first frame within 10% of the top.
    // Back at the top: walking on from it, the same. A pause at the top isn't part of the rep.
    var start = turn
    while start > 0, v(start) < low + 0.9 * (topBefore - low) { start -= 1 }
    var end = turn
    var reachedTop = false
    while end < fs.count - 1 {
      end += 1
      if v(end) >= low + 0.9 * (topAfter - low) { reachedTop = true; break }
    }
    let rep = Array(fs[start...end])
    let t0 = fs[start].t, t1 = fs[turn].t, t2 = fs[end].t
    guard t2 > t0 else { return nil }

    let torsos = rep.compactMap(torso)
    guard let torso = median(torsos) else { return nil }

    // The moving point: whichever of hips, shoulders, wrists, elbows went furthest from the top to
    // the turnaround (hips in a squat, shoulders in a push-up, wrists in a curl).
    var best: (name: String, p0: Vec2, p1: Vec2, p2: Vec2)?
    for (name, l, r) in points {
      guard let p0 = position(rep, near: t0, l, r), let p1 = position(rep, near: t1, l, r), let p2 = position(rep, near: t2, l, r) else { continue }
      if best == nil || (p1 - p0).length > (best!.p1 - best!.p0).length { best = (name, p0, p1, p2) }
    }
    guard let mp = best else { return nil }
    let down = (mp.p1 - mp.p0).length, up = (mp.p2 - mp.p1).length
    // Lowering is the half where the moving point goes down: top to turnaround in a squat, the
    // other half in a curl (the elbow angle closes as the hand rises).
    let upDir = (fs[turn].up.length > 0 ? fs[turn].up : Vec2(x: 0, y: 1)).unit
    let firstHalfLowers = (mp.p1 - mp.p0).dot(upDir) <= 0
    let ecc = firstHalfLowers ? t1 - t0 : t2 - t1
    let con = firstHalfLowers ? t2 - t1 : t1 - t0
    let conDist = (firstHalfLowers ? up : down) / torso
    let depth = max(down, up) / torso

    // Asymmetry: the paired angle's range of motion on each side, when both were seen most of the rep.
    var asymmetry: Double?
    if sides(signal, rep[0].measures) != nil {
      let ls = rep.compactMap { sides(signal, $0.measures)?.0 }, rs = rep.compactMap { sides(signal, $0.measures)?.1 }
      if ls.count * 10 >= rep.count * 6, rs.count * 10 >= rep.count * 6 {
        let l = ls.max()! - ls.min()!, r = rs.max()! - rs.min()!
        if max(l, r) > 0 { asymmetry = abs(l - r) / max(l, r) }
      }
    }

    // The angles at the turnaround (the middle of the frames either side), and drift from rep 1's.
    var turnAngles: [String: Double] = [:]
    let near = fs[max(0, turn - 1)...min(fs.count - 1, turn + 1)]
    for (name, key) in driftAngles {
      if let m = median(near.compactMap { $0.measures[keyPath: key] }) { turnAngles[name] = m }
    }
    var drift: [String: Double]?
    if let first {
      var d: [String: Double] = [:]
      for (k, a) in turnAngles { if let b = first.turnAngles[k] { d[k] = a - b } }
      drift = d.isEmpty ? nil : d
    }

    // Comparing: did the other engines see the same rep? Each one's range of the same signal over
    // the rep's frames against the primary's, and how close its turnaround was in time.
    var agreementScore: Double?
    let af = agreement.filter { $0.t >= t0 && $0.t <= t2 }
    if af.count >= 3, let primary = af.first?.primary {
      var scores: [Double] = []
      let pv = af.compactMap { f in f.measures[primary].flatMap { value(signal, $0) }.map { (f.t, $0) } }
      let engines = Set(af.flatMap(\.measures.keys)).subtracting([primary])
      if pv.count >= 3 {
        let pRange = pv.map(\.1).max()! - pv.map(\.1).min()!
        let pTurn = pv.min { $0.1 < $1.1 }!.0
        for e in engines {
          let ev = af.compactMap { f in f.measures[e].flatMap { value(signal, $0) }.map { (f.t, $0) } }
          // An engine that lost the person for most of the rep didn't see it.
          guard ev.count * 2 >= af.count else { scores.append(0); continue }
          let eRange = ev.map(\.1).max()! - ev.map(\.1).min()!
          let eTurn = ev.min { $0.1 < $1.1 }!.0
          let rangeMatch = max(pRange, eRange) > 0 ? min(pRange, eRange) / max(pRange, eRange) : 1
          let timeMatch = max(0, 1 - 2 * abs(eTurn - pTurn) / (t2 - t0))
          scores.append(rangeMatch * timeMatch)
        }
      }
      agreementScore = scores.min()
    }

    var doubts: [String] = []
    // A swing between the last rep and this one that the counter didn't count (a half rep, or a
    // rep it missed): the count may be off by one.
    if start > 1 {
      let before = (0..<start).map(v)
      let i = before.indices.min { before[$0] < before[$1] }!
      if i > 0, i < before.count - 1, min(before[..<i].max()!, before[i...].max()!) - before[i] > 0.25 * range {
        doubts.append("swingBefore")
      }
    }
    // A gap in the frames: the person was lost for part of the rep.
    let gap = zip(rep.dropFirst(), rep).map { $0.t - $1.t }.max() ?? 0
    if gap > 0.4 { doubts.append("trackingGaps") }
    if let agreementScore, agreementScore < 0.6 { doubts.append("enginesDisagree") }
    if t2 - t0 < 0.5 { doubts.append("quick") }
    if !reachedTop { doubts.append("noTop") }

    return RepFeatures(
      index: index, signal: signal, startT: t0, turnT: t1, endT: t2, depth: depth,
      eccentricSec: ecc, concentricSec: con, meanConcentricVelocity: con > 0 ? conDist / con : 0,
      asymmetry: asymmetry, drift: drift, engineAgreement: agreementScore, doubts: doubts,
      torso: torso, movingPoint: mp.name, signalRange: range, turnAngles: turnAngles, frames: rep)
  }

}

// MARK: - Following reps live

/// Keeps the last few seconds of frames, cuts each rep the counter counts out of them, and knows
/// whether a rep is under way now. Capture queue only.
struct RepAnalyzer {
  static let keep = 20.0
  /// After the counter counts a rep, frames keep coming until the signal stops rising (it counts
  /// before the very top), up to this long.
  static let settle = 0.8

  private(set) var frames: [RepFrame] = []
  private var agreement: [AgreementFrame] = []
  private var ema: [String: Double] = [:]
  private var lastEnd: [String: Double] = [:]
  private var pending: [String: Double] = [:]
  /// This set's reps so far, per signal (every swinging measure counts its own).
  private(set) var reps: [String: [RepFeatures]] = [:]
  private var lastFire = -Double.infinity

  /// The movement being followed live; set from the tracker, else the ghost's.
  var lead: String?
  /// The signal range a rep of the lead usually covers, when nothing this set says yet.
  var expectedRange: Double?
  /// A rep under way: when it left the top, and the frame then (for the ghost's anchor).
  private(set) var repStart: RepFrame?

  /// Adds a frame. `fired` are the signals whose counter just counted a rep. Returns reps that
  /// finished cutting.
  mutating func add(_ f: RepFrame, fired: [String]) -> [RepFeatures] {
    var f = f
    for s in RepTracker.signals {
      if let raw = s.value(f.measures) {
        let v = ema[s.key].map { $0 + 0.35 * (raw - $0) } ?? raw
        ema[s.key] = v
        f.smooth[s.key] = v
      }
    }
    frames.append(f)
    frames.removeAll { $0.t < f.t - Self.keep }
    agreement.removeAll { $0.t < f.t - Self.keep }
    for s in fired where pending[s] == nil { pending[s] = f.t }
    if !fired.isEmpty { lastFire = f.t }

    var done: [RepFeatures] = []
    for (s, at) in pending {
      // The top: the signal has dropped back from its highest since the count, or time's up.
      let since = frames.filter { $0.t >= at }.compactMap { $0.smooth[s] }
      let range = reps[s]?.last?.signalRange ?? 10
      let settled = f.t - at >= Self.settle || (since.count >= 2 && since.last! < since.max()! - 0.05 * range)
      if settled, let r = cut(s, until: f.t) { done.append(r) }
      if settled { pending[s] = nil }
    }
    follow(f, fired: fired)
    return done
  }

  mutating func addAgreement(_ a: AgreementFrame) { agreement.append(a) }

  private mutating func cut(_ s: String, until t: Double) -> RepFeatures? {
    let from = lastEnd[s] ?? (t - 8)
    let seg = frames.filter { $0.t >= from && $0.t <= t }
    let list = reps[s] ?? []
    guard var r = RepMath.features(signal: s, frames: seg, agreement: agreement, index: list.count + 1, first: list.first) else { return nil }
    // Torso lengths averaged over the set so far, so a rep where the torso was foreshortened
    // doesn't look deeper or faster.
    let torsos = list.map(\.torso) + [r.torso]
    let mean = torsos.reduce(0, +) / Double(torsos.count)
    r.depth *= r.torso / mean
    r.meanConcentricVelocity *= r.torso / mean
    // The next rep starts from this one's top.
    lastEnd[s] = r.endT
    reps[s] = list + [r]
    return r
  }

  /// Ends the set the tracker saw on `signal`: its reps, numbered from 1, the rest dropped.
  mutating func endSet(signal: String?) -> [RepFeatures] {
    let t = frames.last?.t ?? 0
    for s in pending.keys { _ = cut(s, until: t) }
    let out = signal.flatMap { reps[$0] } ?? []
    reps = [:]
    pending = [:]
    lastEnd = [:]
    repStart = nil
    return out
  }

  /// The lead's usual signal range: its reps this set, else what was expected.
  var leadRange: Double? {
    guard let lead else { return nil }
    return RepMath.median((reps[lead] ?? []).map(\.signalRange)) ?? expectedRange
  }

  /// Whether a rep of the lead movement is under way: it has dropped 10% of its range below its
  /// highest of the last 1.5 s, and the counter hasn't counted it yet.
  private mutating func follow(_ f: RepFrame, fired: [String]) {
    guard let lead, let range = leadRange, range > 0, let v = f.smooth[lead] else {
      repStart = nil
      return
    }
    if fired.contains(lead) {
      repStart = nil
      return
    }
    if let start = repStart {
      // Gone longer than any rep: not a rep.
      if f.t - start.t > 8 { repStart = nil }
      return
    }
    // Still settling after a count: the rise to the top isn't a new rep.
    guard pending[lead] == nil else { return }
    if let top = recentMax(lead, since: max(f.t - 1.5, lastEnd[lead] ?? -.infinity)), v < top - 0.1 * range { repStart = f }
  }

  private func recentMax(_ s: String, since t: Double) -> Double? {
    frames.filter { $0.t >= t }.compactMap { $0.smooth[s] }.max()
  }

  var midRep: Bool { repStart != nil }

  /// How long the lead signal has been still: its last `window` seconds within 8% of its range.
  func still(window: Double = 0.4) -> Bool {
    guard let lead, let range = leadRange, let t = frames.last?.t else { return false }
    let vs = frames.filter { $0.t >= t - window }.compactMap { $0.smooth[lead] }
    guard vs.count >= 3, let first = frames.first?.t, t - first >= window else { return false }
    return vs.max()! - vs.min()! < 0.08 * range
  }

  /// Seconds since any signal counted a rep.
  func sinceLastRep(at t: Double) -> Double { t - lastFire }

  /// The signal with the most reps this set (ties: the bigger swing), for when the tracker hasn't
  /// named one yet (it waits for two reps).
  var busiest: String? {
    reps.filter { !$0.value.isEmpty }.max { a, b in
      a.value.count != b.value.count ? a.value.count < b.value.count
        : (a.value.last?.signalRange ?? 0) / minRange(a.key) < (b.value.last?.signalRange ?? 0) / minRange(b.key)
    }?.key
  }

  private func minRange(_ s: String) -> Double { RepTracker.signals.first { $0.key == s }?.minRange ?? 1 }
}

// MARK: - Ghost

/// The best rep's skeleton, per movement, as joint positions over time: from leaving the top to
/// back at it, in torso lengths from the hips at the start, picture axes (y up). Kept on the phone.
struct GhostRep: Codable, Equatable {
  struct Frame: Codable, Equatable {
    var dt: Double
    var joints: [String: [Double]]
  }

  var signal: String
  var depth: Double
  var meanConcentricVelocity: Double
  var signalRange: Double
  var savedAt: Double
  /// Which way the nose pointed across the picture (+1 or -1) when it was saved, side on.
  var facing: Double?
  var frames: [Frame]

  init?(_ r: RepFeatures, savedAt: Double) {
    guard let f0 = r.frames.first, let anchor = Self.anchor(f0), let torso = RepMath.median(r.frames.compactMap(RepMath.torso)) else { return nil }
    signal = r.signal
    depth = r.depth
    meanConcentricVelocity = r.meanConcentricVelocity
    signalRange = r.signalRange
    self.savedAt = savedAt
    facing = Self.facing(f0.joints)
    frames = r.frames.map { f in
      Frame(dt: f.t - f0.t, joints: Dictionary(uniqueKeysWithValues: f.joints.map { j, p in
        let q = (p - anchor) * (1 / torso)
        return (j.rawValue, [(q.x * 1000).rounded() / 1000, (q.y * 1000).rounded() / 1000])
      }))
    }
  }

  /// The hips (or whatever's there of the trunk) at a frame.
  static func anchor(_ f: RepFrame) -> Vec2? {
    RepMath.point(f, .leftHip, .rightHip) ?? f.joints[.root] ?? RepMath.point(f, .leftShoulder, .rightShoulder)
  }

  /// +1 or -1 by which side of the shoulders the nose is on, when it's clearly to one side (side
  /// on); nil facing the camera or without a nose.
  static func facing(_ j: [Joint: Vec2]) -> Double? {
    guard let nose = j[.nose], let s = PoseMath.mid(PoseFrame(joints: j, up: Vec2(x: 0, y: 1)), .leftShoulder, .rightShoulder),
      let h = PoseMath.mid(PoseFrame(joints: j, up: Vec2(x: 0, y: 1)), .leftHip, .rightHip)
    else { return nil }
    let dx = nose.x - s.x
    return abs(dx) > 0.1 * (s - h).length ? (dx > 0 ? 1 : -1) : nil
  }

  /// The ghost `dt` seconds into a rep, laid on a body whose hips are at `anchor` and whose torso
  /// is `torso` long, turned to face the same way as `liveFacing`. Past its end it holds the last frame.
  func joints(at dt: Double, anchor: Vec2, torso: Double, liveFacing: Double? = nil) -> [Joint: Vec2] {
    guard let f = frames.last(where: { $0.dt <= dt }) ?? frames.first else { return [:] }
    let flip = (facing != nil && liveFacing != nil && facing != liveFacing) ? -1.0 : 1.0
    var out: [Joint: Vec2] = [:]
    for (k, p) in f.joints where p.count == 2 {
      if let j = Joint(rawValue: k) { out[j] = anchor + Vec2(x: flip * p[0], y: p[1]) * torso }
    }
    return out
  }

  /// The best of a set's reps: the deepest of those with no doubts and a concentric at least 70%
  /// as fast as the set's median (so a grinder that went deep doesn't count). Nil when none qualifies.
  static func best(of reps: [RepFeatures]) -> RepFeatures? {
    guard let medV = RepMath.median(reps.map(\.meanConcentricVelocity)) else { return nil }
    return reps.filter { $0.doubts.isEmpty && $0.meanConcentricVelocity >= 0.7 * medV && $0.frames.count >= 4 }
      .max { $0.depth < $1.depth }
  }

  /// Whether `r` beats this ghost: deeper, at no more than 30% slower.
  func beaten(by r: RepFeatures) -> Bool {
    r.depth > depth && r.meanConcentricVelocity >= 0.7 * meanConcentricVelocity
  }
}

// MARK: - The whole path

/// The rep counter and the analyzer together, as the camera runs them (PoseCapture) and the Mac
/// checks do: frames in, a finished set's reps out. Capture queue only.
struct RepPipeline {
  struct FinishedReps {
    var signal: String
    var reps: [RepFeatures]
  }

  private(set) var tracker = RepTracker()
  private(set) var analyzer = RepAnalyzer()
  /// The ghosts kept on the phone, for the expected range of a movement before this set says.
  var ghosts: [String: GhostRep] = [:]
  /// The last set's movement and its usual range: the next set is most likely the same, so rep 1
  /// can be followed live too.
  private var previous: (signal: String, range: Double?, at: Double)?

  var midRep: Bool { analyzer.midRep }
  var still: Bool { analyzer.still() }
  var lead: String? { analyzer.lead }
  var repStart: RepFrame? { analyzer.repStart }

  /// Adds a frame the primary engine found a person in. Returns the set when one just ended.
  mutating func add(_ f: RepFrame) -> FinishedReps? {
    let before = tracker.lastSet
    tracker.update(f.measures, at: f.t)
    _ = analyzer.add(f, fired: tracker.fired)
    var finished: FinishedReps?
    if let set = tracker.lastSet, set != before {
      finished = finish(set.signal, at: f.t)
    } else if analyzer.sinceLastRep(at: f.t) > RepTracker.setGap, tracker.current(at: f.t) == nil, !analyzer.reps.isEmpty {
      // A swing or two that never became a set (the tracker wants two reps): forget it.
      _ = analyzer.endSet(signal: nil)
    }
    let recent = previous.flatMap { f.t - $0.at < 300 ? $0 : nil }
    let lead = tracker.current(at: f.t)?.signal ?? analyzer.busiest ?? recent?.signal
    analyzer.lead = lead
    analyzer.expectedRange = lead.flatMap { l in (recent?.signal == l ? recent?.range : nil) ?? ghosts[l]?.signalRange }
    return finished
  }

  mutating func addAgreement(_ a: AgreementFrame) { analyzer.addAgreement(a) }

  /// The camera is stopping: the set under way, if it's one.
  mutating func flush(at t: Double) -> FinishedReps? {
    defer { tracker = RepTracker() }
    guard let now = tracker.current(at: t) else { _ = analyzer.endSet(signal: nil); return nil }
    return finish(now.signal, at: t)
  }

  private mutating func finish(_ signal: String, at t: Double) -> FinishedReps? {
    let range = RepMath.median((analyzer.reps[signal] ?? []).map(\.signalRange))
    let reps = analyzer.endSet(signal: signal)
    previous = (signal, range, t)
    return reps.isEmpty ? nil : FinishedReps(signal: signal, reps: reps)
  }
}
