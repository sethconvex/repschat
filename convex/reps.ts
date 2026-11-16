// Per-rep measurements from the phone's camera, and what they add up to.
//
// The phone counts reps on the device (ios/Coach/PoseMath.swift) and sends each rep's numbers
// here, one rep at a time or a whole set at once: depth, phase times, concentric speed,
// asymmetry, drift. Never a picture. The camera's set is matched to the set the coach or the
// app logs, so velocity loss shows up per logged set in the coach's state, the History graphs
// can plot form and effort per session, and a corrected count ("no, that was 8") becomes a
// label for the rep-count evals (convex/repEvals.ts).
//
// Contract for the phone: scratchpad reps-contract.md (copied into the iOS work).

import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUserId } from "./users";
import { vRepFeatures, vRepSource, type RepFeatures } from "./repShape";

const MIN = 60_000;
/** A camera set and a logged set are the same set when they're this close in time. */
const LINK_BEFORE_MS = 5 * MIN;
const LINK_AFTER_MS = 30_000;
/** A rep shallower than this share of the set's median depth is called out. */
const SHALLOW = 0.8;
/** Velocity loss is measured from the fastest of this many first reps. */
const EARLY_REPS = 3;
const MAX_REPS_PER_CALL = 100;

const vRecordArgs = {
  clientSetId: v.string(),
  engine: v.string(),
  build: v.optional(v.string()),
  source: vRepSource,
  exercise: v.optional(v.string()),
  signal: v.optional(v.string()),
  reps: v.array(vRepFeatures),
};
type RecordArgs = {
  clientSetId: string;
  engine: string;
  build?: string;
  source: Doc<"reps">["source"];
  exercise?: string;
  signal?: string;
  reps: RepFeatures[];
};

// ---------- validation ----------

function bad(msg: string): never {
  throw new ConvexError(`reps: ${msg}`);
}

function text(name: string, s: string | undefined, max: number) {
  if (s === undefined) return;
  if (!s.trim() || s.length > max) bad(`${name} must be 1 to ${max} characters`);
}

function within(name: string, x: number | undefined, lo: number, hi: number) {
  if (x === undefined) return;
  if (!Number.isFinite(x) || x < lo || x > hi) bad(`${name} must be a number from ${lo} to ${hi}, got ${x}`);
}

function check(a: RecordArgs, now: number) {
  text("clientSetId", a.clientSetId, 64);
  text("engine", a.engine, 64);
  text("build", a.build, 64);
  text("exercise", a.exercise, 80);
  text("signal", a.signal, 32);
  if (!a.reps.length || a.reps.length > MAX_REPS_PER_CALL) bad(`send 1 to ${MAX_REPS_PER_CALL} reps per call`);
  const seen = new Set<number>();
  for (const r of a.reps) {
    if (!Number.isInteger(r.index) || r.index < 1 || r.index > 500) bad(`index must be a whole number from 1 to 500, got ${r.index}`);
    if (seen.has(r.index)) bad(`rep ${r.index} sent twice`);
    seen.add(r.index);
    within("startedAt", r.startedAt, now - 12 * 60 * MIN, now + 5 * MIN);
    within("endedAt", r.endedAt, r.startedAt, r.startedAt + MIN);
    within("depth", r.depth, 0, 10);
    within("eccentricSec", r.eccentricSec, 0, 30);
    within("concentricSec", r.concentricSec, 0, 30);
    within("meanConcentricVelocity", r.meanConcentricVelocity, 0, 20);
    within("asymmetry", r.asymmetry, 0, 1);
    within("engineAgreement", r.engineAgreement, 0, 1);
    if (r.doubts && r.doubts.length > 5) bad("doubts has more than 5 entries");
    if (r.drift) {
      const keys = Object.keys(r.drift);
      if (keys.length > 20) bad("drift has more than 20 joints");
      for (const k of keys) {
        if (!/^[A-Za-z]{1,32}$/.test(k)) bad(`drift joint names are letters only, got "${k}"`);
        within(`drift.${k}`, r.drift[k], -180, 180);
      }
    }
  }
}

