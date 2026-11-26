// Workouts, sets, stopwatches, countdown timers, body weight, and the
// Apple Health sync bookkeeping.

import { distanceWords, durationWords } from "./units";
import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  MutationCtx,
  QueryCtx,
} from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { components, internal } from "./_generated/api";
import { saveMessages } from "@convex-dev/agent";
import { setFields, vRoutineItem } from "./schema";
import { requireUserId } from "./users";
import { routineCards } from "./library";
import { planStartTone, startTimerFlow, stopTimerFlow } from "./timerFlow";
import { describeGoals } from "./goals";
import { describePose } from "./pose";
import { describe as describeHeartRate, latestHeartRate } from "./heartRate";
import { displayOf } from "./ui";
import { postAfterLines } from "./turnSpeech";
import { activeRun, adjust as adjustRoutine, control as routineControl, describeRun, holdPast, startRun } from "./routineRun";
import { allExercises, describeRoutine, matchExercise } from "./library";
import { describeRepSets, forgetSetReps, linkCameraReps, refreshLabel } from "./reps";

const DAY = 24 * 60 * 60 * 1000;

/** The user's own calendar day ("2026-11-15") for a time, from their clock's offset. */
export function localDay(at: number, utcOffsetMin?: number) {
  return new Date(at + (utcOffsetMin ?? 0) * 60_000).toISOString().slice(0, 10);
}

/**
 * A logged day as the coach reads it: the date (what editSet's `day` takes) with how long ago it
 * was, "2026-11-25 (yesterday, Wednesday)". Bare dates left the model to work out which day was
 * yesterday, and it once told the user yesterday's sessions were today's.
 */
export function dayLabel(day: string, now: number, utcOffsetMin?: number) {
  const ago = Math.round((Date.parse(localDay(now, utcOffsetMin)) - Date.parse(day)) / DAY);
  const weekday = new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  return `${day} (${ago === 0 ? "today" : ago === 1 ? "yesterday" : `${ago} days ago`}, ${weekday})`;
}

/** When the user's calendar day `day` begins, as a time. */
function dayStart(day: string, utcOffsetMin?: number) {
  return Date.parse(`${day}T00:00:00Z`) - (utcOffsetMin ?? 0) * 60_000;
}

async function offsetOf(ctx: QueryCtx, userId: Id<"users">) {
  return (await ctx.db.get(userId))?.utcOffsetMin;
}
type SetFields = Omit<Doc<"sets">, "_id" | "_creationTime" | "userId" | "workoutId" | "at">;

// ---------- helpers ----------

/** How long a workout stays open with nothing happening in it. */
const IDLE_MS = 45 * 60 * 1000;

/**
 * The workout going on now: the latest one, unless it was finished or nothing has happened in
 * it for IDLE_MS (no set, and no timer, stopwatch or routine running). A workout the coach
 * started on a misheard word, or one left open after the last set, isn't still going.
 */
async function openWorkout(ctx: QueryCtx, userId: Id<"users">) {
  const latest = await ctx.db
    .query("workouts")
    .withIndex("by_user_started", (q) => q.eq("userId", userId))
    .order("desc")
    .first();
  if (!latest || latest.endedAt !== undefined) return null;
  const lastSet = await ctx.db.query("sets").withIndex("by_workout", (q) => q.eq("workoutId", latest._id)).order("desc").first();
  if (Date.now() - Math.max(latest.startedAt, lastSet?.at ?? 0) < IDLE_MS) return latest;
  if ((await runningTimers(ctx, userId)).length || (await openActivities(ctx, userId)).length) return latest;
  for (const status of ["preparing", "running", "waiting", "paused"] as const) {
    if (await ctx.db.query("routineRuns").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", status)).first()) return latest;
  }
  return null;
}

export async function ensureWorkout(ctx: MutationCtx, userId: Id<"users">) {
  const open = await openWorkout(ctx, userId);
  if (open) return open._id;
  // Close a stale one before starting fresh.
  const stale = await ctx.db
    .query("workouts")
    .withIndex("by_user_started", (q) => q.eq("userId", userId))
    .order("desc")
    .first();
  if (stale && stale.endedAt === undefined) {
    const lastSet = await ctx.db
      .query("sets")
      .withIndex("by_workout", (q) => q.eq("workoutId", stale._id))
      .order("desc")
      .first();
    await ctx.db.patch(stale._id, { endedAt: lastSet?.at ?? stale.startedAt });
  }
  return await ctx.db.insert("workouts", { userId, startedAt: Date.now() });
}

async function workoutSets(ctx: QueryCtx, workoutId: Id<"workouts">) {
  return await ctx.db
    .query("sets")
    .withIndex("by_workout", (q) => q.eq("workoutId", workoutId))
    .collect();
}

async function runningTimers(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("timers")
    .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running"))
    .collect();
}

export async function openActivities(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("activities")
    .withIndex("by_user_ended", (q) => q.eq("userId", userId).eq("endedAt", undefined))
    .collect();
}

/** Use the library's name for an exercise when we recognize it. */
export async function canonicalName(ctx: QueryCtx, userId: Id<"users">, name: string) {
  const match = matchExercise(await allExercises(ctx, userId), name);
  return match?.name ?? name.trim().replace(/^\w/, (c) => c.toUpperCase());
}

export async function addSets(ctx: MutationCtx, userId: Id<"users">, fields: SetFields, count = 1) {
  const workoutId = await ensureWorkout(ctx, userId);
  const exercise = await canonicalName(ctx, userId, fields.exercise);
  const now = Date.now();
  const n = Math.max(1, Math.min(Math.round(count), 20));
  for (let i = 0; i < n; i++) {
    const setId = await ctx.db.insert("sets", { ...fields, exercise, userId, workoutId, at: now + i });
    // The reps the camera just counted are this set's (convex/reps.ts).
    if (n === 1) await linkCameraReps(ctx, setId);
  }
  return describeSet({ ...fields, exercise }) + (n > 1 ? `, ${n} sets` : "");
}

export function describeSet(s: SetFields) {
  const parts = [s.exercise];
  if (s.reps !== undefined) parts.push(`${s.reps} reps`);
  if (s.weight !== undefined) parts.push(`at ${s.weight}${s.weightUnit ?? ""}`);
  if (s.durationSec !== undefined) parts.push(formatDuration(s.durationSec));
  if (s.distance !== undefined) parts.push(distanceWords(s.distance, s.distanceUnit));
  if (s.side) parts.push(`${s.side} side`);
  if (s.rpe !== undefined) parts.push(`RPE ${s.rpe}`);
  if (s.notes) parts.push(`(${s.notes})`);
  return parts.join(" ");
}

const formatDuration = durationWords;

/** "Squat 3 sets: 10 reps at 135lb, 10 reps at 135lb, 8 reps at 135lb" */
function summarizeSets(sets: Doc<"sets">[]) {
  const groups = new Map<string, Doc<"sets">[]>();
  for (const s of sets) groups.set(s.exercise, [...(groups.get(s.exercise) ?? []), s]);
  return [...groups].map(([name, rows]) => {
    const each = rows.map((r) => describeSet({ ...r, exercise: "" }).trim() || "done");
    const reps = rows.reduce((n, r) => n + (r.reps ?? 0), 0);
    // Totals spelled out: the model miscounted "Push-up 2 sets: 10 reps, 10 reps" as four sets.
    return `${name}: exactly ${rows.length} set${rows.length > 1 ? "s" : ""}${reps ? `, ${reps} reps total` : ""} (${each.join(", ")})`;
  });
}

export async function startTimerFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  label: string,
  durationSec: number,
  exercise?: string,
  continues?: boolean,
  perSideSec?: number,
  opts: { startsAt?: number; runId?: Id<"routineRuns"> } = {},
) {
  const seconds = Math.max(1, Math.min(Math.round(durationSec), 4 * 60 * 60));
  const now = opts.startsAt ?? Date.now();
  if (exercise) await ensureWorkout(ctx, userId);
  const timerId = await ctx.db.insert("timers", {
    userId,
    label,
    ...(exercise ? { exercise: await canonicalName(ctx, userId, exercise) } : {}),
    ...(continues ? { continues } : {}),
    ...(perSideSec ? { perSideSec: Math.round(perSideSec) } : {}),
    ...(opts.runId ? { runId: opts.runId } : {}),
    durationSec: seconds,
    startedAt: now,
    endsAt: now + seconds * 1000,
    status: "running",
  });
  await startTimerFlow(ctx, timerId);
  return timerId;
}

