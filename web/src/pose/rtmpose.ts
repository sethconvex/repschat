// RTMPose-m (OpenMMLab mmpose, Apache-2.0), body7 weights, 256x192 input, in the browser with
// onnxruntime-web: the same model and the same box tracking as ios/Coach/RTMPose.swift, so the
// browser finds the same joints the iPhone does. The model file is served from
// /models/rtmpose-m-body7-fp16.onnx (half precision, kept in git; scripts/pose-model/get.sh).
//
// The model takes RGB normalized by ImageNet's mean and std. Unlike the iPhone's Core ML copy,
// the ONNX doesn't do that itself: mmdeploy's pipeline.json does it before the model, so it's
// done here. It gives SimCC logits: for each of the 17 COCO keypoints, 384 bins across and 512
// down (two per input pixel).
//
// It's top-down: it needs a box around the person, and finds a body in whatever box it's given.
// The box comes from the last frame's seen keypoints; when RTMPose's own scores drop, and every
// so often anyway, other boxes are tried (the whole picture, one half of it, the last box grown)
// and the one whose joints score best wins. The iPhone also tries Vision's person rectangle,
// which the browser doesn't have. Joints outside the picture count as not found.

import type * as Ort from "onnxruntime-web";

export const MODEL_URL = "/models/rtmpose-m-body7-fp16.onnx";
const IN_W = 192;
const IN_H = 256;
/** SimCC scores aren't probabilities (they run a little over 1); 0.3 is rtmlib's cutoff. */
export const MIN_CONFIDENCE = 0.3;
/** mmdeploy's Normalize step for this model (pipeline.json in the model's zip), RGB. */
const MEAN = [123.675, 116.28, 103.53];
const STD = [58.395, 57.12, 57.375];

type Box = { x: number; y: number; w: number; h: number };
export type Keypoint = { x: number; y: number; score: number };
type Result = { box: Box; points: Keypoint[]; seen: number; quality: number };

const tracks = (r: Result) => r.seen >= 6;
const holds = (r: Result) => r.seen >= 9 && r.quality >= 0.45;

/** mmpose's top-down box: the box's center, grown to the input's 3:4 shape, then by `by`. */
export function padded(r: Box, by = 1.4): Box {
  let w = Math.max(r.w, 1) * by,
    h = Math.max(r.h, 1) * by;
  if (w > h * 0.75) h = w / 0.75;
  else w = h * 0.75;
  return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
}

/** SimCC decoding as mmpose does it: the best bin on each axis, the smaller value as the score. */
export function decode(sx: Float32Array, sy: Float32Array, k: number, nx: number, ny: number): Keypoint[] {
  const out: Keypoint[] = [];
  for (let j = 0; j < Math.min(k, 17); j++) {
    let bx = 0,
      vx = -Infinity,
      by = 0,
      vy = -Infinity;
    for (let b = 0; b < nx; b++) {
      const v = sx[j * nx + b];
      if (v > vx) {
        vx = v;
        bx = b;
      }
    }
    for (let b = 0; b < ny; b++) {
      const v = sy[j * ny + b];
      if (v > vy) {
        vy = v;
        by = b;
      }
    }
    out.push({ x: bx / 2, y: by / 2, score: Math.min(vx, vy) });
  }
  return out;
}

export class RTMPose {
  private tracked: Box | undefined;
  private sinceSearch = 0;
  private searches = 0;
  private canvas: OffscreenCanvas | HTMLCanvasElement;
  private ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  private input = new Float32Array(3 * IN_W * IN_H);

  private constructor(
    private ort: typeof Ort,
    private session: Ort.InferenceSession,
    readonly backend: string,
  ) {
    this.canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(IN_W, IN_H) : Object.assign(document.createElement("canvas"), { width: IN_W, height: IN_H });
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  }

