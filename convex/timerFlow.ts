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
import { cueClip, speakText } from "./coach";
import { allExercises, matchExercise } from "./library";
import { activeRun } from "./routineRun";
import { currentState } from "./coachPrompt";
import { isBudgetLimit, metered } from "./budget";
import { requireUserId } from "./users";
import { recordSpoken } from "./appLines";
import { coach } from "./inbox/coach";
import { DRAFT_AHEAD_MS } from "./inbox/handlers";
import { recentPose } from "./pose";

// The same queue setting the old turn loop used, since both shared this workflow component.
const timerWorkflow = new WorkflowManager(components.workflow, { workpoolOptions: { maxParallelism: 100 } });

const START_LEAD_MS = 400;

const isRest = (t: Doc<"timers">) => !t.exercise && /rest/i.test(t.label);

const timerEventsOf = (ctx: QueryCtx, timerId: Id<"timers">) =>
  ctx.db
    .query("timerEvents")
    .withIndex("by_timer", (q) => q.eq("timerId", timerId))
    .collect();

/**
 * Two lines planned within a second or so of each other talk over each other. Keep the one that
 * matters more (the end, then "Switch sides.", then the rest) and drop the other.
 */
function dropOverlaps(plan: Array<{ kind: string; text: string; at: number }>) {
  const rank = (e: { kind: string; text: string }) => (e.kind === "end" ? 0 : e.text === "Switch sides." ? 1 : e.kind === "cue" ? 2 : 3);
  const spoken = plan.filter((e) => e.kind === "cue" || e.kind === "end").sort((a, b) => rank(a) - rank(b));
  const kept: typeof plan = [];
  for (const e of spoken) {
    // The earlier of the two has to finish first: about a third of a second a word.
    const clash = kept.some((k) => {
      const first = k.at <= e.at ? k : e;
      return Math.abs(k.at - e.at) < 300 + 350 * first.text.split(" ").length;
    });
    if (clash) plan.splice(plan.indexOf(e), 1);
    else kept.push(e);
  }
}

/** Plan a running timer's remaining events and start the workflow that fires them. */
export async function startTimerFlow(ctx: MutationCtx, timerId: Id<"timers">, opts: { isNew: boolean } = { isNew: true }) {
  const t = await ctx.db.get(timerId);
  if (!t || t.status !== "running") return;
  const now = Date.now();
  const plan: Array<{ kind: "start" | "cue" | "end" | "followUp"; text: string; at: number }> = [];
  if (opts.isNew) await planStartTone(ctx, timerId, undefined, t.startedAt);
  // Each side of a per-side hold counts down to its own end: to "Switch sides.", then to "Time!".
  const switchAt = t.perSideSec ? t.startedAt + t.perSideSec * 1000 : null;
  const parts = switchAt ? [{ from: t.startedAt, to: switchAt }, { from: switchAt, to: t.endsAt }] : [{ from: t.startedAt, to: t.endsAt }];
  for (const part of parts) {
    const length = (part.to - part.from) / 1000;
    if (length >= 15) plan.push({ kind: "cue", text: "Ten seconds.", at: part.to - 10_000 });
    for (const [n, word] of [[5, "Five."], [4, "Four."], [3, "Three."], [2, "Two."], [1, "One."]] as const) {
      if (length >= n + 3) plan.push({ kind: "cue", text: word, at: part.to - n * 1000 });
    }
  }
  if (switchAt) plan.push({ kind: "cue", text: "Switch sides.", at: switchAt });
  plan.push({ kind: "end", text: isRest(t) ? "Rest's over. Let's go." : "Time!", at: t.endsAt });
  dropOverlaps(plan);
  // The follow-up is drafted DRAFT_AHEAD_MS before the end and committed at the end, so the coach
  // answers right after "Time!" (convex/inbox/handlers.ts, endingSoon and timeUp). A routine's step needs
  // none: the run announces what's next. This runs again whenever the end moves (extended,
  // paused and resumed); stopTimerFlow tells the thread the old end is gone.
  if (!t.runId) await ctx.scheduler.runAt(Math.max(now, t.endsAt - DRAFT_AHEAD_MS), internal.timerFlow.endingSoon, { timerId, endsAt: t.endsAt });
  for (const e of plan) {
    if (e.kind === "cue" && e.at < now + 200) continue; // already past
    await ctx.db.insert("timerEvents", { userId: t.userId, timerId, ...e, status: "scheduled" });
  }
  if (formMoments(t, now).length) await ctx.scheduler.runAfter(0, internal.timerFlow.planFormCues, { timerId, endsAt: t.endsAt });
  const workflowId = await timerWorkflow.start(
    ctx,
    internal.timerFlow.run,
    { timerId },
    { startAsync: true, onComplete: internal.timerFlow.finished, context: { timerId } },
  );
  await ctx.db.patch(timerId, { workflowId });
}

