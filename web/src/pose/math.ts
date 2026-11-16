// The geometry of a body pose, as pure functions over 2D joint points: a line-for-line port of
// ios/Coach/PoseMath.swift, so the browser sends the coach the same numbers the iPhone does.
// No camera here; web/src/pose/checks.ts runs the same checks as ios/PoseChecks on it. Change
// the two together.

export type Vec2 = { x: number; y: number };

export const v2 = (x: number, y: number): Vec2 => ({ x, y });
export const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
export const mul = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
export const neg = (a: Vec2): Vec2 => ({ x: -a.x, y: -a.y });
export const len = (a: Vec2) => Math.sqrt(a.x * a.x + a.y * a.y);
export const unit = (a: Vec2): Vec2 => (len(a) > 0 ? mul(a, 1 / len(a)) : a);
export const dot = (a: Vec2, b: Vec2) => a.x * b.x + a.y * b.y;
/** A quarter turn counterclockwise (y points up). */
export const perpendicular = (a: Vec2): Vec2 => ({ x: -a.y, y: a.x });
/** Quarter turns clockwise (y points up). */
export function turnedClockwise(a: Vec2, turns: number): Vec2 {
  let v = a;
  for (let i = 0; i < ((turns % 4) + 4) % 4; i++) v = { x: v.y, y: -v.x };
  return v;
}

/** The joints the measures use, named from the person's own side (their left, not the picture's). */
export const JOINTS = [
  "nose",
  "neck",
  "root",
  "leftEar",
  "rightEar",
  "leftShoulder",
  "rightShoulder",
  "leftElbow",
  "rightElbow",
  "leftWrist",
  "rightWrist",
  "leftHip",
  "rightHip",
  "leftKnee",
  "rightKnee",
  "leftAnkle",
  "rightAnkle",
] as const;
export type Joint = (typeof JOINTS)[number];
export type Joints = Partial<Record<Joint, Vec2>>;

/** The same joint on the other side: in a mirrored picture, the person's left looks like a right. */
export function otherSide(j: Joint): Joint {
  if (j.startsWith("left")) return ("right" + j.slice(4)) as Joint;
  if (j.startsWith("right")) return ("left" + j.slice(5)) as Joint;
  return j;
}

/** COCO-17's keypoint order (RTMPose body7 too), by index. Eyes have no Joint. */
export const COCO17: Record<number, Joint> = {
  0: "nose",
  3: "leftEar",
  4: "rightEar",
  5: "leftShoulder",
  6: "rightShoulder",
  7: "leftElbow",
  8: "rightElbow",
  9: "leftWrist",
  10: "rightWrist",
  11: "leftHip",
  12: "rightHip",
  13: "leftKnee",
  14: "rightKnee",
  15: "leftAnkle",
  16: "rightAnkle",
};

/** One frame: joint positions in square units, and which way is up in that frame. */
export type PoseFrame = { joints: Joints; up: Vec2 };

/** What the camera measured. Angles in degrees, distances in cm. Undefined when it can't tell. */
export type PoseMeasures = {
  torsoFromUpright?: number;
  lean?: number;
  bodyLine?: number;
  hipLineCm?: number;
  hipsAboveHeelsCm?: number;
  hipsToHeelsCm?: number;
  shoulderTwist?: number;
  headLift?: number;
  leftElbow?: number;
  rightElbow?: number;
  leftKnee?: number;
  rightKnee?: number;
  leftHip?: number;
  rightHip?: number;
  leftArm?: number;
  rightArm?: number;
  /** Body parts it can't see. */
  missing: string[];
};

/** Every measure by the name the backend uses (convex/poseShape.ts). */
export const MEASURE_FIELDS = [
  "torsoFromUpright",
  "lean",
  "bodyLine",
  "hipLineCm",
  "hipsAboveHeelsCm",
  "hipsToHeelsCm",
  "shoulderTwist",
  "headLift",
  "leftElbow",
  "rightElbow",
  "leftKnee",
  "rightKnee",
  "leftHip",
  "rightHip",
  "leftArm",
  "rightArm",
] as const;
export type MeasureField = (typeof MEASURE_FIELDS)[number];

/** Distances are scaled from the torso, taken as this long (shoulders to hips on an adult). */
export const TORSO_CM = 50;

/** Angle between two directions, 0...180. */
export function between(u: Vec2, v: Vec2): number | undefined {
  const d = len(u) * len(v);
  if (!(d > 0)) return undefined;
  return (Math.acos(Math.max(-1, Math.min(1, dot(u, v) / d))) * 180) / Math.PI;
}

/** The angle at b in a-b-c, 0...180. */
export function angle(a?: Vec2, b?: Vec2, c?: Vec2): number | undefined {
  if (!a || !b || !c) return undefined;
  return between(sub(a, b), sub(c, b));
}

/** Between a left and right joint; just the one that's visible if only one is. */
export function mid(f: PoseFrame, l: Joint, r: Joint): Vec2 | undefined {
  const a = f.joints[l],
    b = f.joints[r];
  if (a && b) return mul(add(a, b), 0.5);
  return a ?? b;
}

