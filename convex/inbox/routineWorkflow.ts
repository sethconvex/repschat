// A sketch: the routine clock (routineRun.ts) as a Convex Workflow, for the thread API in
// handlers.ts. Not wired to the app yet; tests/routineWorkflow.test.ts drives it.
//
// The workflow plays the routine straight through: each step says its line, then counts down
// (a timed hold) or waits for "done" (reps), logs the set, and rests. It talks to the coach's
// thread only through lines (`toThread`), which become thread.say lines (handlers.ts, the "cue"
// event), so the model hears each line the app said.
//
// Every step ends through endStep, called by the step's scheduled end (the countdown, or the
// wait for "done" timing out), by "done" (the fast classifier, handlers.ts ctx.routineDone, or
// the Done button), and by the coach's skip and stop. awaitEvent has no timeout, so each step
// creates its own event and keeps its id on the run row; endStep sends it only while the id is
// still there, so the first caller wins and the rest find it gone.
//
// Pause and resume never touch the workflow. Pause cancels the step's scheduled end and keeps
// how long was left; resume schedules it again. The workflow is still waiting on the same event.

import { WorkflowManager, type WorkflowId } from "@convex-dev/workflow";
import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { components } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { recordSpoken } from "../appLines";
import { addSets } from "../training";

const workflow = new WorkflowManager(components.workflow);

const vHow = v.union(v.literal("ended"), v.literal("done"), v.literal("timeout"), v.literal("skip"), v.literal("stop"));
type How = "ended" | "done" | "timeout" | "skip" | "stop";
const vEnd = v.object({ how: vHow });

type Step = { line: string; seconds: number | null; exercise: string | null; reps: number | null };

/** How long a step with no time waits for "done" before moving on anyway. */
export const DONE_WAIT_MS = 10 * 60_000;

/**
 * A line said by the app, into the coach's thread. With the thread engine this is
 * coach.send(ctx, threadId, { event: "cue", text }); until then it is the app's own
 * record of what it said (appLines.ts).
 */
async function toThread(ctx: MutationCtx, userId: Id<"users">, text: string) {
  await recordSpoken(ctx, userId, text);
}

// The workflow calls these by reference, so this file typechecks without codegen.
const ref = {
  plan: makeFunctionReference<"mutation", { runId: Id<"routineRuns"> }, Step[]>("inbox/routineWorkflow:plan"),
  startStep: makeFunctionReference<"mutation", { runId: Id<"routineRuns">; workflowId: string; step: Step }, string>("inbox/routineWorkflow:startStep"),
  finish: makeFunctionReference<"mutation", { runId: Id<"routineRuns">; stopped: boolean }, null>("inbox/routineWorkflow:finish"),
  endStep: makeFunctionReference<"mutation", { runId: Id<"routineRuns">; how: How; scheduled?: boolean }, boolean>("inbox/routineWorkflow:endStep"),
};

export const run = workflow
  .define({ args: { runId: v.id("routineRuns") }, returns: v.null() })
  .handler(async (step, { runId }): Promise<null> => {
    const steps = await step.runMutation(ref.plan, { runId });
    let stopped = false;
    for (const s of steps) {
      const event = await step.runMutation(ref.startStep, { runId, workflowId: step.workflowId, step: s });
      const end = await step.awaitEvent({ id: event as any, validator: vEnd });
      if (end.how === "stop") {
        stopped = true;
        break;
      }
    }
    await step.runMutation(ref.finish, { runId, stopped });
    return null;
  });

/** Start a run that's been created (routineRun.ts makes the row and its lines). */
export const start = internalMutation({
  args: { runId: v.id("routineRuns") },
  returns: v.string(),
  handler: async (ctx, { runId }) => await workflow.start(ctx, makeFunctionReference<"mutation">("inbox/routineWorkflow:run") as any, { runId }),
});

/** Every step in order: each set of each item, and a rest after it when the item has one. */
export const plan = internalMutation({
  args: { runId: v.id("routineRuns") },
  returns: v.array(v.object({ line: v.string(), seconds: v.union(v.number(), v.null()), exercise: v.union(v.string(), v.null()), reps: v.union(v.number(), v.null()) })),
  handler: async (ctx, { runId }) => {
    const r = (await ctx.db.get(runId))!;
    const steps: Step[] = [];
    r.items.forEach((it, i) => {
      const sets = Math.max(1, Math.round(it.sets ?? 1));
      const seconds = it.durationSec ? it.durationSec * (it.perSide ? 2 : 1) : null;
      for (let s = 0; s < sets; s++) {
        const what = s === 0 ? `${i === 0 ? "First up" : "Next"}: ${it.exercise}.` : `Set ${s + 1} of ${sets}.`;
        steps.push({ line: seconds ? what : `${what} Say done when you finish.`, seconds, exercise: it.exercise, reps: it.reps ?? null });
        const last = i === r.items.length - 1 && s === sets - 1;
        if (it.restSec && !last) steps.push({ line: `Rest ${it.restSec} seconds.`, seconds: it.restSec, exercise: null, reps: null });
      }
    });
    return steps;
  },
});

