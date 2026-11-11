// Every countdown is a durable workflow (@convex-dev/workflow).
//
// Starting a timer plans its events (the "Ten seconds" cue, five to one, the end, and a coach
// follow-up) as `timerEvents` rows, then starts a workflow that runs each one as a step
// scheduled for its exact moment (`runAt`). The phone watches the rows: it shows what's
// scheduled, plays each cue when the workflow fires it, and speaks the follow-up.
//
// Interruptible: stopping a timer cancels its workflow and marks what's left canceled. Adding
// time cancels it and plans a new one. A deploy or crash mid-countdown just resumes.

import { cancel, cleanup, vWorkflowId, WorkflowManager } from "@convex-dev/workflow";
import { vResultValidator } from "@convex-dev/workpool";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { generateText, wrapLanguageModel } from "ai";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { speakText } from "./coach";
import { currentState } from "./coachPrompt";
import { readRequest, recordTrace } from "./xray";
import { isBudgetLimit, metered } from "./budget";
import { requireUserId } from "./users";
import { WORKPOOL } from "./turns";

const timerWorkflow = new WorkflowManager(components.workflow, { workpoolOptions: WORKPOOL });

const START_LEAD_MS = 400;
// How long before the end the follow-up line is written and recorded (a model call plus speech
// takes 3 to 6 seconds).
const PREPARE_AHEAD_MS = 15_000;

const isRest = (t: Doc<"timers">) => !t.exercise && /rest/i.test(t.label);

const timerEventsOf = (ctx: QueryCtx, timerId: Id<"timers">) =>
  ctx.db
    .query("timerEvents")
    .withIndex("by_timer", (q) => q.eq("timerId", timerId))
    .collect();

/** Plan a running timer's remaining events and start the workflow that fires them. */
export async function startTimerFlow(ctx: MutationCtx, timerId: Id<"timers">, opts: { isNew: boolean } = { isNew: true }) {
  const t = await ctx.db.get(timerId);
  if (!t || t.status !== "running") return;
  const now = Date.now();
  const plan: Array<{ kind: "start" | "cue" | "end" | "followUp"; text: string; at: number }> = [];
  if (opts.isNew) await planStartTone(ctx, timerId, undefined, t.startedAt);
  if (t.perSideSec) plan.push({ kind: "cue", text: "Switch sides.", at: t.startedAt + t.perSideSec * 1000 });
  if (t.durationSec >= 15) plan.push({ kind: "cue", text: "Ten seconds.", at: t.endsAt - 10_000 });
  for (const [n, word] of [[5, "Five."], [4, "Four."], [3, "Three."], [2, "Two."], [1, "One."]] as const) {
    plan.push({ kind: "cue", text: word, at: t.endsAt - n * 1000 });
  }
  plan.push({ kind: "end", text: isRest(t) ? "Rest's over. Let's go." : "Time!", at: t.endsAt });
  // A routine's step needs no follow-up: the run announces what's next.
  if (!t.runId) {
    // Right after "Time!" (a clip under a second). The line is prepared ahead, so it can be.
    plan.push({ kind: "followUp", text: "Coach follow-up", at: t.endsAt + 1000 });
    await ctx.scheduler.runAt(Math.max(now, t.endsAt - PREPARE_AHEAD_MS), internal.timerFlow.prepareFollowUp, { timerId, endsAt: t.endsAt });
  }
  for (const e of plan) {
    if (e.kind === "cue" && e.at < now + 200) continue; // already past
    await ctx.db.insert("timerEvents", { userId: t.userId, timerId, ...e, status: "scheduled" });
  }
  const workflowId = await timerWorkflow.start(
    ctx,
    internal.timerFlow.run,
    { timerId },
    { startAsync: true, onComplete: internal.timerFlow.finished, context: { timerId } },
  );
  await ctx.db.patch(timerId, { workflowId });
}

/**
 * The start tone, planned slightly ahead so every device hears of it in time to play it at the
 * same moment. A scheduled function marks it fired (it belongs to no workflow: a start mark
 * plays it before anyone knows how long the timer is).
 */