/** The unit direction square to `line` on the side that points up. */
export function upwardNormal(line: Vec2, up: Vec2): Vec2 {
  const n = unit(perpendicular(line));
  return dot(n, up) >= 0 ? n : neg(n);
}

export function measure(f: PoseFrame): PoseMeasures {
  const j = f.joints;
  const up = unit(f.up);
  const m: PoseMeasures = { missing: [] };
  const shoulders = mid(f, "leftShoulder", "rightShoulder") ?? j.neck;
  const hips = mid(f, "leftHip", "rightHip") ?? j.root;
  const ankles = mid(f, "leftAnkle", "rightAnkle");

  let cm: number | undefined;
  if (shoulders && hips) {
    const torso = sub(shoulders, hips);
    if (len(torso) > 0) {
      cm = TORSO_CM / len(torso);
      const fromUp = between(torso, up);
      m.torsoFromUpright = fromUp;
      // Their own left, from the hips (or shoulders) across. Too narrow means side on.
      const across = [
        [j.leftHip, j.rightHip],
        [j.leftShoulder, j.rightShoulder],
      ]
        .filter((p): p is [Vec2, Vec2] => !!p[0] && !!p[1])
        .map(([l, r]) => sub(l, r))
        .find((a) => len(a) > 0.25 * len(torso));
      if (fromUp !== undefined && fromUp < 60 && across) m.lean = dot(torso, across) >= 0 ? fromUp : -fromUp;
      const { leftShoulder: ls, rightShoulder: rs, leftHip: lh, rightHip: rh } = j;
      if (ls && rs && lh && rh) {
        const sl = sub(ls, rs),
          hl = sub(lh, rh);
        if (len(sl) > 0.25 * len(torso) && len(hl) > 0.25 * len(torso)) m.shoulderTwist = between(sl, hl);
      }
    }
  }

  if (shoulders && hips && ankles) {
    m.bodyLine = angle(shoulders, hips, ankles);
    const line = sub(ankles, shoulders);
    const tilt = between(line, up);
    if (tilt !== undefined && tilt > 40 && tilt < 140 && cm !== undefined) {
      m.hipLineCm = dot(sub(hips, shoulders), upwardNormal(line, up)) * cm;
    }
  }
  if (hips && ankles && cm !== undefined) {
    m.hipsAboveHeelsCm = dot(sub(hips, ankles), up) * cm;
    m.hipsToHeelsCm = len(sub(hips, ankles)) * cm;
  }

  // From the ear, not the nose: looking at the propped-up phone swings the nose down and toward
  // it, so a lifted head read as dropped. The ear moves only with how the head is held.
  const ear = mid(f, "leftEar", "rightEar");
  const neck = j.neck ?? shoulders;
  if (neck && ear && hips) {
    const back = sub(neck, hips),
      head = sub(ear, neck);
    const tilt = between(back, up);
    const a = between(back, head);
    if (tilt !== undefined && tilt > 45 && tilt < 135 && a !== undefined) {
      m.headLift = dot(head, upwardNormal(back, up)) >= 0 ? a : -a;
    }
  }

  m.leftElbow = angle(j.leftShoulder, j.leftElbow, j.leftWrist);
  m.rightElbow = angle(j.rightShoulder, j.rightElbow, j.rightWrist);
  m.leftKnee = angle(j.leftHip, j.leftKnee, j.leftAnkle);
  m.rightKnee = angle(j.rightHip, j.rightKnee, j.rightAnkle);
  m.leftHip = angle(j.leftShoulder, j.leftHip, j.leftKnee);
  m.rightHip = angle(j.rightShoulder, j.rightHip, j.rightKnee);
  m.leftArm = angle(j.leftHip, j.leftShoulder, j.leftWrist ?? j.leftElbow);
  m.rightArm = angle(j.rightHip, j.rightShoulder, j.rightWrist ?? j.rightElbow);

  const parts: Array<[string, Joint[]]> = [
    ["head", ["nose", "leftEar", "rightEar"]],
    ["shoulders", ["leftShoulder", "rightShoulder"]],
    ["hands", ["leftWrist", "rightWrist"]],
    ["hips", ["leftHip", "rightHip"]],
    ["knees", ["leftKnee", "rightKnee"]],
    ["ankles", ["leftAnkle", "rightAnkle"]],
  ];
  m.missing = parts.filter(([, js]) => js.every((x) => !j[x])).map(([name]) => name);
  for (const k of MEASURE_FIELDS) if (m[k] === undefined) delete m[k];
  return m;
}

/** Quarter turns clockwise that stand the picture upright, given which way is up in it. */
export function uprightTurns(up: Vec2): number {
  if (Math.abs(up.y) >= Math.abs(up.x)) return up.y >= 0 ? 0 : 2;
  return up.x < 0 ? 1 : 3;
}

/** The middle value of each measure over a stretch of frames, so one bad frame doesn't show. */
export function medianOf(frames: PoseMeasures[]): PoseMeasures | undefined {
  const last = frames.at(-1);
  if (!last) return undefined;
  const m: PoseMeasures = { missing: last.missing };
  for (const k of MEASURE_FIELDS) {
    const vs = frames.map((f) => f[k]).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    // Seen in under half the frames: not steady enough to report.
    if (vs.length * 2 >= frames.length && vs.length) m[k] = vs[Math.floor(vs.length / 2)];
  }
  return m;
}

