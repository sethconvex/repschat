// What the phone's camera sees of the user's body, for the coach's current state.
//
// The phone, propped up facing them, tracks their joints on the device (ios/Coach/BodyPose.swift)
// and sends the measures here about once a second: numbers only, never a picture. The coach
// reads the latest as one line of its state, the same way it reads the timers, so "check my
// form" gets real angles and rep counts.

import { picturesAllowed } from "./device";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUserId } from "./users";
import { vPoseReading, type PoseReading } from "./poseShape";

/** A reading older than this is reported as old; older than `GONE_MS`, tracking has stopped. */
const STALE_MS = 5_000;
const GONE_MS = 2 * 60_000;
/** Readings kept for the coach's look back; the state summarizes the last `RECENT_MS`. */
const KEEP_MS = 10 * 60_000;
const RECENT_MS = 60_000;

export const report = mutation({
  args: { reading: vPoseReading },
  returns: v.null(),
  handler: async (ctx, { reading }) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db
      .query("poseReadings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    const at = Date.now();
    await ctx.db.insert("poseSamples", { userId, at, reading });
    for (const old of await ctx.db
      .query("poseSamples")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).lt("at", at - KEEP_MS))
      .take(10))
      await ctx.db.delete(old._id);
    const seen = reading.seen ? { seenReading: reading } : {};
    if (row) await ctx.db.patch(row._id, { on: true, at, reading, ...seen });
    else await ctx.db.insert("poseReadings", { userId, on: true, at, reading, ...seen });
    return null;
  },
});

export const stop = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db
      .query("poseReadings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (row) await ctx.db.patch(row._id, { on: false, at: Date.now() });
    return null;
  },
});

/** The camera line of the coach's current state, or null when the camera is off. */
export async function describePose(ctx: QueryCtx, userId: Id<"users">, now: number): Promise<string | null> {
  const row = await ctx.db
    .query("poseReadings")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (!row?.on || !row.reading || now - row.at > GONE_MS) return null;
  const recent = await ctx.db
    .query("poseSamples")
    .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", now - RECENT_MS))
    .collect();
  const line = poseLine(row.reading, now - row.at, row.seenReading, picturesAllowed(userId));
  return recent.length ? `${line} ${recentLine(recent.map((s) => s.reading))}` : line;
}

/**
 * What the camera saw of them over the last `ms`, for judging form mid-hold: null when it's off
 * or didn't see them in that time.
 */
export async function recentPose(ctx: QueryCtx, userId: Id<"users">, ms: number): Promise<string | null> {
  const now = Date.now();
  const row = await ctx.db.query("poseReadings").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  if (!row?.on || now - row.at > STALE_MS) return null;
  const recent = (
    await ctx.db
      .query("poseSamples")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", now - ms))
      .collect()
  ).map((s) => s.reading);
  if (!recent.some((r) => r.seen)) return null;
  const last = [...recent].reverse().find((r) => r.seen)!;
  return `Latest: ${seenParts(last)}.${last.missing.length ? ` It can't see their ${last.missing.join(", ")}.` : ""} ${recentLine(recent)}`;
}

/**
 * The last minute at a glance: how much of it the camera saw them, and the range of each measure
 * while it did. A question about a hold that just ended is about this, not the current second.
 */
function recentLine(rs: PoseReading[]): string {
  const seen = rs.filter((r) => r.seen);
  let line = `Over the last ${rs.length} seconds it saw them in ${seen.length}.`;
  if (!seen.length) return line;
  const ranges: string[] = [];
  for (const [key, name, unit] of [
    ["torsoFromUpright", "torso from upright", "°"],
    ["bodyLine", "shoulder-hip-ankle angle", "°"],
    ["hipLineCm", "hips against the shoulder-to-ankle line", "cm"],
    ["leftHip", "left hip angle", "°"],
    ["rightHip", "right hip angle", "°"],
    ["leftKnee", "left knee", "°"],
    ["rightKnee", "right knee", "°"],
    ["leftElbow", "left elbow", "°"],
    ["rightElbow", "right elbow", "°"],
  ] as const) {
    const vs = seen.map((r) => r.measures[key]).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    if (vs.length < 3) continue;
    const r = (x: number) => Math.round(x);
    ranges.push(`${name} ${r(vs[0])} to ${r(vs[vs.length - 1])}${unit} (mostly ${r(vs[vs.length >> 1])}${unit}, ${vs.length}s)`);
  }
  if (ranges.length) line += ` While it saw them: ${ranges.join("; ")}.`;
  return line;
}