export async function planStartTone(ctx: MutationCtx, timerId: Id<"timers">, then?: string, startsAt?: number) {
  const t = await ctx.db.get(timerId);
  if (!t) return;
  const at = Math.max(Date.now() + START_LEAD_MS, startsAt ?? 0);
  const eventId = await ctx.db.insert("timerEvents", { userId: t.userId, timerId, kind: "start", text: "Start tone", at, status: "scheduled" });
  await ctx.scheduler.runAt(at, internal.timerFlow.fire, { eventId });
  if (then) {
    // Spoken once the tone (two 150ms beeps) is over.
    const sayAt = at + TONE_MS;
    const sayId = await ctx.db.insert("timerEvents", { userId: t.userId, timerId, kind: "cue", text: then, at: sayAt, status: "scheduled" });
    await ctx.scheduler.runAt(sayAt, internal.timerFlow.fire, { eventId: sayId });
  }
}
const TONE_MS = 380;

/** Stop a timer's workflow; whatever it hadn't done yet is marked canceled. */
export async function stopTimerFlow(ctx: MutationCtx, t: Doc<"timers">) {
  if (t.workflowId) {
    try {
      await cancel(ctx, components.workflow, t.workflowId as any);
    } catch {
      // Already finished.
    }
  }
  for (const e of await timerEventsOf(ctx, t._id)) {
    if (e.status === "scheduled") await ctx.db.patch(e._id, { status: "canceled" });
  }
}

export const planned = internalQuery({
  args: { timerId: v.id("timers") },
  returns: v.array(v.object({ id: v.id("timerEvents"), kind: v.string(), text: v.string(), at: v.number() })),
  handler: async (ctx, { timerId }) =>
    (await timerEventsOf(ctx, timerId))
      .filter((e) => e.status === "scheduled" && e.kind !== "start")
      .sort((a, b) => a.at - b.at)
      .map((e) => ({ id: e._id, kind: e.kind, text: e.text, at: e.at })),
});

export const run = timerWorkflow
  .define({ args: { timerId: v.id("timers") }, returns: v.null() })
  .handler(async (step, { timerId }): Promise<null> => {
    const events = await step.runQuery(internal.timerFlow.planned, { timerId }, { inline: true, name: "plan" });
    for (const e of events) {
      if (e.kind === "followUp") {
        await step.runAction(internal.timerFlow.followUp, { eventId: e.id }, { runAt: e.at, name: "coach follow-up", retry: true });
      } else {
        await step.runMutation(internal.timerFlow.fire, { eventId: e.id }, { runAt: Math.max(e.at, 0), name: e.text });
      }
    }
    return null;
  });

/** One cue (or the end) at its moment. The end marks the timer done and logs the set. */
export const fire = internalMutation({
  args: { eventId: v.id("timerEvents") },
  returns: v.null(),
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    if (!e || e.status !== "scheduled") return null;
    let detail: string | null = null;
    if (e.kind === "end") detail = await ctx.runMutation(internal.training.finishTimer, { timerId: e.timerId });
    await ctx.db.patch(eventId, { status: "fired", firedAt: Date.now(), ...(detail ? { detail } : {}) });
    if (e.kind === "end") await playPrepared(ctx, e.timerId);
    return null;
  },
});

export const followUpContext = internalQuery({
  args: { eventId: v.id("timerEvents") },
  returns: v.union(
    v.null(),
    v.object({ userId: v.id("users"), timerId: v.id("timers"), label: v.string(), exercise: v.union(v.string(), v.null()), logged: v.union(v.string(), v.null()) }),
  ),
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    if (!e || e.status !== "scheduled") return null;
    const t = await ctx.db.get(e.timerId);
    if (!t) return null;
    const end = (await timerEventsOf(ctx, e.timerId)).find((x) => x.kind === "end");
    return { userId: t.userId, timerId: t._id, label: t.label, exercise: t.exercise ?? null, logged: end?.detail ?? null };
  },
});

