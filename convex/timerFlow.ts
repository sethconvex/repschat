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
import { internalAction, internalMutation, internalQuery, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { speakText } from "./coach";
import { currentState } from "./coachPrompt";
import { readRequest } from "./xray";
import { isBudgetLimit, metered } from "./budget";
import { requireUserId } from "./users";

const timerWorkflow = new WorkflowManager(components.workflow);

const START_LEAD_MS = 400;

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
  if (opts.isNew) await planStartTone(ctx, timerId);
  if (t.durationSec >= 15) plan.push({ kind: "cue", text: "Ten seconds.", at: t.endsAt - 10_000 });
  for (const [n, word] of [[5, "Five."], [4, "Four."], [3, "Three."], [2, "Two."], [1, "One."]] as const) {
    plan.push({ kind: "cue", text: word, at: t.endsAt - n * 1000 });
  }
  plan.push({ kind: "end", text: isRest(t) ? "Rest's over. Let's go." : "Time!", at: t.endsAt });
  plan.push({ kind: "followUp", text: "Coach follow-up", at: t.endsAt + 1500 });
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
export async function planStartTone(ctx: MutationCtx, timerId: Id<"timers">) {
  const t = await ctx.db.get(timerId);
  if (!t) return;
  const at = Date.now() + START_LEAD_MS;
  const eventId = await ctx.db.insert("timerEvents", { userId: t.userId, timerId, kind: "start", text: "Start tone", at, status: "scheduled" });
  await ctx.scheduler.runAt(at, internal.timerFlow.fire, { eventId });
}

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
    return null;
  },
});

export const followUpContext = internalQuery({
  args: { eventId: v.id("timerEvents") },
  returns: v.union(
    v.null(),
    v.object({ userId: v.id("users"), label: v.string(), exercise: v.union(v.string(), v.null()), logged: v.union(v.string(), v.null()) }),
  ),
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    if (!e || e.status !== "scheduled") return null;
    const t = await ctx.db.get(e.timerId);
    if (!t) return null;
    const end = (await timerEventsOf(ctx, e.timerId)).find((x) => x.kind === "end");
    return { userId: t.userId, label: t.label, exercise: t.exercise ?? null, logged: end?.detail ?? null };
  },
});

/** After the timer: one short spoken line from the coach (an AI step), posted to the transcript. */
export const followUp = internalAction({
  args: { eventId: v.id("timerEvents") },
  returns: v.null(),
  handler: async (ctx, { eventId }): Promise<null> => {
    const f = await ctx.runQuery(internal.timerFlow.followUpContext, { eventId });
    if (!f) return null;
    const c = await ctx.runQuery(internal.training.coachContext, { userId: f.userId });
    const what = f.exercise
      ? `The user's ${f.label} countdown just ended.${f.logged ? ` It logged ${f.logged}.` : ""}`
      : `The user's ${f.label} countdown just ended.`;
    const t0 = Date.now();
    const followUpModel = process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5";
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
    const spoken = result.text.trim() || "Nice work.";
    const t1 = Date.now();
    const audioUrl = await speakText(ctx, spoken, c.voiceId);
    const ttsMs = Date.now() - t1;
    const messageId = await ctx.runMutation(internal.timerFlow.postFollowUp, {
      eventId,
      userId: f.userId,
      text: spoken,
      ...(audioUrl ? { audioUrl } : {}),
    });
    if (messageId) {
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "note",
        label: `Timer workflow: ${f.label} ended`,
        detail: JSON.stringify({ timer: f.label, exercise: f.exercise, logged: f.logged, event: "followUp step, scheduled for 1.5s after the end" }),
      });
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "model",
        label: "Model → follow-up line",
        ms: modelMs,
        detail: JSON.stringify({
          model: process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5",
          request: readRequest(result.request.body),
          response: { text: result.text, reasoning: result.reasoningText ?? null, toolCalls: [], finishReason: result.finishReason },
          usage: result.usage,
        }),
      });
      await ctx.runMutation(internal.xray.record, {
        userId: f.userId,
        key: messageId,
        kind: "speech",
        label: audioUrl ? "Speech (ElevenLabs via AI Gateway)" : "Speech failed, phone voice",
        ms: ttsMs,
        detail: JSON.stringify({ text: spoken, voiceId: c.voiceId, audioUrl }),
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
