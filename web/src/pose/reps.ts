// Each rep's numbers, from the frames the rep counter saw: a port of ios/Coach/RepMath.swift and
// the set upload in ios/Coach/RepLive.swift, in the shape convex/repShape.ts takes (depth,
// lowering and lifting times, concentric speed, asymmetry, drift). Change the two together;
// web/src/pose/checks.ts runs ios/PoseChecks/repchecks.swift's checks on this.

import {
  dot,
  len,
  mid,
  RepTracker,
  SIGNALS,
  sub,
  unit,
  v2,
  type FinishedSet,
  type Joint,
  type Joints,
  type PoseMeasures,
  type Vec2,
} from "./math";

/** One frame the engine found a person in: the measures, the joints in square units, and up. */
export type RepFrame = {
  t: number;
  measures: PoseMeasures;
  joints: Joints;
  up: Vec2;
  /** Each rep signal's value, smoothed the way RepCounter smooths it. */
  smooth?: Record<string, number>;
};

/** One frame every engine looked at (compare mode): each engine's measures. */
export type AgreementFrame = { t: number; primary: string; measures: Record<string, PoseMeasures> };

/** Why a rep's numbers may be off (convex/repShape.ts takes these). */
export type Doubt = "swingBefore" | "trackingGaps" | "enginesDisagree" | "quick" | "noTop";

export type RepFeatures = {
  index: number;
  signal: string;
  startT: number;
  turnT: number;
  endT: number;
  /** Range of motion of the moving point, in torso lengths. */
  depth: number;
  eccentricSec: number;
  concentricSec: number;
  meanConcentricVelocity: number;
  asymmetry?: number;
  drift?: Record<string, number>;
  engineAgreement?: number;
  doubts: Doubt[];
  torso: number;
  movingPoint: string;
  signalRange: number;
  turnAngles: Record<string, number>;
  frames: RepFrame[];
};

function sides(signal: string, m: PoseMeasures): [number | undefined, number | undefined] | undefined {
  switch (signal) {
    case "knee":
      return [m.leftKnee, m.rightKnee];
    case "hip":
      return [m.leftHip, m.rightHip];
    case "elbow":
      return [m.leftElbow, m.rightElbow];
    case "arm":
      return [m.leftArm, m.rightArm];
    default:
      return undefined;
  }
}

export function signalValue(signal: string, m: PoseMeasures) {
  return SIGNALS.find((s) => s.key === signal)?.value(m);
}

const DRIFT_ANGLES = ["leftKnee", "rightKnee", "leftHip", "rightHip", "leftElbow", "rightElbow", "leftArm", "rightArm", "torsoFromUpright"] as const;

const POINTS: Array<[string, Joint, Joint]> = [
  ["hips", "leftHip", "rightHip"],
  ["shoulders", "leftShoulder", "rightShoulder"],
  ["wrists", "leftWrist", "rightWrist"],
  ["elbows", "leftElbow", "rightElbow"],
];

export function point(f: RepFrame, l: Joint, r: Joint) {
  return mid({ joints: f.joints, up: f.up }, l, r);
}

export function torsoOf(f: RepFrame): number | undefined {
  const p = { joints: f.joints, up: f.up };
  const s = mid(p, "leftShoulder", "rightShoulder") ?? f.joints.neck;
  const h = mid(p, "leftHip", "rightHip") ?? f.joints.root;
  if (!s || !h) return undefined;
  const d = len(sub(s, h));
  return d > 0 ? d : undefined;
}