/**
 * An exercise countdown ended (or was stopped): log the time held. A countdown that continues
 * the same exercise ("fifteen more seconds") adds to that set instead of making a new one.
 */
async function logTimedSet(ctx: MutationCtx, timer: Doc<"timers">, seconds: number) {
  if (!timer.exercise || seconds < 1) return null;
  if (timer.perSideSec) {
    // One set per side held: the first side, then whatever of the second.
    // A first side ended early (switchSides) keeps what it held; the second counts from the switch.
    const first = timer.firstSideSec ?? Math.min(seconds, timer.perSideSec);
    const second = seconds - timer.perSideSec;
    const done = [await addSets(ctx, timer.userId, { exercise: timer.exercise, durationSec: first, side: "left" })];
    if (second >= 1) done.push(await addSets(ctx, timer.userId, { exercise: timer.exercise, durationSec: second, side: "right" }));
    return done.join("; ");
  }
  const workout = await openWorkout(ctx, timer.userId);
  if (workout) {
    const last = await ctx.db
      .query("sets")
      .withIndex("by_workout", (q) => q.eq("workoutId", workout._id))
      .order("desc")
      .first();
    // The coach says when a countdown is more time on the hold that just ended.
    if (timer.continues && last && last.exercise === timer.exercise && last.durationSec !== undefined) {
      await ctx.db.patch(last._id, { durationSec: last.durationSec + seconds, at: Date.now() });
      return describeSet({ ...last, durationSec: last.durationSec + seconds });
    }
  }
  return await addSets(ctx, timer.userId, { exercise: timer.exercise, durationSec: seconds });
}

/** Stop a countdown without logging anything (a routine paused or restarting a step). */
export async function dropTimerRow(ctx: MutationCtx, t: Doc<"timers">) {
  if (t.status !== "running") return;
  await stopTimerFlow(ctx, t);
  await ctx.db.patch(t._id, { status: "cancelled" });
}

export async function cancelTimerRow(ctx: MutationCtx, t: Doc<"timers">) {
  if (t.status !== "running") return;
  await stopTimerFlow(ctx, t);
  await ctx.db.patch(t._id, { status: "cancelled" });
  // Stopping an exercise countdown early still counts what was held.
  await logTimedSet(ctx, t, Math.round((Math.min(Date.now(), t.endsAt) - t.startedAt) / 1000));
}

// A stopwatch is stopped as a missed "done" once it has run twice the user's longest time for
// that exercise (at least three minutes, at most an hour; ten minutes with no history). The
// deadline is set when it starts and indexed, so the watchdog reads only stopwatches that are due.
const WATCH_MIN_MS = 3 * 60_000;
const WATCH_MAX_MS = 60 * 60_000;
const WATCH_NO_HISTORY_MS = 10 * 60_000;

async function insertStopwatch(ctx: MutationCtx, userId: Id<"users">, exercise: string, startedAt: number) {
  const sets = await ctx.db
    .query("sets")
    .withIndex("by_user_exercise", (q) => q.eq("userId", userId).eq("exercise", exercise))
    .order("desc")
    .take(200);
  const longest = Math.max(0, ...sets.map((s) => (s.durationSec ?? 0) * 1000));
  const limit = longest ? Math.min(WATCH_MAX_MS, Math.max(WATCH_MIN_MS, 2 * longest)) : WATCH_NO_HISTORY_MS;
  return await ctx.db.insert("activities", { userId, exercise, startedAt, watchAt: startedAt + limit });
}

async function stopActivity(ctx: MutationCtx, activity: Doc<"activities">, extra: Partial<SetFields> = {}) {
  const endedAt = Date.now();
  await ctx.db.patch(activity._id, { endedAt, watchAt: undefined });
  const durationSec = Math.round((endedAt - activity.startedAt) / 1000);
  return await addSets(ctx, activity.userId, { exercise: activity.exercise, durationSec, ...extra });
}

async function endWorkoutFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  fields: { title?: string; summary?: string },
) {
  for (const a of await openActivities(ctx, userId)) await stopActivity(ctx, a);
  const open = await openWorkout(ctx, userId);
  if (!open) return null;
  await ctx.db.patch(open._id, { endedAt: Date.now(), ...fields });
  return open._id;
}

// ---------- app API ----------

/** Today's workout, its plan and sets, and what's running. Also used by convex/ui.ts. */
export async function currentFor(ctx: QueryCtx, userId: Id<"users">) {
  const workout = await openWorkout(ctx, userId);
  const routine = workout?.routineId ? await ctx.db.get(workout.routineId) : null;
  return {
    workout,
    routine,
    sets: workout ? await workoutSets(ctx, workout._id) : [],
    timers: await runningTimers(ctx, userId),
    activities: await openActivities(ctx, userId),
  };
}

export const current = query({
  args: {},
  handler: async (ctx) => currentFor(ctx, await requireUserId(ctx)),
});

export const history = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => historyFor(ctx, await requireUserId(ctx), limit),
});

export async function historyFor(ctx: QueryCtx, userId: Id<"users">, limit?: number) {
  const workouts = await ctx.db
    .query("workouts")
    .withIndex("by_user_started", (q) => q.eq("userId", userId))
    .order("desc")
    .take(Math.min(limit ?? 30, 100));
  return await Promise.all(workouts.map(async (w) => ({ ...w, sets: await workoutSets(ctx, w._id) })));
}

/** Every set of one exercise, oldest first, for progress charts. */
export const exerciseProgress = query({
  args: { exercise: v.string() },
  handler: async (ctx, { exercise }) => exerciseProgressFor(ctx, await requireUserId(ctx), exercise),
});

export async function exerciseProgressFor(ctx: QueryCtx, userId: Id<"users">, exercise: string) {
  return await ctx.db
    .query("sets")
    .withIndex("by_user_exercise", (q) => q.eq("userId", userId).eq("exercise", exercise))
    .take(1000);
}

