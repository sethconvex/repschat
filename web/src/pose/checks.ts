// The checks in ios/PoseChecks (main.swift and repchecks.swift), run on the web's port of the pose
// and rep math, so the browser and the iPhone measure the same. BodyMotion's checks
// (motionchecks.swift) aren't here: the browser doesn't time the coach's voice by reps.
//
//   npx tsx web/src/pose/checks.ts

import { add, measure, medianOf, mul, mid, RepCounter, RepTracker, sub, turnedClockwise, uprightTurns, v2, len, type Joint, type Joints, type PoseMeasures, type Vec2 } from "./math";
import { bestRep, RepPipeline, type AgreementFrame, type FinishedReps, type RepFrame } from "./reps";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(ok ? `ok   ${name}` : `FAIL ${name} ${detail}`);
  if (!ok) failures += 1;
}
const near = (a: number | undefined, b: number, tol = 1.5) => a !== undefined && Math.abs(a - b) <= tol;
const up = v2(0, 1);
const v = v2;
const mapJoints = (j: Joints, f: (p: Vec2) => Vec2): Joints => Object.fromEntries(Object.entries(j).map(([k, p]) => [k, f(p!)]));

// Facing the camera. Their left is on the picture's right (an unmirrored front camera).
function standing(deg = 0): Joints {
  const r = (deg * Math.PI) / 180;
  const s = v(50 * Math.sin(r), 100 + 50 * Math.cos(r));
  const across = v(Math.cos(r), -Math.sin(r));
  return {
    leftHip: v(15, 100),
    rightHip: v(-15, 100),
    leftKnee: v(15, 55),
    rightKnee: v(-15, 55),
    leftAnkle: v(15, 10),
    rightAnkle: v(-15, 10),
    leftShoulder: add(s, mul(across, 20)),
    rightShoulder: sub(s, mul(across, 20)),
    leftElbow: sub(add(s, mul(across, 22)), v(0, 30)),
    rightElbow: sub(sub(s, mul(across, 22)), v(0, 30)),
    leftWrist: sub(add(s, mul(across, 22)), v(0, 55)),
    rightWrist: sub(sub(s, mul(across, 22)), v(0, 55)),
    neck: add(s, v(0, 5)),
    nose: add(s, v(0, 25)),
  };
}

{
  const m = measure({ joints: standing(), up });
  check("standing: torso upright", near(m.torsoFromUpright, 0));
  check("standing: no lean", near(m.lean, 0));
  check("standing: knees straight", near(m.leftKnee, 180) && near(m.rightKnee, 180));
  check("standing: hips straight", near(m.leftHip, 180, 7), `${m.leftHip}`);
  check("standing: body line straight", near(m.bodyLine, 180));
  check("standing: hips 90 above heels", near(m.hipsAboveHeelsCm, 90));
  check("standing: no hip line when upright", m.hipLineCm === undefined);
  check("standing: arms down", (m.leftArm ?? 99) < 15, `${m.leftArm}`);
  check("standing: sees everything", m.missing.length === 0, `${m.missing}`);
}
{
  const m = measure({ joints: standing(28), up });
  check("side bend left: lean +28", near(m.lean, 28), `${m.lean}`);
  const r = measure({ joints: standing(-20), up });
  check("side bend right: lean -20", near(r.lean, -20), `${r.lean}`);
}
{
  const turned = mapJoints(standing(28), (p) => turnedClockwise(p, 1));
  const m = measure({ joints: turned, up: turnedClockwise(up, 1) });
  check("phone sideways: same lean", near(m.lean, 28), `${m.lean}`);
  check("upright turns: up is left", uprightTurns(v(-1, 0.1)) === 1);
  check("upright turns: up is right", uprightTurns(v(1, 0)) === 3);
  check("upright turns: upside down", uprightTurns(v(0.2, -1)) === 2);
  const t = turnedClockwise(v(-1, 0), 1);
  check("turning up left by one is up", t.x === 0 && t.y === 1);
}