  /** Loads onnxruntime and the model: WebGPU when the browser has it, else WebAssembly. */
  static async load(onProgress?: (fraction: number) => void): Promise<RTMPose> {
    const ort = await import("onnxruntime-web");
    ort.env.logLevel = "error";
    const model = await fetchModel(onProgress);
    const tries: string[] = "gpu" in navigator ? ["webgpu", "wasm"] : ["wasm"];
    let lastError: unknown;
    for (const ep of tries) {
      try {
        const session = await ort.InferenceSession.create(model, { executionProviders: [ep], graphOptimizationLevel: "all" });
        const engine = new RTMPose(ort, session, ep);
        // The first run compiles the shaders; do it now rather than on the first camera frame.
        await engine.runBox(blank(), { x: 0, y: 0, w: IN_W, h: IN_H }, IN_W, IN_H);
        return engine;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Forget the person (the camera switched, or stopped). */
  reset() {
    this.tracked = undefined;
    this.sinceSearch = 0;
  }

  /**
   * The 17 COCO keypoints in `source` (pixels from the top left), or undefined when the model
   * found nothing. `source` is upright and unmirrored.
   */
  async keypoints(source: CanvasImageSource, W: number, H: number): Promise<Keypoint[] | undefined> {
    this.sinceSearch += 1;
    let best = this.tracked ? await this.runBox(source, padded(this.tracked), W, H) : undefined;
    const lost = !best || !tracks(best);
    const weak = !best || !holds(best);
    if (lost || (weak && this.sinceSearch >= 5) || this.sinceSearch >= 30) {
      this.sinceSearch = 0;
      this.searches += 1;
      // The whole picture, and in turn each half of it the long way (a person small in the
      // picture, seen at twice the size). The iPhone's third turn is Vision's person rectangle.
      const boxes: Box[] = [padded({ x: 0, y: 0, w: W, h: H }, 1)];
      const far = this.searches % 2 === 0;
      const half = H > W ? { x: 0, y: far ? H * 0.45 : 0, w: W, h: H * 0.55 } : { x: far ? W * 0.45 : 0, y: 0, w: W * 0.55, h: H };
      boxes.push(padded(half, 1));
      if (this.tracked) boxes.push(padded(this.tracked, 2.2));
      for (const b of boxes) {
        const r = await this.runBox(source, b, W, H);
        if (r && r.quality > (best?.quality ?? -1)) best = r;
      }
    }
    if (!best) return undefined;
    this.tracked = tracks(best) ? keypointBox(best) : undefined;
    return best.points;
  }

  /** The model on `box` of the picture. */
  private async runBox(source: CanvasImageSource, box: Box, W: number, H: number): Promise<Result | undefined> {
    const c = this.ctx;
    // Black outside the picture, as mmpose's affine crop leaves it.
    c.fillStyle = "#000";
    c.fillRect(0, 0, IN_W, IN_H);
    c.setTransform(IN_W / box.w, 0, 0, IN_H / box.h, (-box.x * IN_W) / box.w, (-box.y * IN_H) / box.h);
    c.drawImage(source, 0, 0, W, H);
    c.setTransform(1, 0, 0, 1, 0, 0);
    const px = c.getImageData(0, 0, IN_W, IN_H).data;
    const plane = IN_W * IN_H;
    for (let i = 0; i < plane; i++) {
      this.input[i] = (px[i * 4] - MEAN[0]) / STD[0];
      this.input[plane + i] = (px[i * 4 + 1] - MEAN[1]) / STD[1];
      this.input[2 * plane + i] = (px[i * 4 + 2] - MEAN[2]) / STD[2];
    }
    const name = this.session.inputNames[0];
    const out = await this.session.run({ [name]: new this.ort.Tensor("float32", this.input, [1, 3, IN_H, IN_W]) });
    const sx = out.simcc_x,
      sy = out.simcc_y;
    if (!sx || !sy) return undefined;
    const [, k, nx] = sx.dims as number[];
    const ny = (sy.dims as number[])[2];
    const points = decode(sx.data as Float32Array, sy.data as Float32Array, k, nx, ny).map((p) => {
      const x = box.x + (p.x * box.w) / IN_W,
        y = box.y + (p.y * box.h) / IN_H;
      const inside = x >= 0 && y >= 0 && x <= W && y <= H;
      return { x, y, score: inside ? p.score : 0 };
    });
    sx.dispose?.();
    sy.dispose?.();
    const seen = points.filter((p) => p.score >= MIN_CONFIDENCE).length;
    const quality = points.reduce((a, p) => a + Math.min(p.score, 1), 0) / Math.max(points.length, 1);
    return { box, points, seen, quality };
  }
}

function keypointBox(r: Result): Box {
  const use = r.points.filter((p) => p.score >= MIN_CONFIDENCE);
  if (!use.length) return r.box;
  const xs = use.map((p) => p.x),
    ys = use.map((p) => p.y);
  const x0 = Math.min(...xs),
    y0 = Math.min(...ys);
  return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
}

function blank(): HTMLCanvasElement | OffscreenCanvas {
  return typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(IN_W, IN_H) : Object.assign(document.createElement("canvas"), { width: IN_W, height: IN_H });
}

/** The model's bytes, with progress (it's 54 MB; the browser caches it after the first time). */
async function fetchModel(onProgress?: (fraction: number) => void): Promise<Uint8Array> {
  const res = await fetch(MODEL_URL);
  if (!res.ok || !res.body) throw new Error(`pose model: ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) onProgress?.(got / total);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