// ---------- form reminders ----------
// A hold of half a minute or more gets an occasional reminder of how to do it well, in the
// coach's voice: every 20 seconds or so, clear of the start, the side switch and the countdown.

const FORM_EVERY_MS = 20_000;

/** Roughly when reminders go: every 20 seconds after the start. addFormCues fits each one
 * between the timer's other sounds, or leaves it out. */
function formMoments(t: Doc<"timers">, now: number): number[] {
  if (!t.exercise || isRest(t) || t.durationSec < 30) return [];
  const out: number[] = [];
  for (let at = t.startedAt + 8_000; at < t.endsAt; at += FORM_EVERY_MS) if (at > now + 3_000) out.push(at);
  return out;
}

const keyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

export const formInfo = internalQuery({
  args: { timerId: v.id("timers") },
  handler: async (ctx, { timerId }) => {
    const t = await ctx.db.get(timerId);
    if (!t || t.status !== "running" || !t.exercise) return null;
    const ex = matchExercise(await allExercises(ctx, t.userId), t.exercise);
    const saved = await ctx.db
      .query("formCues")
      .withIndex("by_key", (q) => q.eq("key", keyOf(ex?.name ?? t.exercise!)))
      .unique();
    const user = await ctx.db.get(t.userId);
    // A routine step's own cues (from their trainer) come first.
    const run = t.runId ? await ctx.db.get(t.runId) : null;
    const stepCues = run?.items[run.item]?.cues;
    return {
      timer: t,
      name: ex?.name ?? t.exercise,
      howTo: ex?.howTo ?? null,
      cues: stepCues?.length ? stepCues : ex?.cues.length ? ex.cues : (saved?.cues ?? null),
      voiceId: user?.voiceId ?? null,
    };
  },
});

export const saveFormCues = internalMutation({
  args: { key: v.string(), cues: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.query("formCues").withIndex("by_key", (q) => q.eq("key", args.key)).unique();
    if (!row) await ctx.db.insert("formCues", args);
    return null;
  },
});

/** Pick the reminders, record them in the coach's voice, and schedule each for its moment. */
export const planFormCues = internalAction({
  args: { timerId: v.id("timers"), endsAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { timerId, endsAt }) => {
    const info = await ctx.runQuery(internal.timerFlow.formInfo, { timerId });
    if (!info || info.timer.endsAt !== endsAt) return null;
    const moments = formMoments(info.timer, Date.now());
    if (!moments.length) return null;
    let cues = info.cues;
    if (!cues?.length) {
      const model = process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5";
      const { text } = await generateText({
        model: wrapLanguageModel({ model: convexGateway(model), middleware: metered(ctx, { userId: info.timer.userId, model, action: "form cues" }) }),
        prompt:
          `Exercise: "${info.name}".${info.howTo ? ` How it's done: ${info.howTo}` : ""}\n` +
          "Write four short form reminders a coach would say to someone in the middle of this exercise, each a few plain words " +
          "ending in a period (like \"Keep your hips level.\"), different from each other, no numbers. One per line, nothing else.",
      });
      cues = text.split("\n").map((l) => l.replace(/^[\s\-*\d.)]+/, "").trim()).filter((l) => l && l.length < 60).slice(0, 4);
      if (!cues.length) return null;
      await ctx.runMutation(internal.timerFlow.saveFormCues, { key: keyOf(info.name), cues });
    }
    // Start where the last hold of this exercise left off, so the same line doesn't open every set.
    const offset = Math.floor(info.timer.startedAt / 1000) % cues.length;
    const planned = await Promise.all(
      moments.map(async (at, i) => {
        const text = cues![(offset + i) % cues!.length]!;
        const audioUrl = await cueClip(ctx, info.voiceId, text);
        return { at, text, audioUrl, ms: audioUrl ? await clipMs(audioUrl, text) : 0 };
      }),
    );
    await ctx.runMutation(internal.timerFlow.addFormCues, {
      timerId,
      endsAt,
      cues: planned.flatMap((c) => (c.audioUrl ? [{ at: c.at, text: c.text, audioUrl: c.audioUrl, ms: c.ms }] : [])),
    });
    return null;
  },
});