export const bodyWeights = query({
  args: {},
  handler: async (ctx) => bodyWeightsFor(ctx, await requireUserId(ctx)),
});

export async function bodyWeightsFor(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("bodyWeights")
    .withIndex("by_user_live", (q) => q.eq("userId", userId).eq("removedAt", undefined))
    .order("desc")
    .take(365);
}

export const recentMessages = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("messages")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .take(60);
    return await Promise.all(
      rows.reverse().map(async (m) => (m.routines ? { ...m, routineCards: await routineCards(ctx, m.routines, userId) } : m)),
    );
  },
});

export const logSet = mutation({
  args: { ...setFields, count: v.optional(v.number()) },
  handler: async (ctx, { count, ...fields }) => {
    const userId = await requireUserId(ctx);
    return await addSets(ctx, userId, fields, count);
  },
});

export const updateSet = mutation({
  args: {
    setId: v.id("sets"),
    reps: v.optional(v.number()),
    weight: v.optional(v.number()),
    durationSec: v.optional(v.number()),
    distance: v.optional(v.number()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, { setId, ...patch }) => {
    const userId = await requireUserId(ctx);
    const s = await ctx.db.get(setId);
    if (!s || s.userId !== userId) throw new Error("Not found");
    await ctx.db.patch(setId, patch);
    // A count changed by hand is the user's count, a label for the camera's (convex/reps.ts).
    if (patch.reps !== undefined) await refreshLabel(ctx, setId, patch.reps);
  },
});

export const deleteSet = mutation({
  args: { setId: v.id("sets") },
  handler: async (ctx, { setId }) => {
    const userId = await requireUserId(ctx);
    const s = await ctx.db.get(setId);
    if (!s || s.userId !== userId) throw new Error("Not found");
    await ctx.db.delete(setId);
    await forgetSetReps(ctx, setId);
  },
});

export const startTimer = mutation({
  args: { label: v.string(), durationSec: v.number() },
  handler: async (ctx, { label, durationSec }) => {
    const userId = await requireUserId(ctx);
    return await startTimerFor(ctx, userId, label, durationSec);
  },
});

export const cancelTimer = mutation({
  args: { timerId: v.id("timers") },
  handler: async (ctx, { timerId }) => {
    const userId = await requireUserId(ctx);
    const t = await ctx.db.get(timerId);
    if (!t || t.userId !== userId) throw new Error("Not found");
    await cancelTimerRow(ctx, t);
  },
});

export const startActivity = mutation({
  args: { exercise: v.string() },
  handler: async (ctx, { exercise }) => {
    const userId = await requireUserId(ctx);
    await ensureWorkout(ctx, userId);
    return await insertStopwatch(ctx, userId, await canonicalName(ctx, userId, exercise), Date.now());
  },
});

export const finishActivity = mutation({
  args: { activityId: v.id("activities") },
  handler: async (ctx, { activityId }) => {
    const userId = await requireUserId(ctx);
    const a = await ctx.db.get(activityId);
    if (!a || a.userId !== userId) throw new Error("Not found");
    if (a.endedAt === undefined) return await stopActivity(ctx, a);
    return null;
  },
});

export const finishWorkout = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return await endWorkoutFor(ctx, userId, {});
  },
});

export const setVoice = mutation({
  args: { voiceId: v.string() },
  returns: v.null(),
  handler: async (ctx, { voiceId }) => {
    const userId = await requireUserId(ctx);
    await ctx.db.patch(userId, { voiceId });
    return null;
  },
});

export const logBodyWeight = mutation({
  args: { weight: v.number(), unit: v.union(v.literal("lb"), v.literal("kg")) },
  returns: v.null(),
  handler: async (ctx, { weight, unit }) => {
    const userId = await requireUserId(ctx);
    await ctx.db.insert("bodyWeights", { userId, weight, unit, at: Date.now(), source: "app" });
    await ctx.db.patch(userId, { weightUnit: unit });
    return null;
  },
});

// ---------- Apple Health ----------

/** Finished workouts the app has not written to Apple Health yet. */
export const unsyncedWorkouts = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const recent = await ctx.db
      .query("workouts")
      .withIndex("by_user_started", (q) => q.eq("userId", userId).gte("startedAt", Date.now() - 30 * DAY))
      .collect();
    const pending = recent.filter((w) => w.endedAt !== undefined && w.healthKitId === undefined);
    return await Promise.all(
      pending.map(async (w) => ({ ...w, sets: await workoutSets(ctx, w._id) })),
    );
  },
});

export const markWorkoutSynced = mutation({
  args: { workoutId: v.id("workouts"), healthKitId: v.string() },
  handler: async (ctx, { workoutId, healthKitId }) => {
    const userId = await requireUserId(ctx);
    const w = await ctx.db.get(workoutId);
    if (!w || w.userId !== userId) throw new Error("Not found");
    await ctx.db.patch(workoutId, { healthKitId });
  },
});

/** Body weights logged in the app that are not in Apple Health yet. */
export const unsyncedBodyWeights = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("bodyWeights")
      .withIndex("by_user_health", (q) => q.eq("userId", userId).eq("healthKitId", undefined))
      .collect();
    return rows.filter((r) => r.source === "app" && r.removedAt === undefined);
  },
});

/** Weights removed as wrong whose Apple Health sample the phone still has to delete. */
export const removedBodyWeights = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("bodyWeights")
      .withIndex("by_user_live", (q) => q.eq("userId", userId).gt("removedAt", 0))
      .order("desc")
      .take(50);
    return rows.filter((r) => r.healthKitId && !r.healthGone).map((r) => ({ _id: r._id, healthKitId: r.healthKitId! }));
  },
});

export const markBodyWeightGone = mutation({
  args: { bodyWeightId: v.id("bodyWeights") },
  handler: async (ctx, { bodyWeightId }) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.get(bodyWeightId);
    if (!row || row.userId !== userId) throw new Error("Not found");
    await ctx.db.patch(bodyWeightId, { healthGone: true });
  },
});

export const markBodyWeightSynced = mutation({
  args: { bodyWeightId: v.id("bodyWeights"), healthKitId: v.string() },
  handler: async (ctx, { bodyWeightId, healthKitId }) => {
    const userId = await requireUserId(ctx);
    const row = await ctx.db.get(bodyWeightId);
    if (!row || row.userId !== userId) throw new Error("Not found");
    await ctx.db.patch(bodyWeightId, { healthKitId });
  },
});

/** Upsert body-mass samples read from Apple Health. */
export const importBodyWeights = mutation({
  args: {
    samples: v.array(
      v.object({ healthKitId: v.string(), weight: v.number(), unit: v.union(v.literal("lb"), v.literal("kg")), at: v.number() }),
    ),
  },
  handler: async (ctx, { samples }) => {
    const userId = await requireUserId(ctx);
    let added = 0;
    for (const s of samples.slice(0, 500)) {
      const existing = await ctx.db
        .query("bodyWeights")
        .withIndex("by_user_health", (q) => q.eq("userId", userId).eq("healthKitId", s.healthKitId))
        .first();
      if (existing) continue;
      await ctx.db.insert("bodyWeights", { userId, ...s, source: "health" });
      added++;
    }
    return added;
  },
});

