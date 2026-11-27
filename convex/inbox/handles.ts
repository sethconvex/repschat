// Handle tools: each starts something that ends later and returns a handle (the input of its
// status tool) at once. Whatever ends it posts the outcome with `postHandleOutcome` from a
// mutation:
// - startStopwatch: it's stopped, by stopStopwatch, endWorkout or the watchdog (`stopwatchEnded`).
// - lookAtCamera, readHeartRate: the phone answers or the request times out (device.ts, settle).
// - sayIf: every call it checks has its outcome (`checkSayIfs`).
// The old engine had these as `handle` tools and delivered each outcome itself, as a call to the
// status tool. The engine has no such tool now (its `start` tools hold the turn until the
// output), so the outcome goes into the thread as a user record in the same words and a
// `handleDone` event asks for the model call that answers it (handlers.ts).

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { activeRun } from "../routineRun";
import { postAppLine } from "../appLines";
import { coach } from "./coach";
import { userOf, vCall } from "./tools";

/** A start mark the fast classifier made (training.ts, markStart), not yet used or dropped. */
const startMarkOf = (ctx: MutationCtx, userId: Id<"users">) =>
  ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "pending")).first();

const secondsLeft = (t: Doc<"timers">) => Math.max(0, Math.round((t.endsAt - Date.now()) / 1000));

/**
 * A handle tool's result: what the old engine's `handle` option returned to the model in place
 * of the handle (handleStartedText in its core.ts), word for word.
 */
const started = (status: string, handle: Record<string, string>) =>
  `Started. The result will be posted to this conversation when it finishes. To check on it, call ${status} with ${JSON.stringify(handle)}.`;

/**
 * A handle's outcome, into the conversation: the old engine's delivery (a note, then a call to
 * the status tool and its result) as one user record in those words, and the `handleDone`
 * event that answers it (handlers.ts). Both are keyed by the call, so a second outcome for it
 * adds nothing. `coach.saveMessage` runs no handler; the event does.
 */
export async function postHandleOutcome(ctx: MutationCtx, o: { threadId: string; toolCallId: string; tool: string; status: string; handle: Record<string, string>; result: unknown }) {
  const content = `[A job from earlier in this conversation has finished.]\n${o.status}(${JSON.stringify(o.handle)}) returned: ${JSON.stringify(o.result)}`;
  const saved = await coach.saveMessage(ctx, { threadId: o.threadId, message: { role: "user", content }, id: `handle:${o.toolCallId}` });
  if (saved) await coach.queue(ctx, o.threadId, { event: { type: "handleDone", tool: o.tool, handle: o.toolCallId }, id: `handleDone:${o.toolCallId}` });
}

// ---------- countdowns ----------

/** In startTimer's error when a routine runs. coach.ts's `stopWhen` (quietStop) finds the error by it. */
export const OWN_CLOCK = "times its own steps and rests";

/** Starts a countdown. timerFlow.ts says its cues and its end, into the coach's thread too. */
export const startTimer = internalMutation({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input: i, threadId }): Promise<string> => {
    const userId = await userOf(ctx, threadId);
    // A routine times its own steps and rests. A second clock beside it ran out of step with it
    // (2026-11-24: a separate bridge timer, then the paused routine woke and timed it again).
    const run = await activeRun(ctx, userId);
    const name = i.exercise?.toLowerCase().trim();
    if (run && (!name || run.items.some((it) => it.exercise.toLowerCase().includes(name) || name.includes(it.exercise.toLowerCase())))) {
      const step = run.items[run.item]?.exercise ?? "this step";
      // A throw is the call's error result.
      throw new Error(
        `${run.name} is running (step ${run.item + 1}, ${step}, ${run.status}) and ${OWN_CLOCK}. Use routine instead: restart to start ${step} over from when they said they began, resume if it's paused, goTo for another step, adjustRoutineStep to change its time.`,
      );
    }
    // The classifier marked when they said they were starting: count from then (one clock).
    const mark = await startMarkOf(ctx, userId);
    const fromMark =
      mark &&
      (await ctx.runMutation(internal.training.timerFromMark, {
        markId: mark._id,
        label: i.exercise ?? "Rest",
        durationSec: i.perSide ? i.seconds * 2 : i.seconds,
        ...(i.perSide ? { perSideSec: i.seconds } : {}),
        ...(i.exercise ? { exercise: i.exercise } : {}),
        ...(i.continues && !i.perSide ? { continues: true } : {}),
      }));
    if (fromMark) return fromMark;
    return await ctx.runMutation(internal.training.toolStartTimer, {
      userId,
      label: i.exercise ?? "Rest",
      durationSec: i.perSide ? i.seconds * 2 : i.seconds,
      ...(i.perSide ? { perSideSec: i.seconds } : {}),
      ...(i.exercise ? { exercise: i.exercise } : {}),
      ...(i.continues && !i.perSide ? { continues: true } : {}),
    });
  },
});