export const startStep = internalMutation({
  args: { runId: v.id("routineRuns"), workflowId: v.string(), step: v.object({ line: v.string(), seconds: v.union(v.number(), v.null()), exercise: v.union(v.string(), v.null()), reps: v.union(v.number(), v.null()) }) },
  returns: v.string(),
  handler: async (ctx, { runId, workflowId, step }) => {
    const r = (await ctx.db.get(runId))!;
    const event = await workflow.createEvent(ctx, { name: "stepEnd", workflowId: workflowId as WorkflowId });
    const timed = step.seconds !== null;
    const ms = timed ? step.seconds! * 1000 : DONE_WAIT_MS;
    const end = await ctx.scheduler.runAfter(ms, ref.endStep, { runId, how: timed ? "ended" : "timeout", scheduled: true });
    await ctx.db.patch(runId, {
      status: timed ? "running" : "waiting",
      stepAt: Date.now(),
      step: { event, timed, exercise: step.exercise, end, endsAt: Date.now() + ms },
    });
    // A countdown's own cues ("Ten seconds.", "Five.") come from timerFlow.ts in the real app.
    await toThread(ctx, r.userId, step.line);
    return event;
  },
});

/** Ends the current step, once. `scheduled`: called by the step's own scheduled end. */
export const endStep = internalMutation({
  args: { runId: v.id("routineRuns"), how: vHow, scheduled: v.optional(v.boolean()) },
  returns: v.boolean(),
  handler: async (ctx, { runId, how, scheduled }) => {
    const r = await ctx.db.get(runId);
    const s = r?.step;
    if (!r || !s) return false;
    if (s.end && !scheduled) await ctx.scheduler.cancel(s.end);
    await ctx.db.patch(runId, { step: undefined });
    // A held or counted set is logged when it ends by itself or they say done; not on skip.
    if (s.exercise && (how === "ended" || how === "done")) {
      const seconds = s.timed ? Math.round((s.endsAt - (r.stepAt ?? s.endsAt)) / 1000) : undefined;
      const item = r.items.find((it) => it.exercise === s.exercise);
      await addSets(ctx, r.userId, { exercise: s.exercise, ...(seconds ? { durationSec: seconds } : {}), ...(item?.reps ? { reps: item.reps } : {}) } as any);
    }
    await workflow.sendEvent(ctx, { id: s.event as any, validator: vEnd, value: { how } });
    return true;
  },
});

/** Pause: the step's scheduled end is cancelled and the time left kept. */
export const pause = internalMutation({
  args: { runId: v.id("routineRuns") },
  returns: v.boolean(),
  handler: async (ctx, { runId }) => {
    const r = await ctx.db.get(runId);
    const s = r?.step;
    if (!r || !s || r.status === "paused") return false;
    if (s.end) await ctx.scheduler.cancel(s.end);
    await ctx.db.patch(runId, { status: "paused", step: { ...s, end: undefined, left: Math.max(0, s.endsAt - Date.now()) } });
    await toThread(ctx, r.userId, "Paused.");
    return true;
  },
});

/** Resume: the step's end is scheduled again for the time that was left. */
export const resume = internalMutation({
  args: { runId: v.id("routineRuns") },
  returns: v.boolean(),
  handler: async (ctx, { runId }) => {
    const r = await ctx.db.get(runId);
    const s = r?.step;
    if (!r || !s || r.status !== "paused" || s.left === undefined) return false;
    const end = await ctx.scheduler.runAfter(s.left, ref.endStep, { runId, how: s.timed ? "ended" : "timeout", scheduled: true });
    // stepAt moves by the paused time, so a held set still logs the time actually held.
    const pausedFor = Date.now() - (s.endsAt - s.left);
    await ctx.db.patch(runId, {
      status: s.timed ? "running" : "waiting",
      stepAt: (r.stepAt ?? Date.now()) + pausedFor,
      step: { ...s, end, endsAt: Date.now() + s.left, left: undefined },
    });
    await toThread(ctx, r.userId, "Resuming.");
    return true;
  },
});

export const finish = internalMutation({
  args: { runId: v.id("routineRuns"), stopped: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { runId, stopped }) => {
    const r = (await ctx.db.get(runId))!;
    await ctx.db.patch(runId, { status: stopped ? "stopped" : "done", step: undefined });
    await toThread(ctx, r.userId, stopped ? "Routine stopped." : "That's the whole routine. Nice work.");
    return null;
  },
});