// ---------- internal ----------

/** A timer's workflow reached the end: mark it done and log the hold. Returns what it logged. */
export const finishTimer = internalMutation({
  args: { timerId: v.id("timers") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { timerId }) => {
    const t = await ctx.db.get(timerId);
    if (t?.status !== "running") return null;
    await ctx.db.patch(timerId, { status: "done" });
    const logged = await logTimedSet(ctx, t, t.durationSec);
    // A routine's step: the run moves on.
    if (t.runId) await ctx.scheduler.runAfter(0, internal.routineRun.stepEnded, { runId: t.runId, timerId });
    else {
      // Any other timer (a rest they asked for) ending while the routine is paused: carry on.
      const run = await activeRun(ctx, t.userId);
      if (run?.status === "paused") await ctx.scheduler.runAfter(0, internal.routineRun.breakEnded, { runId: run._id });
    }
    return logged;
  },
});

/** Add (or take off) time: the old workflow is canceled and a new one planned. */
async function extendTimerRow(ctx: MutationCtx, t: Doc<"timers">, seconds: number) {
  if (t.status !== "running") return null;
  await stopTimerFlow(ctx, t);
  const endsAt = Math.max(Date.now() + 1000, t.endsAt + seconds * 1000);
  await ctx.db.patch(t._id, { endsAt, durationSec: Math.round((endsAt - t.startedAt) / 1000) });
  await startTimerFlow(ctx, t._id, { isNew: false });
  return endsAt;
}

/**
 * "That's it on this side": end the first side of a per-side countdown now. It keeps what it held,
 * and the countdown moves so the second side gets its full time from now.
 */
async function switchSidesRow(ctx: MutationCtx, t: Doc<"timers">) {
  if (t.status !== "running" || !t.perSideSec) return null;
  const now = Date.now();
  const held = Math.round((now - t.startedAt) / 1000);
  if (held >= t.perSideSec) return null;
  await stopTimerFlow(ctx, t);
  await ctx.db.patch(t._id, { startedAt: now - t.perSideSec * 1000, endsAt: now + t.perSideSec * 1000, durationSec: t.perSideSec * 2, firstSideSec: held });
  await startTimerFlow(ctx, t._id, { isNew: false });
  return held;
}

export const toolSwitchSides = internalMutation({
  args: { userId: v.id("users") },
  returns: v.string(),
  handler: async (ctx, { userId }) => {
    const t = (await runningTimers(ctx, userId)).filter((x) => x.perSideSec).sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!t) return "Failed: no per-side countdown is running.";
    const held = await switchSidesRow(ctx, t);
    if (held === null) return `${t.label} is already on its second side.`;
    return `${t.label}: the first side ends at ${formatDuration(held)}, and the second side's ${formatDuration(t.perSideSec!)} starts now. Say "Switch sides." in your reply; the app won't.`;
  },
});

export const extendTimer = mutation({
  args: { timerId: v.id("timers"), seconds: v.number() },
  returns: v.null(),
  handler: async (ctx, { timerId, seconds }) => {
    const userId = await requireUserId(ctx);
    const t = await ctx.db.get(timerId);
    if (!t || t.userId !== userId) throw new Error("Not found");
    await extendTimerRow(ctx, t, seconds);
    return null;
  },
});

export const toolExtendTimer = internalMutation({
  args: { userId: v.id("users"), seconds: v.number() },
  returns: v.string(),
  handler: async (ctx, { userId, seconds }) => {
    const t = (await runningTimers(ctx, userId)).sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!t) return "No countdown is running.";
    const endsAt = await extendTimerRow(ctx, t, seconds);
    const left = Math.round(((endsAt ?? t.endsAt) - Date.now()) / 1000);
    return `${seconds >= 0 ? "Added" : "Took off"} ${formatDuration(Math.abs(seconds))} on ${t.label}; ${formatDuration(left)} left.`;
  },
});

/** Old scheduled timer ends from before timers became workflows. */
export const markTimerDone = internalMutation({
  args: { timerId: v.id("timers") },
  handler: async (ctx, { timerId }) => {
    const t = await ctx.db.get(timerId);
    if (t?.status !== "running") return;
    await ctx.db.patch(timerId, { status: "done" });
    await logTimedSet(ctx, t, t.durationSec);
  },
});

export const saveMessage = internalMutation({
  args: {
    userId: v.id("users"),
    role: v.union(v.literal("user"), v.literal("coach")),
    text: v.string(),
    actions: v.optional(v.array(v.string())),
    replyTo: v.optional(v.id("messages")),
    audioUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("messages", { ...args, at: Date.now() });
  },
});

/**
 * A turn's spoken reply. Saved once per turn. If something was said while it was being
 * prepared (the turn has a newer message to answer), it isn't saved: the turn makes another
 * model call that sees everything, and that reply is the one saved. Returns whether it saved.
 */
export const saveReply = internalMutation({
  args: {
    turnId: v.id("turns"),
    replyTo: v.optional(v.id("messages")),
    text: v.string(),
    actions: v.array(v.string()),
    shows: v.optional(v.array(v.string())),
    audioUrl: v.optional(v.string()),
    // The reply is a sayIf case (convex/turns.ts, matchedCase).
    fromCase: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, { turnId, replyTo, fromCase, ...fields }) => {
    const t = await ctx.db.get(turnId);
    // A dropped draft's reply was deleted with it; saving it here put it back in the chat.
    if (!t || t.replied || t.dropped) return false;
    if (replyTo && (t.replyTo !== replyTo || t.injected)) return false;
    const streamedTo = t.streamMessageId ? await ctx.db.get(t.streamMessageId) : null;
    if (streamedTo) {
      // Streamed: the sentences were said as they came. Words not among them (a sayIf case,
      // "Sorry, I lost my train of thought") are said after them.
      const parts = [...(streamedTo.parts ?? [])];
      const said = parts.map((p) => p.text).join(" ").replace(/\s+/g, " ");
      if (fields.text.trim() && !said.includes(fields.text.replace(/\s+/g, " ").trim())) {
        parts.push({ text: fields.text, ready: true, ...(fields.audioUrl ? { audioUrl: fields.audioUrl } : {}) });
      }
      await ctx.db.patch(streamedTo._id, {
        text: parts.map((p) => p.text).join(" "),
        parts,
        streaming: false,
        actions: fields.actions,
        ...(fields.shows ? { shows: fields.shows } : {}),
        ...(t.share ? { share: t.share } : {}),
        ...(t.routines?.length ? { routines: t.routines } : {}),
      });
    } else {
      await ctx.db.insert("messages", { userId: t.userId, role: "coach", replyTo: t.replyTo, ...fields, ...(t.share ? { share: t.share } : {}), ...(t.routines?.length ? { routines: t.routines } : {}), at: Date.now() });
    }
    await ctx.db.patch(turnId, { replied: true, ...(fromCase ? { saidCase: { when: fromCase, text: fields.text } } : {}) });
    // The model's thread gets the case that was said, as its own words, so it knows what was heard.
    if (fromCase) {
      await saveMessages(ctx, components.agent, {
        threadId: t.threadId,
        userId: t.userId,
        agentName: "Coach",
        promptMessageId: t.joinedIds?.at(-1) ?? t.promptMessageId,
        messages: [{ role: "assistant", content: fields.text }],
      });
    }
    // A case for a best already said so: skip the app's own "New best" line.
    if (fromCase === "best") {
      for (const r of await ctx.db.query("turnSpeech").withIndex("by_turn", (q) => q.eq("turnId", turnId)).collect()) {
        if (r.kind === "after" && !r.posted) await ctx.db.patch(r._id, { posted: true });
      }
    }
    // Lines the turn's writes added ("New best: …") follow the reply (convex/turnSpeech.ts).
    await postAfterLines(ctx, turnId);
    return true;
  },
});