/** How long a recorded line plays: from its size (the clips are 128 kbps MP3), else its words. */
async function clipMs(url: string, text: string) {
  try {
    const n = Number((await fetch(url, { method: "HEAD" })).headers.get("content-length"));
    if (n > 0) return Math.round((n * 8) / 128);
  } catch {}
  return 700 + text.split(/\s+/).length * 330;
}

/** Silence kept on both sides of a reminder, so it never runs into another sound. */
const FORM_GAP_MS = 1_200;

/**
 * The timer's quiet stretches. `fit` gives the first moment from `from` to `latest` when a line
 * of `ms` fits without running into another sound (and takes it), or null.
 */
async function quietSlots(ctx: QueryCtx, t: Doc<"timers">) {
  // Every other sound this timer will make, as [from, to].
  const busy: Array<[number, number]> = (await timerEventsOf(ctx, t._id))
    .filter((e) => e.status === "scheduled" && e.kind !== "followUp")
    .map((e) => [e.at, e.at + (e.kind === "start" ? TONE_MS : 700 + e.text.split(/\s+/).length * 330)]);
  busy.push([t.endsAt, Infinity]);
  const clashes = (from: number, to: number) => busy.some(([a, b]) => from < b + FORM_GAP_MS && to + FORM_GAP_MS > a);
  return {
    fit(from: number, latest: number, ms: number): number | null {
      let at = from;
      while (at <= latest && clashes(at, at + ms)) at += 250;
      if (at > latest) return null;
      busy.push([at, at + ms]);
      return at;
    },
  };
}

export const addFormCues = internalMutation({
  args: {
    timerId: v.id("timers"),
    endsAt: v.number(),
    cues: v.array(v.object({ at: v.number(), text: v.string(), audioUrl: v.string(), ms: v.number() })),
  },
  returns: v.null(),
  handler: async (ctx, { timerId, endsAt, cues }) => {
    const t = await ctx.db.get(timerId);
    // Stopped or changed while the clips were made: its new plan makes its own.
    if (!t || t.status !== "running" || t.endsAt !== endsAt) return null;
    const quiet = await quietSlots(ctx, t);
    for (const c of cues) {
      const at = quiet.fit(Math.max(c.at, Date.now() + 1_000), c.at + FORM_EVERY_MS / 2, c.ms);
      if (at === null) continue;
      const eventId = await ctx.db.insert("timerEvents", { userId: t.userId, timerId, kind: "cue", status: "scheduled", at, text: c.text, audioUrl: c.audioUrl });
      await ctx.scheduler.runAt(at, internal.timerFlow.fire, { eventId });
      // With the camera on, this reminder may become a correction of what it sees (cameraCue).
      await ctx.scheduler.runAt(Math.max(Date.now(), at - CAMERA_LOOK_AHEAD_MS), internal.timerFlow.cameraCue, { eventId });
    }
    return null;
  },
});

// ---------- form from the camera ----------
// Just before each reminder, if the camera is watching, a fast model reads the last few seconds
// of their joints. If it shows something to fix, the reminder becomes that correction; if not,
// or the camera can't see them, the planned reminder plays as it is.

/** How early the look happens: the model, the recording, and the phone loading the clip (it
 * schedules a sound 2.5 seconds ahead) all have to fit before the moment. */
const CAMERA_LOOK_AHEAD_MS = 7_000;
const CAMERA_WINDOW_MS = 10_000;
const CAMERA_MODEL = process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-5.5";

/** The reminder's timer and what the camera saw lately, or null when it isn't watching. */
export const cameraLook = internalQuery({
  args: { eventId: v.id("timerEvents") },
  returns: v.union(v.null(), v.object({ timerId: v.id("timers"), pose: v.string() })),
  handler: async (ctx, { eventId }) => {
    const e = await ctx.db.get(eventId);
    if (!e || e.status !== "scheduled") return null;
    const pose = await recentPose(ctx, e.userId, CAMERA_WINDOW_MS);
    return pose ? { timerId: e.timerId, pose } : null;
  },
});