function plank(hipY: number): Joints {
  return {
    leftShoulder: v(0, 50),
    leftElbow: v(0, 25),
    leftWrist: v(0, 0),
    leftHip: v(50, hipY),
    leftKnee: v(100, 50),
    leftAnkle: v(150, 50),
    neck: v(-5, 52),
    nose: v(-20, 52),
  };
}
{
  const flat = measure({ joints: plank(50), up });
  check("plank flat: hip line 0", near(flat.hipLineCm, 0));
  check("plank flat: torso lying", near(flat.torsoFromUpright, 90));
  check("plank flat: no lean side on", flat.lean === undefined);
  check("plank flat: arms straight", near(flat.leftElbow, 180));
  const pike = measure({ joints: plank(58), up });
  check("plank pike: hips above line", (pike.hipLineCm ?? 0) > 6, `${pike.hipLineCm}`);
  const sag = measure({ joints: plank(42), up });
  check("plank sag: hips below line", (sag.hipLineCm ?? 0) < -6, `${sag.hipLineCm}`);
  check("plank sag: body line bent", (sag.bodyLine ?? 180) < 170);
  check("plank side on: misses the far side only", flat.missing.length === 0, `${flat.missing}`);
}
{
  const m = measure({
    joints: { leftAnkle: v(0, 0), leftKnee: v(40, 0), leftHip: v(4, 12), leftShoulder: v(52, 8), leftElbow: v(80, 4), leftWrist: v(105, 1), neck: v(56, 8), nose: v(62, 2) },
    up,
  });
  check("child's pose: hips about 12 above heels", near(m.hipsAboveHeelsCm, 12.5, 1), `${m.hipsAboveHeelsCm}`);
  check("child's pose: arms long overhead", (m.leftArm ?? 0) > 160, `${m.leftArm}`);
  check("child's pose: elbows straight", (m.leftElbow ?? 0) > 165, `${m.leftElbow}`);
  check("child's pose: hips folded", (m.leftHip ?? 180) < 50, `${m.leftHip}`);
}
{
  const allFours = (head: number, nose?: number): PoseMeasures => {
    const r = (head * Math.PI) / 180,
      n = ((nose ?? head) * Math.PI) / 180;
    const neck = v(50, 50);
    return measure({
      joints: {
        leftHip: v(0, 50),
        leftKnee: v(0, 0),
        leftShoulder: v(48, 50),
        leftWrist: v(48, 0),
        neck,
        leftEar: add(neck, mul(v(Math.cos(r), Math.sin(r)), 12)),
        nose: add(neck, mul(v(Math.cos(n), Math.sin(n)), 15)),
      },
      up,
    });
  };
  check("cow: head lifted", near(allFours(30).headLift, 30));
  check("cat: head dropped", near(allFours(-35).headLift, -35));
  check("looking at the phone: still lifted", near(allFours(20, -30).headLift, 20), `${allFours(20, -30).headLift}`);
  const t = new RepTracker();
  let time = 0;
  while (time < 26) {
    t.update(allFours(30 * Math.sin((time * 2 * Math.PI) / 4)), time);
    time += 1 / 15;
  }
  const now = t.current(time);
  check("cat-cow: counts head swings", now?.signal === "headLift" && now?.count === 6, JSON.stringify(now));
  while (time < 40) {
    t.update(allFours(0), time);
    time += 1 / 15;
  }
  check("cat-cow: stopping ends the set", t.current(time) === undefined && t.lastSet?.count === 6, JSON.stringify(t.lastSet));
}
{
  const t = new RepTracker();
  let time = 0;
  while (time < 21) {
    t.update(measure({ joints: standing(25 * Math.sin((time * 2 * Math.PI) / 5)), up }), time);
    time += 1 / 15;
  }
  const now = t.current(time);
  check("side bends: counted as lean", now?.signal === "lean" && now?.count === 4, JSON.stringify(now));
  while (time < 35) {
    t.update(measure({ joints: standing(), up }), time);
    time += 1 / 15;
  }
  check("side bends: the set is the lean's", t.lastSet?.signal === "lean" && t.lastSet?.count === 4, JSON.stringify(t.lastSet));
}
{
  const c = new RepCounter(15);
  for (let i = 0; i < 600; i++) c.add(120 + (Math.random() * 8 - 4), i / 15);
  check("still with jitter: no reps", c.count === 0, `${c.count}`);
}
{
  const frames: PoseMeasures[] = Array.from({ length: 9 }, () => ({ lean: 20, missing: [] }));
  frames.push({ lean: 80, missing: [] });
  check("median ignores one bad frame", medianOf(frames)?.lean === 20);
}