/** The follow-up line: one short sentence from the model, then its speech. */
async function composeFollowUp(
  ctx: ActionCtx,
  f: { userId: Id<"users">; label: string; exercise: string | null; logged: string | null; durationSec: number },
  ahead: boolean,
) {
  const c = await ctx.runQuery(internal.training.coachContext, { userId: f.userId });
  const logged = f.logged ?? (f.exercise ? `${f.exercise} ${f.durationSec}s` : null);
  const what = ahead
    ? `The user's ${f.label} countdown is about to end.${logged ? ` When it does, it logs ${logged}.` : ""} Write what you'll say the moment it ends (the state below is from just before).`
    : `The user's ${f.label} countdown just ended.${logged ? ` It logged ${logged}.` : ""}`;
  const followUpModel = process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5";
  const t0 = Date.now();
  let result;
  try {
    result = await generateText({
      model: wrapLanguageModel({
        model: convexGateway.messages(followUpModel),
        middleware: metered(ctx, { userId: f.userId, model: followUpModel, action: "timer follow-up" }),
      }),
      providerOptions: { anthropic: { effort: "low" } },
      include: { requestBody: true },
      instructions:
        "You are Coach, a voice exercise coach. Say ONE short spoken sentence, no symbols or digits. After a hold: brief credit with the time, then offer rest or the next thing. After rest: name the next set to do.\n\nCurrent state:\n" +
        currentState(c),
      prompt: what,
    });
  } catch (e) {
    // Over the user's AI budget: the countdown already said "Time!", so skip the extra line.
    if (isBudgetLimit(e)) return null;
    throw e;
  }
  const modelMs = Date.now() - t0;
  const text = result.text.trim() || "Nice work.";
  const t1 = Date.now();
  const audioUrl = await speakText(ctx, text, c.voiceId, f.userId);
  return { text, audioUrl, modelMs, ttsMs: Date.now() - t1, voiceId: c.voiceId, model: followUpModel, result };
}

export const timerInfo = internalQuery({
  args: { timerId: v.id("timers") },
  handler: async (ctx, { timerId }) => await ctx.db.get(timerId),
});

/** Before the end: write and record the follow-up, so it can play the moment the timer ends. */
export const prepareFollowUp = internalAction({
  args: { timerId: v.id("timers"), endsAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { timerId, endsAt }): Promise<null> => {
    const t = await ctx.runQuery(internal.timerFlow.timerInfo, { timerId });
    if (!t || t.status !== "running" || t.endsAt !== endsAt) return null;
    const at = Date.now();
    const line = await composeFollowUp(
      ctx,
      { userId: t.userId, label: t.label, exercise: t.exercise ?? null, logged: null, durationSec: t.durationSec },
      true,
    );
    if (!line) return null;
    await ctx.runMutation(internal.timerFlow.savePrepared, {
      timerId,
      prepared: { text: line.text, ...(line.audioUrl ? { audioUrl: line.audioUrl } : {}), at, endsAt },
    });
    return null;
  },
});

export const savePrepared = internalMutation({
  args: { timerId: v.id("timers"), prepared: v.object({ text: v.string(), audioUrl: v.optional(v.string()), at: v.number(), endsAt: v.number() }) },
  returns: v.null(),
  handler: async (ctx, { timerId, prepared }) => {
    const t = await ctx.db.get(timerId);
    if (t && t.endsAt === prepared.endsAt) await ctx.db.patch(timerId, { prepared });
    return null;
  },
});

/**
 * At the end: if the follow-up was prepared and still fits, post it now (the apps say it right
 * after "Time!") and mark the follow-up step done, so it doesn't write another.
 */
async function playPrepared(ctx: MutationCtx, timerId: Id<"timers">) {
  const t = await ctx.db.get(timerId);
  const p = t?.prepared;
  if (!t || !p || p.endsAt !== t.endsAt) return;
  const said = await ctx.db
    .query("messages")
    .withIndex("by_user_at", (q) => q.eq("userId", t.userId).gt("at", p.at))
    .filter((q) => q.eq(q.field("role"), "user"))
    .first();
  if (said) return;
  const follow = (await timerEventsOf(ctx, timerId)).find((x) => x.kind === "followUp" && x.status === "scheduled");
  if (!follow) return;
  const messageId = await ctx.db.insert("messages", { userId: t.userId, role: "coach", text: p.text, ...(p.audioUrl ? { audioUrl: p.audioUrl } : {}), at: Date.now() });
  await ctx.db.patch(follow._id, { status: "fired", firedAt: Date.now(), detail: p.text });
  await recordTrace(ctx, {
    userId: t.userId,
    key: messageId,
    kind: "note",
    label: `Timer workflow: ${t.label} ended; prepared line played`,
    detail: { how: "Written and recorded 15 seconds before the end. Nothing changed since (same end time, nothing said), so it was posted in the same step that ended the timer, with no model wait." },
  });
}

