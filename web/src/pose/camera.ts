// The browser's camera form check: RTMPose on each camera frame, the same measures, rep counting
// and once-a-second reading as the iPhone (ios/Coach/BodyPose.swift, PoseCapture), sent to the same
// functions (pose:report, pose:stop, reps:recordReps). No picture leaves the browser: only numbers.

import { COCO17, measure, medianOf, otherSide, RepTracker, v2, type Joint, type Joints, type PoseMeasures, type RepReport, type Vec2 } from "./math";
import { RepPipeline, repRows, type FinishedReps } from "./reps";
import { MIN_CONFIDENCE, RTMPose, type Keypoint } from "./rtmpose";

/** pose:report's reading (convex/poseShape.ts). */
export type Reading = {
  seen: boolean;
  secondsSinceSeen?: number;
  debug?: string;
  missing: string[];
  measures: Record<string, number>;
  reps?: { signal: string; count: number; low: number; high: number; secondsSinceLast: number };
  lastSet?: { signal: string; count: number; secondsAgo: number };
};

export type RecordArgs = ReturnType<typeof repRows>;

/** Joints for the overlay, 0...1 of the picture from the top left (unmirrored). */
export type Skeleton = Partial<Record<Joint, { x: number; y: number }>>;

export const BONES: Array<[Joint, Joint]> = [
  ["leftShoulder", "rightShoulder"],
  ["leftShoulder", "leftElbow"],
  ["leftElbow", "leftWrist"],
  ["rightShoulder", "rightElbow"],
  ["rightElbow", "rightWrist"],
  ["leftShoulder", "leftHip"],
  ["rightShoulder", "rightHip"],
  ["leftHip", "rightHip"],
  ["leftHip", "leftKnee"],
  ["leftKnee", "leftAnkle"],
  ["rightHip", "rightKnee"],
  ["rightKnee", "rightAnkle"],
  ["neck", "nose"],
];

/** A finished movement is mentioned for this long after it stops. */
const LAST_SET_FOR = 300;
/** The iPhone looks at most 30 frames a second. */
const MIN_FRAME_GAP = 1 / 30;

export type CameraStatus = {
  state: "loading" | "looking" | "seeing";
  /** Loading the model, 0...1. */
  progress?: number;
  reps: number;
  /** Frames looked at per second, and ms per frame in the model. */
  fps: number;
  ms: number;
  backend?: string;
  lostFor?: number;
};

export type Hooks = {
  report: (r: Reading) => Promise<unknown>;
  stop: () => Promise<unknown>;
  recordReps: (a: RecordArgs) => Promise<unknown>;
  onSkeleton: (s: Skeleton | null) => void;
  onStatus: (s: CameraStatus) => void;
};

const round = (x: number) => Math.round(x * 10) / 10;

/** One second of measuring as pose:report takes it (PoseReading.convex): rounded, nothing missing as null. */
export function toReading(seen: boolean, m: PoseMeasures, secondsSinceSeen: number | undefined, debug: string, reps: RepReport | undefined, lastSet: Reading["lastSet"]): Reading {
  const measures: Record<string, number> = {};
  for (const [k, v] of Object.entries(m)) if (k !== "missing" && typeof v === "number" && Number.isFinite(v)) measures[k] = round(v);
  const out: Reading = { seen, missing: m.missing, measures, debug };
  if (secondsSinceSeen !== undefined) out.secondsSinceSeen = round(secondsSinceSeen);
  if (reps) out.reps = { signal: reps.signal, count: reps.count, low: round(reps.low), high: round(reps.high), secondsSinceLast: round(reps.secondsSinceLast) };
  if (lastSet) out.lastSet = { signal: lastSet.signal, count: lastSet.count, secondsAgo: round(lastSet.secondsAgo) };
  return out;
}

/**
 * The joints PoseMath takes from one frame's keypoints (PoseKeypoints.confident and .frame):
 * only the confident ones, neck and root between the shoulders and hips, in square units with y
 * up. `mirrored` swaps the sides back for a mirrored picture (the camera's own frames aren't).
 */
export function jointsFrom(points: Keypoint[], W: number, H: number, mirrored = false): { joints: Joints; skeleton: Skeleton } {
  const good: Partial<Record<Joint, Keypoint>> = {};
  points.forEach((p, i) => {
    const j = COCO17[i];
    if (j && p.score >= MIN_CONFIDENCE) good[j] = p;
  });
  const between = (a: Joint, b: Joint) => {
    const p = good[a],
      q = good[b];
    return p && q ? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, score: Math.min(p.score, q.score) } : undefined;
  };
  good.neck = between("leftShoulder", "rightShoulder");
  good.root = between("leftHip", "rightHip");
  const joints: Joints = {};
  const skeleton: Skeleton = {};
  for (const [k, p] of Object.entries(good) as Array<[Joint, Keypoint | undefined]>) {
    if (!p) continue;
    const x = mirrored ? W - p.x : p.x;
    const name = mirrored ? otherSide(k) : k;
    joints[name] = v2(x, H - p.y);
    skeleton[name] = { x: x / W, y: p.y / H };
  }
  return { joints, skeleton };
}