export function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 === 1 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Index of the smallest by `key`, the first on ties (Swift's min(by:)). */
function argmin<T>(xs: T[], key: (x: T) => number) {
  let best = -1;
  for (let i = 0; i < xs.length; i++) if (best < 0 || key(xs[i]) < key(xs[best])) best = i;
  return best;
}

/** The middle of a point's positions over the frames nearest `t`. */
function position(frames: RepFrame[], t: number, l: Joint, r: Joint, n = 1): Vec2 | undefined {
  const i = argmin(
    frames.map((_, k) => k),
    (k) => Math.abs(frames[k].t - t),
  );
  if (i < 0) return undefined;
  const ps = frames
    .slice(Math.max(0, i - n), Math.min(frames.length - 1, i + n) + 1)
    .map((f) => point(f, l, r))
    .filter((p): p is Vec2 => !!p);
  const x = median(ps.map((p) => p.x)),
    y = median(ps.map((p) => p.y));
  return ps.length && x !== undefined && y !== undefined ? v2(x, y) : undefined;
}

/** One rep from the frames, or undefined when they don't hold a whole rep. */
export function features(signal: string, frames: RepFrame[], agreement: AgreementFrame[], index: number, first?: RepFeatures): RepFeatures | undefined {
  const fs = frames.filter((f) => f.smooth?.[signal] !== undefined);
  if (fs.length < 4) return undefined;
  const v = (i: number) => fs[i].smooth![signal];
  const idx = fs.map((_, i) => i);
  const turn = argmin(idx, v);
  if (!(turn > 0 && turn < fs.length - 1)) return undefined;
  const low = v(turn);
  const topBefore = Math.max(...idx.slice(0, turn).map(v));
  const topAfter = Math.max(...idx.slice(turn + 1).map(v));
  const range = Math.min(topBefore, topAfter) - low;
  if (!(range > 0)) return undefined;
  let start = turn;
  while (start > 0 && v(start) < low + 0.9 * (topBefore - low)) start -= 1;
  let end = turn;
  let reachedTop = false;
  while (end < fs.length - 1) {
    end += 1;
    if (v(end) >= low + 0.9 * (topAfter - low)) {
      reachedTop = true;
      break;
    }
  }
  const rep = fs.slice(start, end + 1);
  const t0 = fs[start].t,
    t1 = fs[turn].t,
    t2 = fs[end].t;
  if (!(t2 > t0)) return undefined;

  const torso = median(rep.map(torsoOf).filter((x): x is number => x !== undefined));
  if (torso === undefined) return undefined;

  // The moving point: whichever of hips, shoulders, wrists, elbows went furthest to the turnaround.
  let best: { name: string; p0: Vec2; p1: Vec2; p2: Vec2 } | undefined;
  for (const [name, l, r] of POINTS) {
    const p0 = position(rep, t0, l, r),
      p1 = position(rep, t1, l, r),
      p2 = position(rep, t2, l, r);
    if (!p0 || !p1 || !p2) continue;
    if (!best || len(sub(p1, p0)) > len(sub(best.p1, best.p0))) best = { name, p0, p1, p2 };
  }
  if (!best) return undefined;
  const mp = best;
  const down = len(sub(mp.p1, mp.p0)),
    up = len(sub(mp.p2, mp.p1));
  const upDir = unit(len(fs[turn].up) > 0 ? fs[turn].up : v2(0, 1));
  const firstHalfLowers = dot(sub(mp.p1, mp.p0), upDir) <= 0;
  const ecc = firstHalfLowers ? t1 - t0 : t2 - t1;
  const con = firstHalfLowers ? t2 - t1 : t1 - t0;
  const conDist = (firstHalfLowers ? up : down) / torso;
  const depth = Math.max(down, up) / torso;

  let asymmetry: number | undefined;
  if (sides(signal, rep[0].measures)) {
    const ls = rep.map((f) => sides(signal, f.measures)?.[0]).filter((x): x is number => x !== undefined);
    const rs = rep.map((f) => sides(signal, f.measures)?.[1]).filter((x): x is number => x !== undefined);
    if (ls.length * 10 >= rep.length * 6 && rs.length * 10 >= rep.length * 6) {
      const l = Math.max(...ls) - Math.min(...ls),
        r = Math.max(...rs) - Math.min(...rs);
      if (Math.max(l, r) > 0) asymmetry = Math.abs(l - r) / Math.max(l, r);
    }
  }

  const turnAngles: Record<string, number> = {};
  const near = fs.slice(Math.max(0, turn - 1), Math.min(fs.length - 1, turn + 1) + 1);
  for (const name of DRIFT_ANGLES) {
    const m = median(near.map((f) => f.measures[name]).filter((x): x is number => x !== undefined));
    if (m !== undefined) turnAngles[name] = m;
  }
  let drift: Record<string, number> | undefined;
  if (first) {
    const d: Record<string, number> = {};
    for (const [k, a] of Object.entries(turnAngles)) if (first.turnAngles[k] !== undefined) d[k] = a - first.turnAngles[k];
    drift = Object.keys(d).length ? d : undefined;
  }

  let agreementScore: number | undefined;
  const af = agreement.filter((f) => f.t >= t0 && f.t <= t2);
  if (af.length >= 3 && af[0].primary) {
    const primary = af[0].primary;
    const scores: number[] = [];
    const series = (e: string) =>
      af.flatMap((f) => {
        const m = f.measures[e];
        const x = m && signalValue(signal, m);
        return x !== undefined ? [[f.t, x] as [number, number]] : [];
      });
    const pv = series(primary);
    const engines = new Set(af.flatMap((f) => Object.keys(f.measures)));
    engines.delete(primary);
    if (pv.length >= 3) {
      const pRange = Math.max(...pv.map((p) => p[1])) - Math.min(...pv.map((p) => p[1]));
      const pTurn = pv[argmin(pv, (p) => p[1])][0];
      for (const e of engines) {
        const ev = series(e);
        if (ev.length * 2 < af.length) {
          scores.push(0);
          continue;
        }
        const eRange = Math.max(...ev.map((p) => p[1])) - Math.min(...ev.map((p) => p[1]));
        const eTurn = ev[argmin(ev, (p) => p[1])][0];
        const rangeMatch = Math.max(pRange, eRange) > 0 ? Math.min(pRange, eRange) / Math.max(pRange, eRange) : 1;
        const timeMatch = Math.max(0, 1 - (2 * Math.abs(eTurn - pTurn)) / (t2 - t0));
        scores.push(rangeMatch * timeMatch);
      }
    }
    agreementScore = scores.length ? Math.min(...scores) : undefined;
  }

  const doubts: Doubt[] = [];
  if (start > 1) {
    const before = idx.slice(0, start).map(v);
    const i = argmin(before, (x) => x);
    if (i > 0 && i < before.length - 1 && Math.min(Math.max(...before.slice(0, i)), Math.max(...before.slice(i))) - before[i] > 0.25 * range) {
      doubts.push("swingBefore");
    }
  }
  let gap = 0;
  for (let i = 1; i < rep.length; i++) gap = Math.max(gap, rep[i].t - rep[i - 1].t);
  if (gap > 0.4) doubts.push("trackingGaps");
  if (agreementScore !== undefined && agreementScore < 0.6) doubts.push("enginesDisagree");
  if (t2 - t0 < 0.5) doubts.push("quick");
  if (!reachedTop) doubts.push("noTop");

  return {
    index,
    signal,
    startT: t0,
    turnT: t1,
    endT: t2,
    depth,
    eccentricSec: ecc,
    concentricSec: con,
    meanConcentricVelocity: con > 0 ? conDist / con : 0,
    ...(asymmetry !== undefined ? { asymmetry } : {}),
    ...(drift ? { drift } : {}),
    ...(agreementScore !== undefined ? { engineAgreement: agreementScore } : {}),
    doubts,
    torso,
    movingPoint: mp.name,
    signalRange: range,
    turnAngles,
    frames: rep,
  };
}

// ---------- Following reps live ----------

/** Keeps the last few seconds of frames, cuts each rep the counter counts out of them. */
export class RepAnalyzer {
  static readonly KEEP = 20;
  static readonly SETTLE = 0.8;

  frames: RepFrame[] = [];
  private agreement: AgreementFrame[] = [];
  private ema: Record<string, number> = {};
  private lastEnd: Record<string, number> = {};
  private pending: Record<string, number> = {};
  reps: Record<string, RepFeatures[]> = {};
  private lastFire = -Infinity;
  lead: string | undefined;
  expectedRange: number | undefined;
  repStart: RepFrame | undefined;

  add(input: RepFrame, fired: string[]): RepFeatures[] {
    const f: RepFrame = { ...input, smooth: { ...(input.smooth ?? {}) } };
    for (const s of SIGNALS) {
      const raw = s.value(f.measures);
      if (raw === undefined) continue;
      const v = this.ema[s.key] !== undefined ? this.ema[s.key] + 0.35 * (raw - this.ema[s.key]) : raw;
      this.ema[s.key] = v;
      f.smooth![s.key] = v;
    }
    this.frames.push(f);
    this.frames = this.frames.filter((x) => !(x.t < f.t - RepAnalyzer.KEEP));
    this.agreement = this.agreement.filter((x) => !(x.t < f.t - RepAnalyzer.KEEP));
    for (const s of fired) if (this.pending[s] === undefined) this.pending[s] = f.t;
    if (fired.length) this.lastFire = f.t;

    const done: RepFeatures[] = [];
    for (const [s, at] of Object.entries(this.pending)) {
      const since = this.frames.filter((x) => x.t >= at).map((x) => x.smooth?.[s]).filter((x): x is number => x !== undefined);
      const range = this.reps[s]?.at(-1)?.signalRange ?? 10;
      const settled = f.t - at >= RepAnalyzer.SETTLE || (since.length >= 2 && since.at(-1)! < Math.max(...since) - 0.05 * range);
      if (settled) {
        const r = this.cut(s, f.t);
        if (r) done.push(r);
        delete this.pending[s];
      }
    }
    this.follow(f, fired);
    return done;
  }

  addAgreement(a: AgreementFrame) {
    this.agreement.push(a);
  }

  private cut(s: string, t: number): RepFeatures | undefined {
    const from = this.lastEnd[s] ?? t - 8;
    const seg = this.frames.filter((f) => f.t >= from && f.t <= t);
    const list = this.reps[s] ?? [];
    const r = features(s, seg, this.agreement, list.length + 1, list[0]);
    if (!r) return undefined;
    const torsos = [...list.map((x) => x.torso), r.torso];
    const mean = torsos.reduce((a, b) => a + b, 0) / torsos.length;
    r.depth *= r.torso / mean;
    r.meanConcentricVelocity *= r.torso / mean;
    this.lastEnd[s] = r.endT;
    this.reps[s] = [...list, r];
    return r;
  }

  endSet(signal: string | undefined): RepFeatures[] {
    const t = this.frames.at(-1)?.t ?? 0;
    for (const s of Object.keys(this.pending)) this.cut(s, t);
    const out = signal ? (this.reps[signal] ?? []) : [];
    this.reps = {};
    this.pending = {};
    this.lastEnd = {};
    this.repStart = undefined;
    return out;
  }

  get leadRange(): number | undefined {
    if (!this.lead) return undefined;
    return median((this.reps[this.lead] ?? []).map((r) => r.signalRange)) ?? this.expectedRange;
  }

  private follow(f: RepFrame, fired: string[]) {
    const lead = this.lead,
      range = this.leadRange;
    const v = lead ? f.smooth?.[lead] : undefined;
    if (!lead || range === undefined || !(range > 0) || v === undefined) {
      this.repStart = undefined;
      return;
    }
    if (fired.includes(lead)) {
      this.repStart = undefined;
      return;
    }
    if (this.repStart) {
      if (f.t - this.repStart.t > 8) this.repStart = undefined;
      return;
    }
    if (this.pending[lead] !== undefined) return;
    const top = this.recentMax(lead, Math.max(f.t - 1.5, this.lastEnd[lead] ?? -Infinity));
    if (top !== undefined && v < top - 0.1 * range) this.repStart = f;
  }

  private recentMax(s: string, since: number) {
    const vs = this.frames.filter((f) => f.t >= since).map((f) => f.smooth?.[s]).filter((x): x is number => x !== undefined);
    return vs.length ? Math.max(...vs) : undefined;
  }

  get midRep() {
    return this.repStart !== undefined;
  }

  still(window = 0.4): boolean {
    const lead = this.lead,
      range = this.leadRange,
      t = this.frames.at(-1)?.t;
    if (!lead || range === undefined || t === undefined) return false;
    const vs = this.frames.filter((f) => f.t >= t - window).map((f) => f.smooth?.[lead]).filter((x): x is number => x !== undefined);
    const first = this.frames[0]?.t;
    if (vs.length < 3 || first === undefined || !(t - first >= window)) return false;
    return Math.max(...vs) - Math.min(...vs) < 0.08 * range;
  }

  sinceLastRep(t: number) {
    return t - this.lastFire;
  }

  get busiest(): string | undefined {
    const minRange = (s: string) => SIGNALS.find((x) => x.key === s)?.minRange ?? 1;
    let best: [string, RepFeatures[]] | undefined;
    for (const e of Object.entries(this.reps)) {
      if (!e[1].length) continue;
      if (!best) {
        best = e;
        continue;
      }
      const [a, b] = [best, e];
      const less =
        a[1].length !== b[1].length
          ? a[1].length < b[1].length
          : (a[1].at(-1)?.signalRange ?? 0) / minRange(a[0]) < (b[1].at(-1)?.signalRange ?? 0) / minRange(b[0]);
      if (less) best = e;
    }
    return best?.[0];
  }
}

// ---------- Ghost (the best rep, for choosing one; the browser doesn't draw it) ----------

/** The best of a set's reps: the deepest with no doubts and a lift at least 70% of the median speed. */
export function bestRep(reps: RepFeatures[]): RepFeatures | undefined {
  const medV = median(reps.map((r) => r.meanConcentricVelocity));
  if (medV === undefined) return undefined;
  const ok = reps.filter((r) => !r.doubts.length && r.meanConcentricVelocity >= 0.7 * medV && r.frames.length >= 4);
  let best: RepFeatures | undefined;
  for (const r of ok) if (!best || best.depth < r.depth) best = r;
  return best;
}

// ---------- The whole path ----------

export type FinishedReps = { signal: string; reps: RepFeatures[] };

/** The rep counter and the analyzer together: frames in, a finished set's reps out. */
export class RepPipeline {
  tracker = new RepTracker();
  analyzer = new RepAnalyzer();
  private previous: { signal: string; range: number | undefined; at: number } | undefined;

  get midRep() {
    return this.analyzer.midRep;
  }
  get still() {
    return this.analyzer.still();
  }

  add(f: RepFrame): FinishedReps | undefined {
    const before = this.tracker.lastSet;
    this.tracker.update(f.measures, f.t);
    this.analyzer.add(f, this.tracker.fired);
    let finished: FinishedReps | undefined;
    const set = this.tracker.lastSet;
    if (set && !sameSet(set, before)) {
      finished = this.finish(set.signal, f.t);
    } else if (this.analyzer.sinceLastRep(f.t) > RepTracker.SET_GAP && !this.tracker.current(f.t) && Object.keys(this.analyzer.reps).length) {
      this.analyzer.endSet(undefined);
    }
    const recent = this.previous && f.t - this.previous.at < 300 ? this.previous : undefined;
    const lead = this.tracker.current(f.t)?.signal ?? this.analyzer.busiest ?? recent?.signal;
    this.analyzer.lead = lead;
    this.analyzer.expectedRange = lead && recent?.signal === lead ? recent.range : undefined;
    return finished;
  }

  addAgreement(a: AgreementFrame) {
    this.analyzer.addAgreement(a);
  }

  /** The camera is stopping: the set under way, if it's one. */
  flush(t: number): FinishedReps | undefined {
    const now = this.tracker.current(t);
    const out = now ? this.finish(now.signal, t) : (this.analyzer.endSet(undefined), undefined);
    this.tracker = new RepTracker();
    return out;
  }

  private finish(signal: string, t: number): FinishedReps | undefined {
    const range = median((this.analyzer.reps[signal] ?? []).map((r) => r.signalRange));
    const reps = this.analyzer.endSet(signal);
    this.previous = { signal, range, at: t };
    return reps.length ? { signal, reps } : undefined;
  }
}

function sameSet(a: FinishedSet, b: FinishedSet | undefined) {
  return !!b && a.signal === b.signal && a.count === b.count && a.endedAt === b.endedAt;
}

/** One set as reps:recordReps takes it (ios/Coach/RepLive.swift, RepRows.args). `toEpochMs` turns a frame time into ms since epoch. */
export function repRows(set: FinishedReps, clientSetId: string, engine: string, build: string, toEpochMs: (t: number) => number) {
  const clamp = (x: number, lo: number, hi: number) => (Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : lo);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    clientSetId,
    engine,
    build,
    source: "live" as const,
    signal: set.signal,
    reps: set.reps.slice(0, 100).map((r) => {
      const start = Math.round(toEpochMs(r.startT));
      const row: {
        index: number;
        startedAt: number;
        endedAt: number;
        depth: number;
        eccentricSec: number;
        concentricSec: number;
        meanConcentricVelocity: number;
        asymmetry?: number;
        engineAgreement?: number;
        drift?: Record<string, number>;
        doubts?: Doubt[];
      } = {
        index: r.index,
        startedAt: start,
        endedAt: Math.min(start + 60_000, Math.max(start, Math.round(toEpochMs(r.endT)))),
        depth: r3(clamp(r.depth, 0, 10)),
        eccentricSec: r3(clamp(r.eccentricSec, 0, 30)),
        concentricSec: r3(clamp(r.concentricSec, 0, 30)),
        meanConcentricVelocity: r3(clamp(r.meanConcentricVelocity, 0, 20)),
      };
      if (r.asymmetry !== undefined && Number.isFinite(r.asymmetry)) row.asymmetry = r3(clamp(r.asymmetry, 0, 1));
      if (r.engineAgreement !== undefined && Number.isFinite(r.engineAgreement)) row.engineAgreement = r3(clamp(r.engineAgreement, 0, 1));
      if (r.drift) {
        const out: Record<string, number> = {};
        for (const [k, x] of Object.entries(r.drift).slice(0, 20)) if (Number.isFinite(x)) out[k] = Math.round(clamp(x, -180, 180) * 10) / 10;
        if (Object.keys(out).length) row.drift = out;
      }
      if (r.doubts.length) row.doubts = r.doubts;
      return row;
    }),
  };
}