// ---------- Reps ----------

/**
 * Counts full back-and-forth cycles of one measure: down past the low mark, then up past the high
 * mark is one. The marks come from the range it has moved through lately, so it works for any
 * measure and any range of motion, and holding still (a range under `minRange`) counts nothing.
 */
export class RepCounter {
  count = 0;
  lastRepAt: number | undefined;
  /** The range moved through during this set. */
  low = Infinity;
  high = -Infinity;
  private samples: Array<{ t: number; v: number }> = [];
  private smooth: number | undefined;
  private wasLow = false;
  private readonly window = 8;

  constructor(readonly minRange: number) {}

  /** Adds a reading; true when it finished a rep. */
  add(raw: number, t: number): boolean {
    const v = this.smooth !== undefined ? this.smooth + 0.35 * (raw - this.smooth) : raw;
    this.smooth = v;
    this.samples.push({ t, v });
    this.samples = this.samples.filter((s) => !(s.t < t - this.window));
    let lo = Infinity,
      hi = -Infinity;
    for (const s of this.samples) {
      if (s.v < lo) lo = s.v;
      if (s.v > hi) hi = s.v;
    }
    if (!(hi - lo >= this.minRange)) return false;
    this.low = Math.min(this.low, v);
    this.high = Math.max(this.high, v);
    const range = hi - lo;
    if (v <= lo + 0.3 * range) {
      this.wasLow = true;
    } else if (v >= hi - 0.3 * range && this.wasLow) {
      this.wasLow = false;
      this.count += 1;
      this.lastRepAt = t;
      return true;
    }
    return false;
  }

  /** Ends the set: the count starts again from zero. */
  reset() {
    this.count = 0;
    this.lastRepAt = undefined;
    this.low = Infinity;
    this.high = -Infinity;
    this.wasLow = false;
  }
}

export type RepReport = { signal: string; count: number; low: number; high: number; secondsSinceLast: number };
export type FinishedSet = { signal: string; count: number; endedAt: number };

function avg(a?: number, b?: number) {
  if (a !== undefined && b !== undefined) return (a + b) / 2;
  return a ?? b;
}

/** The measures that can swing, each with the smallest swing that counts. */
export const SIGNALS: Array<{ key: string; minRange: number; value: (m: PoseMeasures) => number | undefined }> = [
  { key: "lean", minRange: 15, value: (m) => m.lean },
  { key: "torsoFromUpright", minRange: 20, value: (m) => m.torsoFromUpright },
  { key: "hip", minRange: 20, value: (m) => avg(m.leftHip, m.rightHip) },
  { key: "knee", minRange: 20, value: (m) => avg(m.leftKnee, m.rightKnee) },
  { key: "elbow", minRange: 25, value: (m) => avg(m.leftElbow, m.rightElbow) },
  { key: "arm", minRange: 25, value: (m) => avg(m.leftArm, m.rightArm) },
  { key: "headLift", minRange: 15, value: (m) => m.headLift },
  { key: "hipLineCm", minRange: 6, value: (m) => m.hipLineCm },
];

/**
 * A rep counter on every measure that can swing. The one that swings the most (against its own
 * threshold) is the movement being done. A set ends after `SET_GAP` seconds with no rep.
 */
export class RepTracker {
  static readonly SET_GAP = 10;
  /** Fewer than this isn't reported: a single swing is usually just getting into position. */
  static readonly MIN_REPS = 2;

  private counters = new Map(SIGNALS.map((s) => [s.key, new RepCounter(s.minRange)]));
  lastSet: FinishedSet | undefined;
  /** The signals whose counter counted a rep on the latest update. */
  fired: string[] = [];

  update(m: PoseMeasures, t: number) {
    this.fired = [];
    // The movement stopped: that's the set, and every count starts over.
    const lead = this.current(t);
    if (lead && lead.secondsSinceLast > RepTracker.SET_GAP) {
      this.lastSet = { signal: lead.signal, count: lead.count, endedAt: t };
      for (const c of this.counters.values()) c.reset();
    }
    for (const s of SIGNALS) {
      const c = this.counters.get(s.key)!;
      if (c.lastRepAt !== undefined && t - c.lastRepAt > RepTracker.SET_GAP) c.reset();
      const v = s.value(m);
      if (v !== undefined && c.add(v, t)) this.fired.push(s.key);
    }
  }

  /** The movement going on now, if any. */
  current(t: number): RepReport | undefined {
    const swing = (c: RepCounter) => (c.high - c.low) / c.minRange;
    let best: [string, RepCounter] | undefined;
    for (const [k, c] of this.counters) {
      if (c.count < RepTracker.MIN_REPS) continue;
      if (!best || swing(best[1]) < swing(c)) best = [k, c];
    }
    if (!best) return undefined;
    const [key, c] = best;
    return { signal: key, count: c.count, low: c.low, high: c.high, secondsSinceLast: t - (c.lastRepAt ?? t) };
  }
}