function timerState(t: Doc<"timers">) {
  if (t.status === "running") return { label: t.label, status: "running", secondsLeft: secondsLeft(t), ...(t.perSideSec ? { perSideSec: t.perSideSec } : {}) };
  return { label: t.label, status: t.status === "done" ? "ended" : "stopped early", ...(t.outcome ? { logged: t.outcome } : {}) };
}

export const timerStatus = internalQuery({
  args: { timerId: v.string() },
  returns: v.any(),
  handler: async (ctx, { timerId }) => {
    const id = ctx.db.normalizeId("timers", timerId);
    const t = id && (await ctx.db.get(id));
    return t ? timerState(t) : { error: `No countdown ${timerId}.` };
  },
});

// ---------- stopwatches ----------

export const startStopwatch = internalMutation({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId, toolCallId }) => {
    const userId = await userOf(ctx, threadId);
    const mark = await startMarkOf(ctx, userId);
    const fromMark = mark && (await ctx.runMutation(internal.training.stopwatchFromMark, { markId: mark._id, exercise: input.exercise }));
    if (!fromMark) await ctx.runMutation(internal.training.toolStartActivity, { userId, exercise: input.exercise });
    const a = (await ctx.db.query("activities").withIndex("by_user_ended", (q) => q.eq("userId", userId).eq("endedAt", undefined)).order("desc").first())!;
    await ctx.db.patch(a._id, { handle: { threadId, toolCallId } });
    return started("stopwatchStatus", { stopwatchId: a._id });
  },
});

function stopwatchState(a: Doc<"activities">) {
  if (a.endedAt === undefined) return { exercise: a.exercise, status: "running", seconds: Math.round((Date.now() - a.startedAt) / 1000) };
  if (a.abandoned) return { exercise: a.exercise, status: "stopped by the app as a missed done; nothing logged" };
  return { exercise: a.exercise, status: "stopped", ...(a.outcome ? { logged: a.outcome } : {}) };
}

export const stopwatchStatus = internalQuery({
  args: { stopwatchId: v.string() },
  returns: v.any(),
  handler: async (ctx, { stopwatchId }) => {
    const id = ctx.db.normalizeId("activities", stopwatchId);
    const a = id && (await ctx.db.get(id));
    return a ? stopwatchState(a) : { error: `No stopwatch ${stopwatchId}.` };
  },
});

export async function stopwatchEnded(ctx: MutationCtx, activityId: Id<"activities">, logged: string | null) {
  const a = await ctx.db.get(activityId);
  if (!a?.handle) return;
  if (logged) await ctx.db.patch(activityId, { outcome: logged });
  await postHandleOutcome(ctx, {
    threadId: a.handle.threadId,
    toolCallId: a.handle.toolCallId,
    tool: "startStopwatch",
    status: "stopwatchStatus",
    handle: { stopwatchId: activityId },
    result: stopwatchState({ ...a, ...(logged ? { outcome: logged } : {}) }),
  });
}

// ---------- requests to the phone ----------

export const askPhone = internalMutation({
  args: { ...vCall, kind: v.union(v.literal("lookAtCamera"), v.literal("readHeartRate")) },
  returns: v.string(),
  handler: async (ctx, { input, threadId, toolCallId, kind }) => {
    const userId = await userOf(ctx, threadId);
    await ctx.runMutation(internal.device.request, { userId, threadId, toolCallId, kind, input });
    return started("phoneRequestStatus", { requestId: toolCallId });
  },
});