// ---------- reps (repchecks.swift) ----------

type SquatRep = { bottomKnee: number; leftLess: number; down: number; up: number; pause: number; lean: number };
const squatRep = (o: Partial<SquatRep> = {}): SquatRep => ({ bottomKnee: 90, leftLess: 0, down: 1.5, up: 1.0, pause: 0.6, lean: 0, ...o });

function squatJoints(knee: number, leftKnee?: number, lean = 0): Joints {
  const leg = (k: number, dx: number) => {
    const bend = ((180 - k) * Math.PI) / 180;
    const shin = bend * 0.45;
    const ankle = v(dx, 10);
    const kneeP = add(ankle, mul(v(Math.sin(shin), Math.cos(shin)), 45));
    const thigh = shin - bend;
    const hip = add(kneeP, mul(v(Math.sin(thigh), Math.cos(thigh)), 45));
    return { ankle, knee: kneeP, hip };
  };
  const r = leg(knee, -2),
    l = leg(leftKnee ?? knee, 2);
  const hips = mul(add(r.hip, l.hip), 0.5);
  const tilt = (((180 - knee) * 0.35 + lean) * Math.PI) / 180;
  const shoulders = add(hips, mul(v(Math.sin(tilt), Math.cos(tilt)), 50));
  return {
    leftAnkle: l.ankle,
    rightAnkle: r.ankle,
    leftKnee: l.knee,
    rightKnee: r.knee,
    leftHip: l.hip,
    rightHip: r.hip,
    leftShoulder: add(shoulders, v(1, 0)),
    rightShoulder: sub(shoulders, v(1, 0)),
    leftElbow: add(shoulders, v(10, -25)),
    rightElbow: add(shoulders, v(8, -25)),
    leftWrist: add(shoulders, v(30, -20)),
    rightWrist: add(shoulders, v(28, -20)),
    neck: add(shoulders, v(0, 5)),
    nose: add(shoulders, v(6, 22)),
  };
}

type SquatFrame = { t: number; joints: Joints; rep?: number; phase: string };

/** SeededRandom in repchecks.swift, the same sequence. */
class SeededRandom {
  private state: bigint;
  private static M = (1n << 64n) - 1n;
  constructor(seed: number) {
    this.state = (BigInt(seed) * 6364136223846793005n + 1442695040888963407n) & SeededRandom.M;
  }
  next() {
    this.state = (this.state * 6364136223846793005n + 1442695040888963407n) & SeededRandom.M;
    return Number(this.state >> 11n) / 2 ** 53;
  }
  gauss() {
    return Math.sqrt(-2 * Math.log(Math.max(this.next(), 1e-12))) * Math.cos(2 * Math.PI * this.next());
  }
}