// ---------- recording ----------

async function record(ctx: MutationCtx, userId: Id<"users">, a: RecordArgs) {
  const now = Date.now();
  check(a, now);
  const existing = await setRows(ctx, userId, a.clientSetId);
  const linked = existing.find((r) => r.setId);
  const first = Math.min(...a.reps.map((r) => r.startedAt), ...existing.map((r) => r.startedAt));
  const workoutId = linked?.workoutId ?? existing[0]?.workoutId ?? (await workoutAt(ctx, userId, first));
  const byIndex = new Map(existing.map((r) => [r.index, r]));
  for (const r of a.reps) {
    const row = {
      userId,
      clientSetId: a.clientSetId,
      ...(workoutId ? { workoutId } : {}),
      ...(linked?.setId ? { setId: linked.setId } : {}),
      exercise: linked?.exercise ?? a.exercise,
      signal: a.signal,
      engine: a.engine,
      build: a.build,
      source: a.source,
      ...r,
    };
    // The same rep sent again (a retry, or the whole set after each rep) replaces it.
    const old = byIndex.get(r.index);
    if (old) await ctx.db.replace(old._id, row);
    else await ctx.db.insert("reps", row);
  }
  if (linked?.setId) await refreshLabel(ctx, linked.setId);
  else await linkToLoggedSet(ctx, userId, a.clientSetId);
  return null;
}

export const recordReps = mutation({
  args: vRecordArgs,
  returns: v.null(),
  handler: async (ctx, a) => await record(ctx, await requireUserId(ctx), a),
});

/** For tests and replays from the CLI. */
export const recordRepsFor = internalMutation({
  args: { userId: v.id("users"), ...vRecordArgs },
  returns: v.null(),
  handler: async (ctx, { userId, ...a }) => await record(ctx, userId, a),
});

async function setRows(ctx: QueryCtx, userId: Id<"users">, clientSetId: string) {
  return await ctx.db
    .query("reps")
    .withIndex("by_user_set", (q) => q.eq("userId", userId).eq("clientSetId", clientSetId))
    .take(500);
}

/** The workout going on when a rep started, if any. */
async function workoutAt(ctx: QueryCtx, userId: Id<"users">, at: number) {
  const w = await ctx.db
    .query("workouts")
    .withIndex("by_user_started", (q) => q.eq("userId", userId).lte("startedAt", at + MIN))
    .order("desc")
    .first();
  if (!w || (w.endedAt !== undefined && w.endedAt < at - MIN)) return null;
  return w._id;
}

// ---------- matching camera sets to logged sets ----------

/** "Squats" and "squat" are the same exercise; a camera set with no exercise matches any. */
function sameExercise(a: string | undefined, b: string) {
  if (!a) return true;
  const forms = (s: string) => {
    const w = s.toLowerCase().replace(/[^a-z]/g, "");
    return [w, w.replace(/s$/, ""), w.replace(/es$/, "")];
  };
  const fb = forms(b);
  return forms(a).some((f) => fb.includes(f));
}

async function attach(ctx: MutationCtx, rows: Doc<"reps">[], set: Doc<"sets">) {
  for (const r of rows) await ctx.db.patch(r._id, { setId: set._id, workoutId: set.workoutId, exercise: set.exercise });
  await refreshLabel(ctx, set._id);
}

/**
 * A set was just logged (training.ts, addSets): if the camera counted reps just before it and
 * they aren't another set's, they're this set's.
 */