const deg = (x: number) => `${Math.round(Math.abs(x))}°`;
const cm = (x: number) => `${Math.round(Math.abs(x))}cm`;

/** Each rep signal (RepTracker.signals in PoseMath.swift): what it is, and how to say a value. */
const SIGNALS: Record<string, { name: string; value: (x: number) => string }> = {
  lean: { name: "side lean", value: (x) => `${deg(x)} ${x >= 0 ? "left" : "right"}` },
  torsoFromUpright: { name: "torso angle from upright", value: deg },
  hip: { name: "hip angle", value: deg },
  knee: { name: "knee angle", value: deg },
  elbow: { name: "elbow angle", value: deg },
  arm: { name: "arm angle from their sides", value: deg },
  headLift: { name: "head angle against the back", value: (x) => `${deg(x)} ${x >= 0 ? "lifted" : "dropped"}` },
  hipLineCm: { name: "hip height against the shoulder-to-ankle line", value: (x) => `${cm(x)} ${x >= 0 ? "above" : "below"}` },
};

function pair(what: string, l: number | undefined, r: number | undefined, note: string): string | null {
  if (l === undefined && r === undefined) return null;
  if (l !== undefined && r !== undefined) return `${what} ${deg(l)} left, ${deg(r)} right ${note}`;
  return `${l !== undefined ? "left" : "right"} ${what.replace(/s$/, "")} ${deg((l ?? r)!)} ${note}`;
}

/** One reading as a line for the coach. Exported for checks. */
export function poseLine(r: PoseReading, ageMs: number, lastSeen?: PoseReading, pictures = false): string {
  // Said as what the coach can do, first: worded as a camera that sends no picture, next to its
  // own old "I can't see you" replies, the model decided it was blind while it had the readings.
  const head =
    "Camera: on. You're watching them through the phone's camera, propped up facing them; it tracks their body and gives you the measurements below, which is how you see their form. Angles are as the flat picture shows them: a body pointing toward or away from the phone looks shorter and more upright than it is (a plank seen head-on reads as nearly upright)." +
    // What it can do beyond the numbers, stated here too: told only that the measurements are
    // how it sees, the model said "the camera only shows me that you're in frame" and never
    // asked to look, with lookAtCamera in its tools.
    (pictures
      ? " The phone also keeps the last 90 seconds of pictures: for anything the measurements can't show (what they look like, equipment, a detail of their form), you can look at them with lookAtCamera once they say yes."
      : "");
  if (ageMs > STALE_MS) return `${head} But its last reading was ${Math.round(ageMs / 1000)} seconds ago.`;
  if (!r.seen) {
    const lost =
      r.secondsSinceSeen === undefined
        ? `${head} It hasn't found them in the picture yet.`
        : `${head} It last saw them ${Math.round(r.secondsSinceSeen)} seconds ago and can't find them this second.`;
    const why =
      " Tracking loses people lying low or face-down (child's pose, cat-cow from the front), turned away, or partly out of the picture; their screen shows the same.";
    if (!lastSeen || r.secondsSinceSeen === undefined || r.secondsSinceSeen > 60) return lost + why;
    return `${lost}${why} When it last saw them: ${seenParts(lastSeen)}.`;
  }
  let line = `${head} It sees them now: ${seenParts(r)}.`;
  if (r.missing.length) line += ` It can't see their ${r.missing.join(", ")}.`;
  if (r.reps) {
    const s = SIGNALS[r.reps.signal] ?? { name: r.reps.signal, value: deg };
    line += ` Moving: ${r.reps.count} full back-and-forth cycles of the ${s.name} (between ${s.value(r.reps.low)} and ${s.value(r.reps.high)}), the last one ${Math.round(r.reps.secondsSinceLast)} seconds ago.`;
  } else if (r.lastSet) {
    const s = SIGNALS[r.lastSet.signal] ?? { name: r.lastSet.signal, value: deg };
    line += ` Holding still now; the last movement was ${r.lastSet.count} cycles of the ${s.name}, ending ${Math.round(r.lastSet.secondsAgo)} seconds ago.`;
  }
  if (r.measures.hipLineCm !== undefined || r.measures.hipsToHeelsCm !== undefined) line += " Distances are estimates from their body size.";
  return line;
}