function squatSet(reps: SquatRep[], o: { start?: number; restAfter?: number; jitter?: number; seed?: number; fps?: number } = {}): SquatFrame[] {
  const { start = 0, restAfter = 12, jitter = 0, seed = 1, fps = 15 } = o;
  const rng = new SeededRandom(seed);
  const out: SquatFrame[] = [];
  let t = start;
  const dt = 1 / fps;
  const emit = (knee: number, leftLess: number, lean: number, rep: number | undefined, phase: string) => {
    let j = squatJoints(knee, knee + leftLess, lean);
    if (jitter > 0) j = mapJoints(j, (p) => add(p, v(rng.gauss() * jitter, rng.gauss() * jitter)));
    out.push({ t, joints: j, rep, phase });
    t += dt;
  };
  for (let i = 0; i < Math.floor(1.5 * fps); i++) emit(180, 0, 0, undefined, "top");
  reps.forEach((r, i) => {
    for (let k = 0; k < Math.floor(r.pause * fps); k++) emit(180, 0, 0, undefined, "top");
    const n = Math.floor(r.down * fps);
    for (let k = 0; k < n; k++) {
      const u = (1 - Math.cos((Math.PI * k) / n)) / 2;
      emit(180 - (180 - r.bottomKnee) * u, r.leftLess * u, r.lean * u, i + 1, "down");
    }
    for (let k = 0; k < 2; k++) emit(r.bottomKnee, r.leftLess, r.lean, i + 1, "bottom");
    const m = Math.floor(r.up * fps);
    for (let k = 0; k <= m; k++) {
      const u = (1 - Math.cos((Math.PI * k) / m)) / 2;
      emit(r.bottomKnee + (180 - r.bottomKnee) * u, r.leftLess * (1 - u), r.lean * (1 - u), i + 1, "up");
    }
  });
  for (let i = 0; i < Math.floor(restAfter * fps); i++) emit(180, 0, 0, undefined, "top");
  return out;
}

const frameOf = (f: SquatFrame): RepFrame => ({ t: f.t, measures: measure({ joints: f.joints, up }), joints: f.joints, up });

function run(frames: SquatFrame[], p: RepPipeline, rival?: (f: SquatFrame) => Joints | undefined) {
  const sets: FinishedReps[] = [];
  const mid: Array<[SquatFrame, boolean, boolean]> = [];
  for (const f of frames) {
    const rf = frameOf(f);
    if (rival) {
      const ms: AgreementFrame["measures"] = { vision: rf.measures };
      const j = rival(f);
      if (j) ms.yolo = measure({ joints: j, up });
      p.addAgreement({ t: f.t, primary: "vision", measures: ms });
    }
    const s = p.add(rf);
    if (s) sets.push(s);
    mid.push([f, p.midRep, p.still]);
  }
  return { sets, mid };
}

const repeat = (n: number, r = squatRep()) => Array.from({ length: n }, () => ({ ...r }));