export async function linkCameraReps(ctx: MutationCtx, setId: Id<"sets">) {
  const set = await ctx.db.get(setId);
  if (!set || set.reps === undefined) return;
  const rows = await ctx.db
    .query("reps")
    .withIndex("by_user_started", (q) => q.eq("userId", set.userId).gte("startedAt", set.at - LINK_BEFORE_MS).lte("startedAt", set.at + LINK_AFTER_MS))
    .take(500);
  const groups = new Map<string, Doc<"reps">[]>();
  for (const r of rows) groups.set(r.clientSetId, [...(groups.get(r.clientSetId) ?? []), r]);
  const free = [...groups.values()]
    .filter((g) => g.every((r) => !r.setId) && sameExercise(g[0].exercise, set.exercise))
    .sort((a, b) => Math.max(...b.map((r) => r.endedAt)) - Math.max(...a.map((r) => r.endedAt)));
  if (free.length) await attach(ctx, free[0], set);
}

/**
 * The camera's set arrived after the set was logged (the coach logged "10 squats" before the
 * phone decided the movement had stopped): find that set.
 */
async function linkToLoggedSet(ctx: MutationCtx, userId: Id<"users">, clientSetId: string) {
  const rows = await setRows(ctx, userId, clientSetId);
  if (!rows.length) return;
  const first = Math.min(...rows.map((r) => r.startedAt));
  const candidates = await ctx.db
    .query("sets")
    .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", first).lte("at", Date.now()))
    .order("desc")
    .take(20);
  for (const set of candidates) {
    if (set.reps === undefined || !sameExercise(rows[0].exercise, set.exercise)) continue;
    if (await ctx.db.query("reps").withIndex("by_set", (q) => q.eq("setId", set._id)).first()) continue;
    await attach(ctx, rows, set);
    return;
  }
}

// ---------- labels ----------

function snapshot(rows: Doc<"reps">[]): RepFeatures[] {
  return rows.map(({ index, startedAt, endedAt, depth, eccentricSec, concentricSec, meanConcentricVelocity, asymmetry, drift, engineAgreement, doubts }) => ({
    index,
    startedAt,
    endedAt,
    depth,
    eccentricSec,
    concentricSec,
    meanConcentricVelocity,
    ...(asymmetry !== undefined ? { asymmetry } : {}),
    ...(drift !== undefined ? { drift } : {}),
    ...(engineAgreement !== undefined ? { engineAgreement } : {}),
    ...(doubts?.length ? { doubts } : {}),
  }));
}

/**
 * Keep a set's label in step with its camera reps and its logged count. `corrected`: the user
 * just changed the count (training.ts, editSet and updateSet), so it's what they counted.
 */
/** A set that was deleted takes its camera reps and label with it. */
export async function forgetSetReps(ctx: MutationCtx, setId: Id<"sets">) {
  for (const r of await ctx.db.query("reps").withIndex("by_set", (q) => q.eq("setId", setId)).take(500)) await ctx.db.delete(r._id);
  const label = await ctx.db.query("repLabels").withIndex("by_set", (q) => q.eq("setId", setId)).unique();
  if (label) await ctx.db.delete(label._id);
}

export async function refreshLabel(ctx: MutationCtx, setId: Id<"sets">, corrected?: number) {
  const set = await ctx.db.get(setId);
  const rows = (await ctx.db.query("reps").withIndex("by_set", (q) => q.eq("setId", setId)).take(500)).sort((a, b) => a.index - b.index);
  const label = await ctx.db.query("repLabels").withIndex("by_set", (q) => q.eq("setId", setId)).unique();
  if (!set || !rows.length) return;
  const countedByUser = corrected ?? set.reps;
  if (countedByUser === undefined) return;
  const fields = {
    userId: set.userId,
    setId,
    clientSetId: rows[0].clientSetId,
    exercise: set.exercise,
    countedByCamera: rows.length,
    countedByUser,
    how: corrected !== undefined || label?.how === "corrected" ? ("corrected" as const) : ("logged" as const),
    engine: rows[0].engine,
    ...(rows[0].build ? { build: rows[0].build } : {}),
    reps: snapshot(rows),
    at: Date.now(),
  };
  if (label) await ctx.db.replace(label._id, fields);
  else await ctx.db.insert("repLabels", fields);
}