export const cameraCue = internalAction({
  args: { eventId: v.id("timerEvents") },
  returns: v.null(),
  handler: async (ctx, { eventId }) => {
    const look = await ctx.runQuery(internal.timerFlow.cameraLook, { eventId });
    if (!look) return null;
    const ex = await ctx.runQuery(internal.timerFlow.formInfo, { timerId: look.timerId });
    if (!ex) return null;
    const info = { ...look, name: ex.name as string, howTo: ex.howTo as string | null, voiceId: ex.voiceId as string | null, userId: ex.timer.userId as Id<"users"> };
    const { text } = await generateText({
      model: wrapLanguageModel({
        model: convexGateway(CAMERA_MODEL),
        middleware: metered(ctx, { userId: info.userId, model: CAMERA_MODEL, action: "camera form cue" }),
      }),
      prompt:
        `Someone is in the middle of "${info.name}".${info.howTo ? ` How it's done: ${info.howTo}` : ""}
` +
        `A phone propped up facing them tracks their joints. Over the last ${CAMERA_WINDOW_MS / 1000} seconds: ${info.pose}
` +
        "Angles are as the flat picture shows them: a body pointing toward or away from the phone looks shorter and more upright than it is. " +
        "If these measures clearly show a form fault, write the correction a coach would call out, a few plain words ending in a period, no numbers (like \"Hips up.\"). " +
        "If they don't clearly show one, including when this camera angle can't show it, answer exactly: none",
    });
    const line = text.trim().split("\n")[0]!.trim();
    await ctx.runMutation(internal.xray.record, {
      userId: info.userId,
      key: info.timerId,
      kind: "model",
      label: `Camera form check → ${line}`,
      detail: JSON.stringify({ pose: info.pose, answer: text }),
    });
    if (!line || /^none\b/i.test(line) || line.length > 60) return null;
    const audioUrl = await cueClip(ctx, info.voiceId, line);
    if (audioUrl) await ctx.runMutation(internal.timerFlow.placeCorrection, { eventId, text: line, audioUrl, ms: await clipMs(audioUrl, line) });
    return null;
  },
});

/** The phone loads a sound 2.5 seconds before it plays; a change after that isn't heard. */
const PHONE_LOADS_MS = 3_000;

/**
 * Say the camera's correction instead of the planned reminder: in its place if the phone hasn't
 * loaded it yet, else (a new line takes a few seconds to record) in the next quiet stretch.
 */
export const placeCorrection = internalMutation({
  args: { eventId: v.id("timerEvents"), text: v.string(), audioUrl: v.string(), ms: v.number() },
  returns: v.null(),
  handler: async (ctx, { eventId, text, audioUrl, ms }) => {
    const e = await ctx.db.get(eventId);
    const t = e && (await ctx.db.get(e.timerId));
    if (!e || !t || t.status !== "running") return null;
    const now = Date.now();
    if (e.status === "scheduled" && e.at - now >= PHONE_LOADS_MS) {
      await ctx.db.patch(eventId, { text, audioUrl, detail: `From the camera, instead of "${e.text}"` });
      return null;
    }
    // Too late to swap: drop the reminder if it hasn't played, so they don't hear both.
    if (e.status === "scheduled") await ctx.db.patch(eventId, { status: "canceled", detail: "Replaced by a camera correction" });
    const at = (await quietSlots(ctx, t)).fit(now + PHONE_LOADS_MS, now + PHONE_LOADS_MS + 8_000, ms);
    if (at === null) return null;
    const id = await ctx.db.insert("timerEvents", { userId: t.userId, timerId: t._id, kind: "cue", status: "scheduled", at, text, audioUrl, detail: "From the camera" });
    await ctx.scheduler.runAt(at, internal.timerFlow.fire, { eventId: id });
    return null;
  },
});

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
  // A follow-up drafted for this end would be committed at the old end (handlers.ts, endMoved).
  const threadId = !t.runId && t.status === "running" && Date.now() >= t.endsAt - DRAFT_AHEAD_MS - 1000 ? (await ctx.db.get(t.userId))?.logThreadId : null;
  if (threadId) await coach.queue(ctx, threadId, { event: { type: "endMoved", handle: t._id }, id: `moved:${t._id}:${t.endsAt}` });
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
      await step.runMutation(internal.timerFlow.fire, { eventId: e.id }, { runAt: Math.max(e.at, 0), name: e.text });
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
    // Only the end that finishes a running countdown is its outcome: one cancelled, or ended by
    // the coach's own call, already said what happened.
    const ending = e.kind === "end" && (await ctx.db.get(e.timerId))?.status === "running";
    if (e.kind === "end") detail = await ctx.runMutation(internal.training.finishTimer, { timerId: e.timerId });
    await ctx.db.patch(eventId, { status: "fired", firedAt: Date.now(), ...(detail ? { detail } : {}) });
    // The phone speaks the cue now, from this row. The coach's thread gets the cues that carry
    // meaning; the count from five down is only sound.
    if (ending) await timerOutcome(ctx, e);
    else if (e.kind === "cue" && !COUNT.has(e.text)) {
      await recordSpoken(ctx, e.userId, e.text);
      // A form cue ("Hips down.") or "Switch sides." also shows in the chat. The phone already
      // spoke it from this row, so it goes in as an ack, which the phone shows but never speaks
      // again (ios/Coach/CoachView.swift shows acks marked `opener`; Voice.swift skips acks).
      if (e.text !== "Ten seconds.") await ctx.db.insert("messages", { userId: e.userId, role: "coach", text: e.text, ack: true, opener: true, at: Date.now() });
    }
    return null;
  },
});

export const timerInfo = internalQuery({
  args: { timerId: v.id("timers") },
  handler: async (ctx, { timerId }) => await ctx.db.get(timerId),
});

/**
 * DRAFT_AHEAD_MS before a countdown's end, if it still ends then: the thread drafts the coach's
 * follow-up now and commits it at the end (handlers.ts, endingSoon). `note` is the draft's last
 * message, so it writes for the moment the countdown ends.
 */
export const endingSoon = internalMutation({
  args: { timerId: v.id("timers"), endsAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { timerId, endsAt }) => {
    const t = await ctx.db.get(timerId);
    const threadId = t && (await ctx.db.get(t.userId))?.logThreadId;
    if (!t || t.endsAt !== endsAt || t.status !== "running" || t.runId || !threadId) return null;
    const what = t.exercise ? `${t.label} (${t.exercise}, ${t.durationSec} s)` : `${t.label} (${t.durationSec} s)`;
    // The end's line, the same one `startTimerFlow` plans for the phone.
    const line = isRest(t) ? "Rest's over. Let's go." : "Time!";
    // The guidance the old follow-up writer had (it wrote this line with its own prompt).
    const note =
      `<app_event>The ${what} countdown has just ended and the app said "${line}". ` +
      "Say ONE short spoken sentence for this moment. After a hold: brief credit with the time, then offer rest or the next thing. " +
      "After a rest between sets: name the next set, if the conversation has one. When they aren't training (winding down, stretching, going to sleep), just say gently that the time's up.</app_event>";
    await coach.queue(ctx, threadId, { event: { type: "endingSoon", handle: timerId, endsAt, line, note }, id: `soon:${timerId}:${endsAt}` });
    return null;
  },
});

/** The count the phone says before the end; it's only sound, so it stays out of the thread. */
const COUNT = new Set(["Five.", "Four.", "Three.", "Two.", "One."]);

/** The countdown ended: handlers.ts says the end, then shows the follow-up started early, or replies. */
async function timerOutcome(ctx: MutationCtx, e: Doc<"timerEvents">) {
  const t = await ctx.db.get(e.timerId);
  const threadId = t && (await ctx.db.get(t.userId))?.logThreadId;
  if (!t || !threadId) return;
  await coach.queue(ctx, threadId, { event: { type: "outcome", handle: e.timerId, text: e.text, inRoutine: !!t.runId }, id: `end:${e._id}` });
}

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
      .map(({ _id, timerId, kind, text, at, status, firedAt, detail, audioUrl }) => ({ _id, timerId, kind, text, at, status, firedAt, detail, audioUrl }));
  },
});