{
  const p = new RepPipeline();
  const { sets, mid } = run(squatSet(repeat(5)), p);
  check("squat: one set", sets.length === 1, `${sets.length}`);
  const reps = sets[0]?.reps ?? [];
  check("squat: five reps", reps.length === 5, `${reps.length} on ${sets[0]?.signal}`);
  check("squat: numbered from 1", reps.map((r) => r.index).join() === "1,2,3,4,5");
  check("squat: moving point is the hips or shoulders", reps.every((r) => r.movingPoint === "hips" || r.movingPoint === "shoulders"), `${reps.map((r) => r.movingPoint)}`);
  check("squat: lowering about 1.5 s", reps.every((r) => r.eccentricSec > 1.0 && r.eccentricSec < 1.7), `${reps.map((r) => r.eccentricSec)}`);
  check("squat: lifting about 1.0 s", reps.every((r) => r.concentricSec > 0.6 && r.concentricSec < 1.2), `${reps.map((r) => r.concentricSec)}`);
  check("squat: lowering slower than lifting", reps.every((r) => r.eccentricSec > r.concentricSec * 1.2));
  check("squat: depth in torso lengths", reps.every((r) => r.depth > 0.4 && r.depth < 1.5), `${reps.map((r) => r.depth)}`);
  const depths = reps.map((r) => r.depth);
  check("squat: same depth each rep", Math.max(...depths) - Math.min(...depths) < 0.05, `${depths}`);
  check("squat: no asymmetry", reps.every((r) => (r.asymmetry ?? 1) < 0.05), `${reps.map((r) => r.asymmetry)}`);
  check("squat: no doubts", reps.every((r) => !r.doubts.length), JSON.stringify(reps.map((r) => r.doubts)));
  check("squat: rep 1 has no drift, later ones near 0", reps[0]?.drift === undefined && reps.slice(1).every((r) => Object.values(r.drift ?? {}).every((d) => Math.abs(d) < 3)));
  check("squat: no engine agreement without compare", reps.every((r) => r.engineAgreement === undefined));
  const later = mid.filter(([f]) => (f.rep ?? 0) >= 2);
  const moving = later.filter(([f]) => f.phase === "down" || f.phase === "up" || f.phase === "bottom");
  const midShare = moving.filter((x) => x[1]).length / Math.max(1, moving.length);
  check("live: mid-rep most of the way down and up", midShare > 0.6, `${midShare}`);
  const tops = mid.filter(([f]) => f.phase === "top" && f.t > 4);
  const falseMid = tops.filter((x) => x[1]).length / Math.max(1, tops.length);
  check("live: not mid-rep at the top", falseMid < 0.15, `${falseMid}`);
  const stillTop = mid.filter(([f]) => f.phase === "top" && f.t > 20);
  check("live: still while standing after the set", stillTop.every((x) => x[2]), `${stillTop.filter((x) => !x[2]).length} not still`);
  check("live: never both mid-rep and still on the way down", later.filter(([f, m, s]) => f.phase === "down" && m && s).length < 2);
}
{
  const p = new RepPipeline();
  const reps = run(squatSet(Array.from({ length: 6 }, (_, i) => squatRep({ up: 0.8 + 0.16 * i }))), p).sets[0]?.reps ?? [];
  const vs = reps.map((r) => r.meanConcentricVelocity);
  check("fatigue: six reps", reps.length === 6, `${reps.length}`);
  check("fatigue: velocity falls rep to rep", vs.slice(1).every((x, i) => x < vs[i] * 1.02), `${vs}`);
  check("fatigue: last rep at least 35% slower", (vs.at(-1) ?? 1) < 0.65 * (vs[0] ?? 0), `${vs}`);
}
{
  const p = new RepPipeline();
  const set = repeat(5);
  set[2].bottomKnee = 150;
  const reps = run(squatSet(set), p).sets[0]?.reps ?? [];
  check("half rep: not counted", reps.length === 4, `${reps.length}`);
  check("half rep: the next rep has swingBefore, others clean", reps.map((r) => r.doubts.includes("swingBefore")).join() === "false,false,true,false", JSON.stringify(reps.map((r) => r.doubts)));
}
{
  const p = new RepPipeline();
  const reps = run(squatSet(repeat(4, squatRep({ leftLess: 20 }))), p).sets[0]?.reps ?? [];
  check("asymmetry: about 0.22", reps.length === 4 && reps.every((r) => Math.abs((r.asymmetry ?? 0) - 20 / 90) < 0.05), `${reps.map((r) => r.asymmetry)}`);
}
{
  const p = new RepPipeline();
  const reps = run(squatSet(Array.from({ length: 5 }, (_, i) => squatRep({ lean: 4 * i }))), p).sets[0]?.reps ?? [];
  const d = reps.map((r) => r.drift?.torsoFromUpright).filter((x): x is number => x !== undefined);
  check("drift: torso drift grows to about 16°", d.length === 4 && Math.abs((d.at(-1) ?? 0) - 16) < 3 && d.slice(1).every((x, i) => x > d[i]), `${d}`);
}
{
  const p = new RepPipeline();
  const reps = run(squatSet(repeat(6), { jitter: 1.0, seed: 7 }), p).sets[0]?.reps ?? [];
  check("jitter: six reps", reps.length === 6, `${reps.length}`);
  check("jitter: phases still close", reps.every((r) => r.eccentricSec > 0.9 && r.eccentricSec < 1.9 && r.concentricSec > 0.5 && r.concentricSec < 1.4));
}
{
  const p = new RepPipeline();
  const frames = squatSet(repeat(4));
  const reps =
    run(frames, p, (f) => {
      if (f.rep !== 3) return f.joints;
      const knee = measure({ joints: f.joints, up }).leftKnee ?? 180;
      return squatJoints(180 - (180 - knee) / 2);
    }).sets[0]?.reps ?? [];
  check("compare: four reps", reps.length === 4, `${reps.length}`);
  const a = reps.map((r) => r.engineAgreement ?? -1);
  check("compare: agreeing reps near 1", [0, 1, 3].every((i) => i < a.length && a[i] > 0.9), `${a}`);
  check("compare: rep 3 low and in doubt", a.length === 4 && a[2] < 0.6 && reps[2].doubts.includes("enginesDisagree"), `${a}`);
}
{
  const p = new RepPipeline();
  const frames = squatSet(repeat(4));
  const i = frames.findIndex((f) => f.rep === 2 && f.phase === "bottom");
  if (i >= 0) frames.splice(Math.max(0, i - 5), i + 3 - Math.max(0, i - 5) + 1);
  const reps = run(frames, p).sets[0]?.reps ?? [];
  check("gap: rep 2 in doubt", reps.length === 4 && reps[1].doubts.includes("trackingGaps") && !reps[0].doubts.length, JSON.stringify(reps.map((r) => r.doubts)));
}
{
  const p = new RepPipeline();
  const first = squatSet(repeat(3), { restAfter: 15 });
  const second = squatSet(repeat(3), { start: (first.at(-1)?.t ?? 0) + 1 / 15 });
  const { sets, mid } = run([...first, ...second], p);
  check("two sets", sets.length === 2 && sets.every((s) => s.reps.length === 3), `${sets.map((s) => s.reps.length)}`);
  const rep1 = mid.filter(([f]) => f.t > (first.at(-1)?.t ?? 0) && f.rep === 1 && f.phase !== "top");
  check("set 2 rep 1 followed live", rep1.filter((x) => x[1]).length / Math.max(1, rep1.length) > 0.6);
}
{
  const p = new RepPipeline();
  const frames = squatSet(repeat(4), { restAfter: 1 });
  run(frames, p);
  const flushed = p.flush((frames.at(-1)?.t ?? 0) + 0.1);
  check("stop: flushes the set under way", flushed?.reps.length === 4, `${flushed?.reps.length}`);
}
{
  const p = new RepPipeline();
  const set = repeat(5, squatRep({ bottomKnee: 100 }));
  set[1].bottomKnee = 85;
  set[3].bottomKnee = 75;
  set[3].up = 3.0;
  const reps = run(squatSet(set), p).sets[0]?.reps ?? [];
  check("best rep: rep 2 (deepest that wasn't a grind)", bestRep(reps)?.index === 2, `${bestRep(reps)?.index}`);
}
{
  const p = new RepPipeline();
  const { sets, mid } = run(squatSet([], { restAfter: 30, jitter: 1.0, seed: 3 }), p);
  check("still: no sets, never mid-rep", !sets.length && !mid.some((x) => x[1]));
}

// The sides of a mirrored picture swap back (rtmpose.ts names joints as the picture shows them).
{
  const j: Joints = { leftHip: v(10, 0) };
  const k = Object.keys(j)[0] as Joint;
  check("joint names are the person's own", k === "leftHip" && len(mid({ joints: j, up }, "leftHip", "rightHip")!) === 10);
}

console.log(failures === 0 ? "All pose checks passed." : `${failures} pose checks failed.`);
if (failures) process.exit(1);