const vLabel = v.object({
  _id: v.id("repLabels"),
  setId: v.id("sets"),
  exercise: v.string(),
  countedByCamera: v.number(),
  countedByUser: v.number(),
  how: v.union(v.literal("logged"), v.literal("corrected")),
  engine: v.string(),
  build: v.union(v.string(), v.null()),
  reps: v.array(vRepFeatures),
  at: v.number(),
});

async function labelsOf(ctx: QueryCtx, userId: Id<"users">, limit?: number) {
  const rows = await ctx.db
    .query("repLabels")
    .withIndex("by_user_at", (q) => q.eq("userId", userId))
    .order("desc")
    .take(Math.max(1, Math.min(Math.floor(limit ?? 50), 200)));
  return rows.map((l) => ({
    _id: l._id,
    setId: l.setId,
    exercise: l.exercise,
    countedByCamera: l.countedByCamera,
    countedByUser: l.countedByUser,
    how: l.how,
    engine: l.engine,
    build: l.build ?? null,
    reps: l.reps,
    at: l.at,
  }));
}

/** The signed-in user's rep-count labels, newest first. */
export const labels = query({
  args: { limit: v.optional(v.number()) },
  returns: v.array(vLabel),
  handler: async (ctx, { limit }) => labelsOf(ctx, await requireUserId(ctx), limit),
});

export const labelsFor = internalQuery({
  args: { userId: v.id("users"), limit: v.optional(v.number()) },
  returns: v.array(vLabel),
  handler: async (ctx, { userId, limit }) => labelsOf(ctx, userId, limit),
});

// ---------- what a set's reps add up to ----------

export type SetStats = {
  reps: number;
  avgDepth: number;
  /** The last rep's drop in concentric speed from the fastest early rep, 0 to 1. Null under 3 reps. */
  velocityLoss: number | null;
  /** Each rep's drop from that same rep, by index order. */
  repLoss: number[];
  shallow: number[];
  /** Reps the phone wasn't sure it counted right. */
  unsure: number[];
  asymmetry: number | null;
  /** The joint that drifted most by the last rep, and by how many degrees. */
  drift: { joint: string; degrees: number } | null;
};