/** The fast path's timer: started before the coach has decided anything. */
// ---------- the start mark ----------
// When the user starts something ("OK, starting"), the fast path marks the moment as a pending
// timer and plays the start tone. The coach then decides what it was: startTimer gives the mark
// a length (it counts from the mark), startStopwatch turns it into a stopwatch from the mark,
// and a mark nobody used is dropped when the turn ends.

export const startMark = internalMutation({
  args: { userId: v.id("users") },
  returns: v.id("timers"),
  handler: async (ctx, { userId }) => {
    const now = Date.now();
    const markId = await ctx.db.insert("timers", {
      userId,
      label: "Starting",
      durationSec: 0,
      startedAt: now,
      endsAt: now,
      status: "pending",
    });
    // The tone, then "Starting." right after it (said over the tone, it drowned the tone out).
    await planStartTone(ctx, markId, "Starting.");
    return markId;
  },
});

async function pendingMark(ctx: MutationCtx, markId: Id<"timers"> | undefined) {
  const m = markId ? await ctx.db.get(markId) : null;
  return m?.status === "pending" ? m : null;
}

/** startTimer in a turn with a mark: the mark becomes the countdown, counting from the mark. */
export const timerFromMark = internalMutation({
  args: {
    markId: v.id("timers"),
    label: v.string(),
    durationSec: v.number(),
    exercise: v.optional(v.string()),
    continues: v.optional(v.boolean()),
    perSideSec: v.optional(v.number()),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { markId, label, durationSec, exercise, continues, perSideSec }) => {
    const m = await pendingMark(ctx, markId);
    if (!m) return null;
    const seconds = Math.max(1, Math.min(Math.round(durationSec), 4 * 60 * 60));
    if (exercise) await ensureWorkout(ctx, m.userId);
    await ctx.db.patch(m._id, {
      label,
      ...(exercise ? { exercise: await canonicalName(ctx, m.userId, exercise) } : {}),
      ...(continues ? { continues } : {}),
      ...(perSideSec ? { perSideSec: Math.round(perSideSec) } : {}),
      durationSec: seconds,
      endsAt: m.startedAt + seconds * 1000,
      status: "running",
    });
    await startTimerFlow(ctx, m._id, { isNew: false });
    const ago = Math.round((Date.now() - m.startedAt) / 1000);
    const sides = perSideSec ? `, ${formatDuration(perSideSec)} per side with "Switch sides." halfway` : "";
    return `Started a ${formatDuration(seconds)} ${label} countdown${sides}, from when they said it (${ago}s ago).`;
  },
});

/** startStopwatch in a turn with a mark: a stopwatch from the mark. */
export const stopwatchFromMark = internalMutation({
  args: { markId: v.id("timers"), exercise: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { markId, exercise }) => {
    const m = await pendingMark(ctx, markId);
    if (!m) return null;
    await ensureWorkout(ctx, m.userId);
    const name = await canonicalName(ctx, m.userId, exercise);
    await insertStopwatch(ctx, m.userId, name, m.startedAt);
    await ctx.db.patch(m._id, { status: "cancelled" });
    return `Stopwatch started for ${name} from when they said it.`;
  },
});

export const dropMark = internalMutation({
  args: { markId: v.id("timers") },
  returns: v.boolean(),
  handler: async (ctx, { markId }) => {
    const m = await pendingMark(ctx, markId);
    if (m) await ctx.db.patch(m._id, { status: "cancelled" });
    return !!m;
  },
});

// ---------- coach tools (callers pass the signed-in userId) ----------

const vUser = { userId: v.id("users") };

export const toolLogSet = internalMutation({
  args: { ...vUser, ...setFields, count: v.optional(v.number()) },
  returns: v.string(),
  handler: async (ctx, { userId, count, ...fields }) => `Logged ${await addSets(ctx, userId, fields, count)}`,
});

export const toolRepeatLastSet = internalMutation({
  args: { ...vUser, count: v.optional(v.number()) },
  returns: v.string(),
  handler: async (ctx, { userId, count }) => {
    const last = await ctx.db
      .query("sets")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .first();
    if (!last) return "There is no previous set to repeat.";
    const { _id, _creationTime, userId: _u, workoutId: _w, at: _a, ...fields } = last;
    return `Logged ${await addSets(ctx, userId, fields, count)}`;
  },
});

/**
 * The set the coach means: the `number`th set of `of` (the last if no number) on `day`, or in the
 * workout under way, or today, in the order the coach's state lists them; with neither `of` nor
 * `day`, the most recent set of all.
 */
async function pickSet(ctx: QueryCtx, userId: Id<"users">, of?: string, number?: number, day?: string) {
  if (!of && !day) {
    return await ctx.db
      .query("sets")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .first();
  }
  // The day named, else the workout under way, else today: the same groups the coach is shown
  // ("Previous 14 days" and "Done so far"), so any set it can see it can name.
  const workout = day ? null : await openWorkout(ctx, userId);
  let rows: Doc<"sets">[];
  if (workout) rows = await workoutSets(ctx, workout._id);
  else {
    const offset = await offsetOf(ctx, userId);
    const start = dayStart(day ?? localDay(Date.now(), offset), offset);
    rows = await ctx.db
      .query("sets")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", start).lt("at", start + DAY))
      .order("asc")
      .take(300);
  }
  if (of) {
    const name = (await canonicalName(ctx, userId, of)).toLowerCase();
    rows = rows.filter((s) => s.exercise.toLowerCase() === name);
  }
  return (number ? rows[number - 1] : rows[rows.length - 1]) ?? null;
}

const vWhich = { setOf: v.optional(v.string()), number: v.optional(v.number()), day: v.optional(v.string()) };

export const toolRemoveSet = internalMutation({
  args: { ...vUser, ...vWhich },
  returns: v.string(),
  handler: async (ctx, { userId, setOf, number, day }) => {
    const s = await pickSet(ctx, userId, setOf, number, day);
    if (!s) return setOf ? `No ${number ? `set ${number} of ` : ""}${setOf} logged ${day ?? "today"}.` : "Nothing to remove.";
    await ctx.db.delete(s._id);
    await forgetSetReps(ctx, s._id);
    return `Removed ${describeSet(s)}`;
  },
});