/** What one reading measured, as a list for the coach. */
function seenParts(r: PoseReading): string {
  const m = r.measures;
  const parts: string[] = [];
  if (m.torsoFromUpright !== undefined) {
    let t = `torso ${deg(m.torsoFromUpright)} from upright`;
    if (m.lean !== undefined && Math.abs(m.lean) >= 3) t += `, leaning ${deg(m.lean)} to their ${m.lean >= 0 ? "left" : "right"}`;
    parts.push(t);
  }
  if (m.bodyLine !== undefined) {
    let t = `shoulder-hip-ankle angle ${deg(m.bodyLine)} (180 is a straight line)`;
    if (m.hipLineCm !== undefined) t += `, hips ${SIGNALS.hipLineCm.value(m.hipLineCm)} the shoulder-to-ankle line`;
    parts.push(t);
  }
  if (m.hipsAboveHeelsCm !== undefined && m.hipsToHeelsCm !== undefined)
    // Joint centers, inside the legs: folded all the way down, the thigh and calf are still
    // between them, so "hips 21 cm above the heels" was read as hips held high.
    parts.push(
      `hip joints ${cm(m.hipsAboveHeelsCm)} ${m.hipsAboveHeelsCm >= 0 ? "above" : "below"} the ankle joints, ${cm(m.hipsToHeelsCm)} from them (centers of the joints, inside the legs: sitting fully back on the heels still reads 15 to 25 cm above, more with thicker legs)`,
    );
  if (m.shoulderTwist !== undefined) parts.push(`shoulders turned ${deg(m.shoulderTwist)} from the hips`);
  if (m.headLift !== undefined) parts.push(`head ${SIGNALS.headLift.value(m.headLift)} against the line of the back`);
  for (const p of [
    pair("elbows", m.leftElbow, m.rightElbow, "(180 is straight)"),
    pair("knees", m.leftKnee, m.rightKnee, "(180 is straight)"),
    pair("hips", m.leftHip, m.rightHip, "(shoulder-hip-knee: 180 standing tall, 90 sitting)"),
    pair("arms", m.leftArm, m.rightArm, "from their sides (180 is overhead)"),
  ])
    if (p) parts.push(p);
  return parts.join("; ") || "too little of them to measure";
}

// MARK: What the camera should do

type Camera = "front" | "back";

/** The phone follows this: on or off, and which camera. Off until someone asks. */
export const wish = query({
  args: {},
  returns: v.object({ on: v.boolean(), camera: v.union(v.literal("front"), v.literal("back")) }),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.query("cameraWish").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    return { on: row?.on ?? false, camera: row?.camera ?? "front" };
  },
});

/** The camera button on the phone. */
export const setWish = mutation({
  args: { on: v.boolean(), camera: v.optional(v.union(v.literal("front"), v.literal("back"))) },
  returns: v.null(),
  handler: async (ctx, { on, camera }) => {
    const userId = await requireUserId(ctx);
    await setCamera(ctx, userId, { on, camera }, "app");
    return null;
  },
});

export async function setCamera(ctx: MutationCtx, userId: Id<"users">, want: { on?: boolean; camera?: Camera }, by: "app" | "coach") {
  const row = await ctx.db.query("cameraWish").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  const next = { on: want.on ?? row?.on ?? true, camera: want.camera ?? row?.camera ?? "front", by, at: Date.now() };
  if (row) await ctx.db.patch(row._id, next);
  else await ctx.db.insert("cameraWish", { userId, ...next });
  return next;
}

/** For tests and support: set a user's camera wish from the CLI. */
export const setWishFor = internalMutation({
  args: { userId: v.id("users"), on: v.boolean(), camera: v.optional(v.union(v.literal("front"), v.literal("back"))) },
  returns: v.null(),
  handler: async (ctx, { userId, on, camera }) => {
    await setCamera(ctx, userId, { on, camera }, "app");
    return null;
  },
});