export function setStats(rows: Pick<Doc<"reps">, "index" | "depth" | "meanConcentricVelocity" | "asymmetry" | "drift" | "doubts">[]): SetStats {
  const rs = [...rows].sort((a, b) => a.index - b.index);
  const best = Math.max(0, ...rs.slice(0, EARLY_REPS).map((r) => r.meanConcentricVelocity));
  const repLoss = rs.map((r) => (best > 0 ? Math.max(0, 1 - r.meanConcentricVelocity / best) : 0));
  const depths = rs.map((r) => r.depth).sort((a, b) => a - b);
  const median = depths[depths.length >> 1] ?? 0;
  const asym = rs.map((r) => r.asymmetry).filter((x): x is number => x !== undefined);
  const lastDrift = Object.entries(rs.at(-1)?.drift ?? {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
  return {
    reps: rs.length,
    avgDepth: rs.reduce((s, r) => s + r.depth, 0) / Math.max(1, rs.length),
    velocityLoss: rs.length >= EARLY_REPS && best > 0 ? repLoss[repLoss.length - 1] : null,
    repLoss,
    shallow: median > 0 ? rs.filter((r) => r.depth < SHALLOW * median).map((r) => r.index) : [],
    unsure: rs.filter((r) => r.doubts?.length).map((r) => r.index),
    asymmetry: asym.length ? asym.reduce((s, x) => s + x, 0) / asym.length : null,
    drift: lastDrift ? { joint: lastDrift[0], degrees: lastDrift[1] } : null,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * "Squat set 3: 9 reps, velocity loss 24%, rep 6 shallow". When the logged count differs, both are
 * shown, so the state never has two unexplained counts for one set.
 */
function statsLine(name: string, s: SetStats, logged?: number) {
  const parts = [logged === undefined || logged === s.reps ? `${s.reps} reps` : `camera counted ${s.reps} reps (logged as ${logged})`];
  if (s.velocityLoss !== null) parts.push(`velocity loss ${pct(s.velocityLoss)}`);
  if (s.shallow.length) parts.push(`rep${s.shallow.length > 1 ? "s" : ""} ${s.shallow.slice(0, 3).join(", ")} shallow`);
  if (s.unsure.length) parts.push(`camera unsure it counted rep${s.unsure.length > 1 ? "s" : ""} ${s.unsure.slice(0, 3).join(", ")} right`);
  if (s.asymmetry !== null && s.asymmetry >= 0.15) parts.push(`left-right asymmetry ${pct(s.asymmetry)}`);
  if (s.drift && Math.abs(s.drift.degrees) >= 15) parts.push(`${s.drift.joint} drifted ${Math.round(s.drift.degrees)}°`);
  return `${name}: ${parts.join(", ")}`;
}

/**
 * The camera's last few sets in this workout, one short line each, for the coach's state. Sets
 * are numbered as "Done so far" numbers them (per exercise), so "set 3" means the same thing in
 * both places and in editSet.
 */
export async function describeRepSets(ctx: QueryCtx, userId: Id<"users">, workout: Doc<"workouts"> | null, sets: Doc<"sets">[]) {
  if (!workout) return [];
  const rows = await ctx.db
    .query("reps")
    .withIndex("by_user_started", (q) => q.eq("userId", userId).gte("startedAt", workout.startedAt - MIN))
    .order("desc")
    .take(300);
  if (!rows.length) return [];
  const groups = new Map<string, Doc<"reps">[]>();
  for (const r of rows) groups.set(r.clientSetId, [...(groups.get(r.clientSetId) ?? []), r]);
  const numberOf = new Map<string, { name: string; reps?: number }>();
  const perExercise = new Map<string, number>();
  for (const s of sets) {
    const n = (perExercise.get(s.exercise) ?? 0) + 1;
    perExercise.set(s.exercise, n);
    numberOf.set(s._id, { name: `${s.exercise} set ${n}`, reps: s.reps });
  }
  // `rows` is newest first, so the groups are too; the four newest, oldest of them first.
  return [...groups.values()]
    .slice(0, 4)
    .reverse()
    .map((g) => {
      const setId = g.find((r) => r.setId)?.setId;
      const logged = setId ? numberOf.get(setId) : undefined;
      const name = logged?.name ?? `${g[0].exercise ?? `${g[0].signal ?? "unnamed"} movement`} (not logged yet)`;
      return statsLine(name, setStats(g), logged?.reps);
    });
}

// ---------- History ----------

const vSeriesSet = v.object({
  setId: v.union(v.id("sets"), v.null()),
  clientSetId: v.string(),
  exercise: v.union(v.string(), v.null()),
  at: v.number(),
  reps: v.number(),
  avgDepth: v.number(),
  velocityLoss: v.union(v.number(), v.null()),
  asymmetry: v.union(v.number(), v.null()),
});
const vSession = v.object({
  workoutId: v.id("workouts"),
  startedAt: v.number(),
  title: v.union(v.string(), v.null()),
  avgDepth: v.union(v.number(), v.null()),
  avgVelocityLoss: v.union(v.number(), v.null()),
  sets: v.array(vSeriesSet),
});

/**
 * Form quality and effort per session for the History graphs, oldest first: each camera set's
 * average depth (torso lengths) and velocity loss (0 to 1), and the session's averages.
 */
async function formHistoryOf(ctx: QueryCtx, userId: Id<"users">, a: { limit?: number; exercise?: string }) {
  const workouts = await ctx.db
    .query("workouts")
    .withIndex("by_user_started", (q) => q.eq("userId", userId))
    .order("desc")
    .take(Math.max(1, Math.min(Math.floor(a.limit ?? 20), 20)));
  const out = [];
  for (const w of workouts.reverse()) {
    const rows = await ctx.db
      .query("reps")
      .withIndex("by_workout", (q) => q.eq("workoutId", w._id))
      .take(500);
    const groups = new Map<string, Doc<"reps">[]>();
    for (const r of rows) {
      if (a.exercise && !(r.exercise && sameExercise(r.exercise, a.exercise))) continue;
      groups.set(r.clientSetId, [...(groups.get(r.clientSetId) ?? []), r]);
    }
    if (!groups.size) continue;
    const sets = [...groups.values()]
      .map((g) => {
        const s = setStats(g);
        return {
          setId: g.find((r) => r.setId)?.setId ?? null,
          clientSetId: g[0].clientSetId,
          exercise: g[0].exercise ?? null,
          at: Math.min(...g.map((r) => r.startedAt)),
          reps: s.reps,
          avgDepth: s.avgDepth,
          velocityLoss: s.velocityLoss,
          asymmetry: s.asymmetry,
        };
      })
      .sort((x, y) => x.at - y.at);
    const losses = sets.map((s) => s.velocityLoss).filter((x): x is number => x !== null);
    out.push({
      workoutId: w._id,
      startedAt: w.startedAt,
      title: w.title ?? null,
      avgDepth: sets.reduce((s, x) => s + x.avgDepth, 0) / sets.length,
      avgVelocityLoss: losses.length ? losses.reduce((s, x) => s + x, 0) / losses.length : null,
      sets,
    });
  }
  return out;
}

const vHistoryArgs = { limit: v.optional(v.number()), exercise: v.optional(v.string()) };

export const formHistory = query({
  args: vHistoryArgs,
  returns: v.array(vSession),
  handler: async (ctx, a) => formHistoryOf(ctx, await requireUserId(ctx), a),
});

export const formHistoryFor = internalQuery({
  args: { userId: v.id("users"), ...vHistoryArgs },
  returns: v.array(vSession),
  handler: async (ctx, { userId, ...a }) => formHistoryOf(ctx, userId, a),
});

/** One logged set's camera reps, with each rep's velocity loss, for a set's detail view. */
export const setReps = query({
  args: { setId: v.id("sets") },
  returns: v.array(v.object({ index: v.number(), depth: v.number(), eccentricSec: v.number(), concentricSec: v.number(), meanConcentricVelocity: v.number(), velocityLoss: v.number(), asymmetry: v.union(v.number(), v.null()) })),
  handler: async (ctx, { setId }) => {
    const userId = await requireUserId(ctx);
    const set = await ctx.db.get(setId);
    if (!set || set.userId !== userId) throw new ConvexError("Not found");
    const rows = (await ctx.db.query("reps").withIndex("by_set", (q) => q.eq("setId", setId)).take(500)).sort((a, b) => a.index - b.index);
    const { repLoss } = setStats(rows);
    return rows.map((r, i) => ({
      index: r.index,
      depth: r.depth,
      eccentricSec: r.eccentricSec,
      concentricSec: r.concentricSec,
      meanConcentricVelocity: r.meanConcentricVelocity,
      velocityLoss: repLoss[i],
      asymmetry: r.asymmetry ?? null,
    }));
  },
});

/** Remove a user's `source: "test"` reps and their sets' labels (CLI tests). */
export const removeTestReps = internalMutation({
  args: { userId: v.id("users") },
  returns: v.number(),
  handler: async (ctx, { userId }) => {
    const rows = await ctx.db.query("reps").withIndex("by_user_started", (q) => q.eq("userId", userId)).order("desc").take(2000);
    let n = 0;
    for (const r of rows) {
      if (r.source !== "test") continue;
      if (r.setId) {
        const label = await ctx.db.query("repLabels").withIndex("by_set", (q) => q.eq("setId", r.setId!)).unique();
        if (label) await ctx.db.delete(label._id);
      }
      await ctx.db.delete(r._id);
      n++;
    }
    return n;
  },
});