/** Change or add details on a logged set, including one a timer logged. */
export const toolEditSet = internalMutation({
  args: { ...vUser, ...vWhich, ...setFields, exercise: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { userId, setOf, number, day, ...changes }) => {
    const s = await pickSet(ctx, userId, setOf, number, day);
    if (!s) return "No such set to change.";
    const patch = { ...changes, ...(changes.exercise ? { exercise: await canonicalName(ctx, userId, changes.exercise) } : {}) };
    await ctx.db.patch(s._id, patch);
    if (changes.reps !== undefined) await refreshLabel(ctx, s._id, changes.reps);
    return `Changed that set to ${describeSet({ ...s, ...patch })}`;
  },
});

export const toolStartActivity = internalMutation({
  args: { ...vUser, exercise: v.string() },
  returns: v.string(),
  handler: async (ctx, { userId, exercise }) => {
    await ensureWorkout(ctx, userId);
    const name = await canonicalName(ctx, userId, exercise);
    await insertStopwatch(ctx, userId, name, Date.now());
    return `Stopwatch started for ${name}.`;
  },
});

export const toolStopActivity = internalMutation({
  args: {
    ...vUser,
    exercise: v.optional(v.string()),
    reps: v.optional(v.number()),
    weight: v.optional(v.number()),
    weightUnit: v.optional(v.string()),
    distance: v.optional(v.number()),
    distanceUnit: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { userId, exercise, ...extra }) => {
    const open = (await openActivities(ctx, userId)).sort((a, b) => b.startedAt - a.startedAt);
    if (open.length === 0) return "No stopwatch is running.";
    const target = exercise
      ? (open.find((a) => a.exercise.toLowerCase().includes(exercise.toLowerCase())) ?? open[0])
      : open[0];
    const logged = await stopActivity(ctx, target, extra);
    return `Stopped. Logged ${logged}.`;
  },
});

export const toolStartTimer = internalMutation({
  args: {
    ...vUser,
    label: v.string(),
    durationSec: v.number(),
    exercise: v.optional(v.string()),
    continues: v.optional(v.boolean()),
    perSideSec: v.optional(v.number()),
  },
  returns: v.string(),
  handler: async (ctx, { userId, label, durationSec, exercise, continues, perSideSec }) => {
    await startTimerFor(ctx, userId, label, durationSec, exercise, continues, perSideSec);
    if (perSideSec) return `Started ${label}: ${formatDuration(perSideSec)} per side, both sides in one countdown (${formatDuration(durationSec)}); it says "Switch sides." halfway${exercise ? ` and logs ${exercise} per side` : ""}.`;
    return exercise
      ? `Started a ${formatDuration(durationSec)} ${label} timer; it logs ${exercise} when it ends.`
      : `Started a ${formatDuration(durationSec)} ${label} timer.`;
  },
});

export const toolKeepGoing = internalMutation({
  args: vUser,
  returns: v.string(),
  handler: async (ctx, { userId }) => {
    const now = Date.now();
    const running = (await runningTimers(ctx, userId)).filter((t) => t.exercise).sort((a, b) => b.startedAt - a.startedAt)[0];
    const ended = running
      ? null
      : (await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "done")).order("desc").take(5))
          .filter((t) => t.exercise && t.endsAt > now - 60_000)
          .sort((a, b) => b.endsAt - a.endsAt)[0];
    const timer = running ?? ended;
    if (!timer?.exercise) return "No exercise countdown is running or just ended, so there's nothing to keep going from. Start a stopwatch instead.";
    const so = formatDuration(Math.round((now - timer.startedAt) / 1000));
    if (timer.runId) {
      const run = await ctx.db.get(timer.runId);
      if (!running || !run || run.timerId !== timer._id) return "That routine step already ended and the routine moved on. Start a stopwatch for the extra time with startStopwatch.";
      await holdPast(ctx, run, timer);
      return `${timer.exercise} keeps going: the routine step now counts up from when it started (${so} so far) and waits for "done", which logs the whole hold.`;
    }
    if (running) {
      await dropTimerRow(ctx, timer);
    } else {
      // The countdown already logged its time; the stopwatch's set replaces it.
      const last = await ctx.db
        .query("sets")
        .withIndex("by_user_exercise", (q) => q.eq("userId", userId).eq("exercise", timer.exercise!))
        .order("desc")
        .first();
      if (last && last.at >= timer.startedAt) await ctx.db.delete(last._id);
    }
    await insertStopwatch(ctx, userId, timer.exercise, timer.startedAt);
    return `${timer.exercise} keeps going: an open stopwatch from when the countdown started (${so} so far). "Done" stops it and logs the whole hold.`;
  },
});

export const toolCancelTimers = internalMutation({
  args: vUser,
  returns: v.string(),
  handler: async (ctx, { userId }) => {
    const timers = await runningTimers(ctx, userId);
    for (const t of timers) await cancelTimerRow(ctx, t);
    return `Cancelled ${timers.length} timer(s)${timers.some((t) => t.exercise) ? "; logged the time held" : ""}.`;
  },
});

export const toolStartWorkout = internalMutation({
  args: { ...vUser, focus: v.optional(v.string()), routineName: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { userId, focus, routineName }) => {
    const workoutId = await ensureWorkout(ctx, userId);
    let routine: Doc<"routines"> | null = null;
    if (routineName) {
      const all = await ctx.db
        .query("routines")
        .withIndex("by_user_name", (q) => q.eq("userId", userId))
        .collect();
      const n = routineName.toLowerCase();
      routine = all.find((r) => r.name.toLowerCase() === n) ?? all.find((r) => r.name.toLowerCase().includes(n)) ?? null;
    }
    await ctx.db.patch(workoutId, {
      ...(focus ? { focus } : {}),
      ...(routine ? { routineId: routine._id, focus: focus ?? routine.focus } : {}),
    });
    if (routineName && !routine) return `Workout started. No saved routine called ${routineName}.`;
    return routine ? `Workout started with routine ${describeRoutine(routine)}` : "Workout started.";
  },
});

export const toolEndWorkout = internalMutation({
  args: { ...vUser, title: v.optional(v.string()), summary: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { userId, ...fields }) =>
    (await endWorkoutFor(ctx, userId, fields)) ? "Workout ended and saved." : "There was no open workout.",
});

const LB_PER_KG = 2.20462;
const inLb = (w: { weight: number; unit: "lb" | "kg" }) => (w.unit === "kg" ? w.weight * LB_PER_KG : w.weight);

async function liveWeights(ctx: QueryCtx, userId: Id<"users">, take: number) {
  return await ctx.db
    .query("bodyWeights")
    .withIndex("by_user_live", (q) => q.eq("userId", userId).eq("removedAt", undefined))
    .order("desc")
    .take(take);
}