export class PoseCamera {
  private engine: RTMPose | undefined;
  private running = false;
  private pipeline = new RepPipeline();
  private frames: PoseMeasures[] = [];
  private windowStart = 0;
  private lastFrame = 0;
  private lastSeenAt: number | undefined;
  private sending = false;
  private looked = 0;
  private msTotal = 0;
  private status: CameraStatus = { state: "loading", reps: 0, fps: 0, ms: 0 };
  private debug = "";
  private frameHandle: number | undefined;

  constructor(
    private video: HTMLVideoElement,
    private hooks: Hooks,
    /** Which way is up in the picture, y up. A laptop's camera is level; a phone could say otherwise. */
    private up: Vec2 = v2(0, 1),
  ) {}

  async start() {
    this.running = true;
    this.setStatus({ state: "loading", progress: 0 });
    try {
      this.engine ??= await RTMPose.load((p) => this.setStatus({ progress: p }));
    } catch (e) {
      this.running = false;
      throw e;
    }
    if (!this.running) return;
    this.engine.reset();
    this.pipeline = new RepPipeline();
    this.frames = [];
    this.lastSeenAt = undefined;
    this.windowStart = performance.now() / 1000;
    this.setStatus({ state: "looking", backend: this.engine.backend, progress: undefined });
    this.next();
  }

  /** Stops looking. The set under way still counts; the coach hears the camera went off. */
  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this.frameHandle !== undefined) {
      if ("cancelVideoFrameCallback" in this.video) this.video.cancelVideoFrameCallback(this.frameHandle);
      else cancelAnimationFrame(this.frameHandle);
    }
    const set = this.pipeline.flush(performance.now() / 1000);
    if (set) await this.finished(set);
    this.hooks.onSkeleton(null);
    await this.hooks.stop().catch(() => {});
  }

  private setStatus(s: Partial<CameraStatus>) {
    this.status = { ...this.status, ...s };
    this.hooks.onStatus(this.status);
  }

  private next() {
    if (!this.running) return;
    const v = this.video;
    if ("requestVideoFrameCallback" in v) this.frameHandle = v.requestVideoFrameCallback(() => this.frame());
    else this.frameHandle = requestAnimationFrame(() => this.frame());
  }

  /** One frame at a time: the next is asked for once this one's done, so frames drop rather than queue. */
  private async frame() {
    const t = performance.now() / 1000;
    try {
      if (this.running && this.engine && t - this.lastFrame >= MIN_FRAME_GAP && this.video.videoWidth) {
        this.lastFrame = t;
        await this.sample(this.engine, t);
      }
      if (this.running && t - this.windowStart >= 1) this.emit(t);
    } catch (e) {
      console.warn("pose frame", e);
    }
    this.next();
  }

  private async sample(engine: RTMPose, t: number) {
    const W = this.video.videoWidth,
      H = this.video.videoHeight;
    const start = performance.now();
    const points = await engine.keypoints(this.video, W, H);
    this.msTotal += performance.now() - start;
    this.looked += 1;
    const { joints, skeleton } = points ? jointsFrom(points, W, H) : { joints: {}, skeleton: {} };
    this.debug = `web ${engine.backend} ${W}x${H} n=${Object.keys(joints).length}`;
    if (Object.keys(joints).length < 4) {
      this.hooks.onSkeleton(null);
      return;
    }
    this.lastSeenAt = t;
    this.hooks.onSkeleton(skeleton);
    const m = measure({ joints, up: this.up });
    this.frames.push(m);
    const set = this.pipeline.add({ t, measures: m, joints, up: this.up });
    if (set) void this.finished(set);
  }

  /** Once a second: the median of the frames that found them, and the movement so far. */
  private emit(t: number) {
    const tracker: RepTracker = this.pipeline.tracker;
    const s = tracker.lastSet;
    const last = s && t - s.endedAt < LAST_SET_FOR ? { signal: s.signal, count: s.count, secondsAgo: t - s.endedAt } : undefined;
    const now = tracker.current(t);
    const seen = this.frames.length > 0;
    const reading = toReading(seen, medianOf(this.frames) ?? { missing: [] }, this.lastSeenAt !== undefined ? t - this.lastSeenAt : undefined, this.debug, now, last);
    const span = t - this.windowStart;
    this.setStatus({
      state: seen ? "seeing" : "looking",
      reps: now?.count ?? 0,
      fps: Math.round((this.looked / Math.max(span, 0.001)) * 10) / 10,
      ms: this.looked ? Math.round(this.msTotal / this.looked) : 0,
      lostFor: seen || this.lastSeenAt === undefined ? undefined : t - this.lastSeenAt,
    });
    this.frames = [];
    this.looked = 0;
    this.msTotal = 0;
    this.windowStart = t;
    // One at a time: offline, readings are dropped rather than piling up.
    if (this.sending) return;
    this.sending = true;
    this.hooks
      .report(reading)
      .catch((e) => console.warn("pose report", e))
      .finally(() => (this.sending = false));
  }

  /** A set of reps ended: its rows go to the server, retried a few times (RepUploader). */
  private async finished(set: FinishedReps) {
    const id = crypto.randomUUID();
    const offset = performance.timeOrigin;
    const args = repRows(set, id, "rtmpose", "web", (t) => offset + t * 1000);
    for (let i = 0; i < 4; i++) {
      try {
        await this.hooks.recordReps(args);
        return;
      } catch (e) {
        console.warn("reps upload", e);
        await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
      }
    }
  }
}