/** The prepared line, if it still fits: the timer ended when planned and nobody spoke since. */
export const usablePrepared = internalQuery({
  args: { eventId: v.id("timerEvents") },
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    const t = e && (await ctx.db.get(e.timerId));
    const p = t?.prepared;
    if (!t || !p || t.status !== "done" || p.endsAt !== t.endsAt) return null;
    const said = await ctx.db
      .query("messages")
      .withIndex("by_user_at", (q) => q.eq("userId", t.userId).gt("at", p.at))
      .filter((q) => q.eq(q.field("role"), "user"))
      .first();
    return said ? null : p;
  },
});

/** After the timer: one short spoken line from the coach, prepared ahead when it still fits. */
export const followUp = internalAction({
  args: { eventId: v.id("timerEvents") },
  returns: v.null(),
  handler: async (ctx, { eventId }): Promise<null> => {
    const f = await ctx.runQuery(internal.timerFlow.followUpContext, { eventId });
    if (!f) return null;
    const ready = await ctx.runQuery(internal.timerFlow.usablePrepared, { eventId });
    if (ready) {
      const messageId = await ctx.runMutation(internal.timerFlow.postFollowUp, {
        eventId,
        userId: f.userId,
        text: ready.text,
        ...(ready.audioUrl ? { audioUrl: ready.audioUrl } : {}),
      });
      if (messageId) {
        await ctx.runMutation(internal.xray.record, {
          userId: f.userId,
          key: messageId,
          kind: "note",
          label: `Timer workflow: ${f.label} ended; prepared line played`,
          detail: JSON.stringify({
            how: "Written and recorded 15 seconds before the end. Nothing changed since (same end time, nothing said), so it played with no model wait.",
            preparedAt: ready.at,
          }),
        });
      }
      return null;
    }
    const t = await ctx.runQuery(internal.timerFlow.timerInfo, { timerId: f.timerId });
    const line = await composeFollowUp(ctx, { ...f, durationSec: t?.durationSec ?? 0 }, false);
    if (!line) return null;
    const messageId = await ctx.runMutation(internal.timerFlow.postFollowUp, {
      eventId,
      userId: f.userId,
      text: line.text,
      ...(line.audioUrl ? { audioUrl: line.audioUrl } : {}),
    });
    if (messageId) {
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "note",
        label: `Timer workflow: ${f.label} ended`,
        detail: JSON.stringify({ timer: f.label, exercise: f.exercise, logged: f.logged, event: "followUp step; the prepared line didn't fit (something changed), so it was written now" }),
      });
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "model",
        label: "Model → follow-up line",
        ms: line.modelMs,
        detail: JSON.stringify({
          model: line.model,
          request: readRequest(line.result.request.body),
          response: { text: line.result.text, reasoning: line.result.reasoningText ?? null, toolCalls: [], finishReason: line.result.finishReason },
          usage: line.result.usage,
        }),
      });
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "speech",
        label: line.audioUrl ? "Speech (ElevenLabs via AI Gateway)" : "Speech failed, phone voice",
        ms: line.ttsMs,
        detail: JSON.stringify({ text: line.text, voiceId: line.voiceId, audioUrl: line.audioUrl }),
      });
    }
    return null;
  },
});

export const postFollowUp = internalMutation({
  args: { eventId: v.id("timerEvents"), userId: v.id("users"), text: v.string(), audioUrl: v.optional(v.string()) },
  returns: v.union(v.id("messages"), v.null()),
  handler: async (ctx, { eventId, userId, text, audioUrl }) => {
    const e = await ctx.db.get(eventId);
    if (!e || e.status !== "scheduled") return null; // canceled meanwhile, or already posted
    const id = await ctx.db.insert("messages", { userId, role: "coach", text, ...(audioUrl ? { audioUrl } : {}), at: Date.now() });
    await ctx.db.patch(eventId, { status: "fired", firedAt: Date.now(), detail: text });
    return id;
  },
});

export const finished = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ timerId: v.id("timers") }) },
  returns: v.null(),
  handler: async (ctx, { workflowId, result }) => {
    if (result.kind === "failed") console.error(JSON.stringify({ event: "timerFlow.failed", workflowId, error: result.error }));
    await cleanup(ctx, components.workflow, workflowId);
    return null;
  },
});

/** The phone's view: events of the last few minutes and everything still scheduled. */
export const events = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("timerEvents")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .take(40);
    const cutoff = Date.now() - 3 * 60_000;
    return rows
      .filter((e) => e.status === "scheduled" || e.at > cutoff)
      .reverse()
      .map(({ _id, timerId, kind, text, at, status, firedAt, detail }) => ({ _id, timerId, kind, text, at, status, firedAt, detail }));
  },
});