export const toolLogBodyWeight = internalMutation({
  args: { ...vUser, weight: v.number(), unit: v.union(v.literal("lb"), v.literal("kg")), confirmed: v.optional(v.boolean()) },
  returns: v.string(),
  handler: async (ctx, { userId, weight, unit, confirmed }) => {
    // Speech recognition dropped the "2" from "240", and 40 lb went into Apple Health. A weight
    // far from the last one is said back before it's kept.
    const [last] = await liveWeights(ctx, userId, 1);
    if (last && !confirmed) {
      const off = Math.abs(inLb({ weight, unit }) - inLb(last)) / inLb(last);
      if (off > 0.1) {
        return `Failed, not logged: ${weight}${unit} is ${Math.round(off * 100)}% away from their last weight, ${last.weight}${last.unit}, so it may be misheard. Ask them to confirm the number, then log it again with confirmed.`;
      }
    }
    // The same weight again within a few minutes is the same weigh-in.
    if (last && last.weight === weight && last.unit === unit && Date.now() - last.at < 10 * 60_000) return `Already logged ${weight}${unit} just now.`;
    await ctx.db.insert("bodyWeights", { userId, weight, unit, at: Date.now(), source: "app" });
    await ctx.db.patch(userId, { weightUnit: unit });
    return `Logged body weight ${weight}${unit}.`;
  },
});

const MAX_FACTS = 40;

/** Keep something they told the coach about themselves. A fact on the same subject replaces the old one. */
export const toolRemember = internalMutation({
  args: { ...vUser, fact: v.string(), replaces: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { userId, fact, replaces }) => {
    const user = await ctx.db.get(userId);
    const old = (user?.facts ?? []).filter((f) => !(replaces && f.toLowerCase().includes(replaces.toLowerCase())) && f.toLowerCase() !== fact.trim().toLowerCase());
    await ctx.db.patch(userId, { facts: [...old, fact.trim()].slice(-MAX_FACTS) });
    return `Remembered: ${fact.trim()}`;
  },
});

export const toolForget = internalMutation({
  args: { ...vUser, about: v.string() },
  returns: v.string(),
  handler: async (ctx, { userId, about }) => {
    const user = await ctx.db.get(userId);
    const facts = user?.facts ?? [];
    const kept = facts.filter((f) => !f.toLowerCase().includes(about.toLowerCase()));
    if (kept.length === facts.length) return `Failed: nothing remembered about "${about}".`;
    await ctx.db.patch(userId, { facts: kept });
    return `Forgot ${facts.length - kept.length} thing${facts.length - kept.length === 1 ? "" : "s"} about "${about}".`;
  },
});

/** Remove a weight that was wrong, here and from Apple Health (the phone deletes the sample). */
export const toolRemoveBodyWeight = internalMutation({
  args: { ...vUser, weight: v.number(), unit: v.union(v.literal("lb"), v.literal("kg")) },
  returns: v.string(),
  handler: async (ctx, { userId, weight, unit }) => {
    const rows = await liveWeights(ctx, userId, 30);
    const row = rows.find((r) => r.weight === weight && r.unit === unit);
    if (!row) return `Failed: no ${weight}${unit} weight in their recent entries (${rows.slice(0, 5).map((r) => `${r.weight}${r.unit}`).join(", ") || "none"}).`;
    await ctx.db.patch(row._id, { removedAt: Date.now() });
    return `Removed the ${weight}${unit} weight logged ${Math.round((Date.now() - row.at) / 60_000)} minutes ago${row.healthKitId ? ", and from Apple Health" : ""}.`;
  },
});

export const toolHistory = internalQuery({
  args: { ...vUser, days: v.number(), exercise: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { userId, days, exercise }) => {
    const since = Date.now() - Math.min(Math.max(days, 1), 730) * DAY;
    const offset = await offsetOf(ctx, userId);
    let sets: Doc<"sets">[];
    if (exercise) {
      const name = await canonicalName(ctx, userId, exercise);
      sets = await ctx.db
        .query("sets")
        .withIndex("by_user_exercise", (q) => q.eq("userId", userId).eq("exercise", name).gte("at", since))
        .order("desc")
        .take(300);
    } else {
      sets = await ctx.db
        .query("sets")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", since))
        .order("desc")
        .take(500);
    }
    if (sets.length === 0) return "Nothing logged in that period.";
    const byDay = new Map<string, Doc<"sets">[]>();
    for (const s of sets) {
      const day = localDay(s.at, offset);
      byDay.set(day, [...(byDay.get(day) ?? []), s]);
    }
    const now = Date.now();
    return [...byDay].map(([day, rows]) => `${dayLabel(day, now, offset)}: ${summarizeSets(rows.reverse()).join("; ")}`).join("\n");
  },
});

export const toolBests = internalQuery({
  args: { ...vUser, exercise: v.string() },
  returns: v.string(),
  handler: async (ctx, { userId, exercise }) => {
    const name = await canonicalName(ctx, userId, exercise);
    const offset = await offsetOf(ctx, userId);
    const sets = await ctx.db
      .query("sets")
      .withIndex("by_user_exercise", (q) => q.eq("userId", userId).eq("exercise", name))
      .take(2000);
    if (sets.length === 0) return `No ${name} logged yet.`;
    const max = (f: (s: Doc<"sets">) => number | undefined) =>
      sets.reduce<Doc<"sets"> | null>((best, s) => ((f(s) ?? -1) > (best ? (f(best) ?? -1) : -1) ? s : best), null);
    const lines = [`${name}: ${sets.length} sets logged since ${localDay(sets[0].at, offset)}.`];
    const heaviest = max((s) => s.weight);
    if (heaviest?.weight) lines.push(`Heaviest: ${describeSet(heaviest)} on ${localDay(heaviest.at, offset)}.`);
    const mostReps = max((s) => s.reps);
    if (mostReps?.reps) lines.push(`Most reps in a set: ${describeSet(mostReps)}.`);
    const longest = max((s) => s.durationSec);
    if (longest?.durationSec) lines.push(`Longest: ${describeSet(longest)}.`);
    const farthest = max((s) => s.distance);
    if (farthest?.distance) lines.push(`Farthest: ${describeSet(farthest)}.`);
    const e1rm = max((s) => (s.weight && s.reps ? s.weight * (1 + s.reps / 30) : undefined));
    if (e1rm?.weight && e1rm.reps && e1rm.reps > 1)
      lines.push(`Estimated one-rep max: about ${Math.round(e1rm.weight * (1 + e1rm.reps / 30))}${e1rm.weightUnit ?? ""}.`);
    return lines.join(" ");
  },
});

/** Everything the coach reads before it answers. */
export const currentUserId = internalQuery({
  args: {},
  returns: v.id("users"),
  handler: async (ctx) => await requireUserId(ctx),
});

export const coachContext = internalQuery({
  // `since`: when the current turn began. Sets logged after it are marked as the turn's own.
  args: { userId: v.id("users"), since: v.optional(v.number()) },
  handler: async (ctx, { userId, since }) => coachContextFor(ctx, userId, since),
});