export function requestState(r: Doc<"deviceRequests">) {
  return { status: r.status, ...(r.answer ? { answer: r.answer } : {}) };
}

export const phoneRequestStatus = internalQuery({
  args: { requestId: v.string() },
  returns: v.any(),
  handler: async (ctx, { requestId }) => {
    const r = await ctx.db.query("deviceRequests").withIndex("by_toolCall", (q) => q.eq("toolCallId", requestId)).first();
    return r ? requestState(r) : { error: `No request ${requestId}.` };
  },
});

// ---------- sayIf ----------

type Case = { tool: string; when: string; value?: number; say: string };

export const sayIf = internalMutation({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId, toolCallId }) => {
    await ctx.db.insert("sayIfs", { threadId, toolCallId, cases: (input.cases ?? []) as Case[], at: Date.now(), done: false });
    // Calls before this one in the same answer already ran and saved their outcomes.
    await checkSayIfs(ctx, threadId);
    return started("sayIfStatus", { sayIfId: toolCallId });
  },
});

export const sayIfStatus = internalQuery({
  args: { sayIfId: v.string() },
  returns: v.any(),
  handler: async (ctx, { sayIfId }) => {
    const s = await ctx.db.query("sayIfs").withIndex("by_toolCall", (q) => q.eq("toolCallId", sayIfId)).first();
    if (!s) return { error: `No sayIf ${sayIfId}.` };
    return s.done ? (s.said ? { said: s.said } : { said: null, note: "No case matched; your own words stood." }) : { status: "waiting for results" };
  },
});

const matches = (k: Case, o: Doc<"callOutcomes">) =>
  k.when === "failed" ? !!o.failed : k.when === "ok" ? !o.failed : k.when === "best" ? !!o.best : k.when === "above" ? o.bpm !== undefined && o.bpm > (k.value ?? 0) : k.when === "below" ? o.bpm !== undefined && o.bpm < (k.value ?? 0) : false;

/**
 * Settles every open sayIf on the thread whose calls all have outcomes: the first case that
 * matches is said aloud by the app (appLines.ts, postAppLine), and the sayIf's handle gets
 * which case it was. The calls it checks are the ones made in the same answer, which ran in the
 * same transaction and so share its `at`. A request to the phone settles later, and saves its
 * outcome with its own call's `at` (device.ts).
 */
export async function checkSayIfs(ctx: MutationCtx, threadId: string) {
  for (const s of await ctx.db.query("sayIfs").withIndex("by_thread_done", (q) => q.eq("threadId", threadId).eq("done", false)).take(10)) {
    const outcomes = await ctx.db.query("callOutcomes").withIndex("by_thread_at", (q) => q.eq("threadId", threadId).eq("at", s.at)).take(20);
    const tools = new Set(s.cases.map((k) => k.tool));
    if (![...tools].every((t) => outcomes.some((o) => o.tool === t))) continue;
    const hit = s.cases.find((k) => outcomes.some((o) => o.tool === k.tool && matches(k, o)));
    await ctx.db.patch(s._id, { done: true, ...(hit ? { said: hit.say } : {}) });
    if (hit) await postAppLine(ctx, await userOf(ctx, threadId), { text: hit.say });
    await postHandleOutcome(ctx, {
      threadId,
      toolCallId: s.toolCallId,
      tool: "sayIf",
      status: "sayIfStatus",
      handle: { sayIfId: s.toolCallId },
      result: hit ? { said: hit.say } : { said: null, note: "No case matched; your own words stood." },
    });
  }
}

/** A phone request's outcome, for sayIf's above/below cases. */
export async function phoneOutcome(ctx: MutationCtx, r: Doc<"deviceRequests">) {
  if (!r.threadId) return;
  const bpm = /(\d+(?:\.\d+)?)\s*bpm/i.exec(r.answer ?? "");
  await ctx.db.insert("callOutcomes", { threadId: r.threadId, toolCallId: r.toolCallId, tool: r.kind, at: r.at, ...(bpm ? { bpm: Number(bpm[1]) } : { failed: true }) });
  await checkSayIfs(ctx, r.threadId);
}