/** The state the coach is shown before each model call (coachPrompt.ts, currentState). */
export async function coachContextFor(ctx: QueryCtx, userId: Id<"users">, since?: number) {
  {
    const now = Date.now();
    // Every read runs at once except the three that need the open workout, which follow it. One
    // after another they took 80-300 ms, inside conversation.sayAndBegin, before each turn's
    // first model call.
    const workoutReads = openWorkout(ctx, userId).then(async (workout) => {
      const [routine, sets] = await Promise.all([
        workout?.routineId ? ctx.db.get(workout.routineId) : null,
        workout ? workoutSets(ctx, workout._id) : ([] as Doc<"sets">[]),
      ]);
      return { workout, routine, sets, cameraSets: await describeRepSets(ctx, userId, workout, sets) };
    });
    const [
      { workout, routine, sets, cameraSets },
      user,
      allTimers,
      activities,
      recentSets,
      offset,
      routines,
      lastWeight,
      messages,
      run,
      pose,
      camera,
      hr,
      display,
      goals,
    ] = await Promise.all([
      workoutReads,
      ctx.db.get(userId),
      runningTimers(ctx, userId),
      openActivities(ctx, userId),
      ctx.db
        .query("sets")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", now - 14 * DAY))
        .order("desc")
        .take(300),
      offsetOf(ctx, userId),
      ctx.db
        .query("routines")
        .withIndex("by_user_name", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("bodyWeights")
        .withIndex("by_user_live", (q) => q.eq("userId", userId).eq("removedAt", undefined))
        .order("desc")
        .first(),
      ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", userId))
        .order("desc")
        .take(16),
      describeRun(ctx, userId, now),
      describePose(ctx, userId, now),
      ctx.db.query("cameraWish").withIndex("by_user", (q) => q.eq("userId", userId)).unique(),
      latestHeartRate(ctx, userId),
      displayOf(ctx, userId),
      describeGoals(ctx, userId, now),
    ]);
    const timers = allTimers.filter((t) => t.endsAt > now);
    const byDay = new Map<string, Doc<"sets">[]>();
    for (const s of recentSets.filter((s) => s.workoutId !== workout?._id)) {
      const day = localDay(s.at, offset);
      byDay.set(day, [...(byDay.get(day) ?? []), s]);
    }
    const lastSet = sets.length ? sets[sets.length - 1] : null;
    return {
      userId,
      voiceId: user?.voiceId ?? null,
      weightUnit: user?.weightUnit ?? null,
      facts: user?.facts ?? [],
      workout: workout
        ? {
            minutesIn: Math.round((now - workout.startedAt) / 60000),
            focus: workout.focus ?? null,
            routine: routine ? describeRoutine(routine) : null,
            done: summarizeSets(sets),
            secondsSinceLastSet: lastSet ? Math.round((now - lastSet.at) / 1000) : null,
          }
        : null,
      timers: timers.map((t) => {
        const left = Math.max(0, Math.round((t.endsAt - now) / 1000));
        if (!t.perSideSec) return `${t.label}: ${left} seconds remaining of ${t.durationSec}`;
        const into = Math.round((now - t.startedAt) / 1000);
        const side = into < t.perSideSec ? 1 : 2;
        const sideLeft = side === 1 ? t.perSideSec - into : left;
        return `${t.label}: side ${side} of 2, ${sideLeft} seconds remaining on this side (${left} seconds total)`;
      }),
      run,
      pose,
      camera,
      heartRate: hr && now - hr.at < 120_000 ? describeHeartRate(hr, now) : null,
      display,
      goals,
      cameraSets,
      stopwatches: activities.map((a) => `${a.exercise}, running ${Math.round((now - a.startedAt) / 1000)}s`),
      recentDays: [...byDay].map(([day, rows]) => `${dayLabel(day, now, offset)}: ${summarizeSets(rows.reverse()).join("; ")}`),
      routines: routines.map(describeRoutine),
      thisTurn: since === undefined ? [] : summarizeSets(recentSets.filter((s) => s.at >= since).reverse()),
      lastBodyWeight: lastWeight
        ? `${lastWeight.weight}${lastWeight.unit} on ${localDay(lastWeight.at, offset)}`
        : null,
      messages: messages.reverse().map((m) => ({ role: m.role, text: m.text, actions: m.actions ?? [], id: m._id })),
    };
  }
}

/** For CLI tests: the reply to a message and how long it took, in ms. */
export const replyFor = internalQuery({
  args: { replyTo: v.id("messages") },
  returns: v.any(),
  handler: async (ctx, { replyTo }) => {
    const r = (await ctx.db.query("messages").withIndex("by_replyTo", (q) => q.eq("replyTo", replyTo)).take(5)).find((m) => !m.ack);
    const asked = await ctx.db.get(replyTo);
    if (!r || !asked) return null;
    return { ms: r.at - asked.at, text: r.text, actions: r.actions, audio: !!r.audioUrl };
  },
});

// ---------- the routine runner's tools (convex/routineRun.ts) ----------

export const toolRunRoutine = internalMutation({
  args: { ...vUser, routineName: v.optional(v.string()), steps: v.optional(v.array(vRoutineItem)), turnId: v.optional(v.id("turns")) },
  returns: v.string(),
  handler: async (ctx, { userId, routineName, steps, turnId }) => {
    if (steps?.length) {
      const items = steps.map((s) => ({ ...s, exercise: s.exercise.trim() })).filter((s) => s.exercise);
      if (!items.length) return "Failed: the steps have no exercises.";
      await startRun(ctx, userId, { name: routineName?.trim() || items.map((s) => s.exercise).join(", then "), items }, turnId);
      return `Running ${items.length} steps back to back: the app is recording its lines and will announce and start the first step in a few seconds. Keep your reply to one short sentence; don't describe the first step, the app says it.`;
    }
    if (!routineName) return "Failed: give a saved routine's name or the steps to run.";
    const all = await ctx.db
      .query("routines")
      .withIndex("by_user_name", (q) => q.eq("userId", userId))
      .collect();
    const n = routineName.toLowerCase();
    const routine = all.find((r) => r.name.toLowerCase() === n) ?? all.find((r) => r.name.toLowerCase().includes(n));
    if (!routine) return `No saved routine called ${routineName}.`;
    await startRun(ctx, userId, routine, turnId);
    return `Running ${routine.name}: the app is recording its lines and will announce and start the first step in a few seconds. Keep your reply to one short sentence; don't describe the first step, the app says it.`;
  },
});

export const toolRoutine = internalMutation({
  args: {
    ...vUser,
    action: v.union(v.literal("next"), v.literal("skip"), v.literal("pause"), v.literal("resume"), v.literal("restart"), v.literal("stop"), v.literal("goTo")),
    step: v.optional(v.number()),
    to: v.optional(v.number()),
    set: v.optional(v.number()),
    startsAt: v.optional(v.number()),
    turnId: v.optional(v.id("turns")),
    did: v.optional(v.object({ durationSec: v.optional(v.number()), reps: v.optional(v.number()) })),
  },
  returns: v.string(),
  handler: async (ctx, { userId, action, step, to, set, startsAt, turnId, did }) =>
    await routineControl(ctx, userId, action, {
      ...(did ? { did } : {}),
      ...(turnId ? { turnId } : {}),
      ...(step !== undefined ? { item: step } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(set !== undefined ? { set } : {}),
      ...(startsAt ? { startsAt } : {}),
    }),
});

export const toolAdjustRoutineStep = internalMutation({
  // Every field a routine step has but its exercise (schema.ts, vRoutineItem), so the coach can
  // change anything about the step it's on, rest included.
  args: { ...vUser, ...vRoutineItem.omit("exercise").fields },
  returns: v.string(),
  handler: async (ctx, { userId, ...change }) => await adjustRoutine(ctx, userId, change),
});
