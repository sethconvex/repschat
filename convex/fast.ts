// The fast path: a small model races the main turn with one question.
//
// "Is the user starting something right now?" ("OK, starting", "give me thirty seconds",
// "starting my plank"). If so, it marks the moment as a pending timer, which plays the start
// tone, and posts a short spoken acknowledgement while the coach is still thinking. It never
// decides what the thing is or how long it lasts: the coach's startTimer or startStopwatch
// counts from the mark (convex/training.ts, "the start mark"), and a mark nothing used is
// dropped when the turn ends. Both sides are mutations on the same turn row, so whichever
// finishes first, there is one clock, and it started when the user spoke.

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { generateText, tool, wrapLanguageModel } from "ai";
import { v } from "convex/values";
import { z } from "zod";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { isBudgetLimit, metered } from "./budget";
import { recordTrace } from "./xray";
import { activeRun, control as routineControl } from "./routineRun";

const FAST_MODEL = process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-4.5";

export const ACK = "Starting.";

export const run = internalAction({
  args: { turnId: v.id("turns"), userId: v.id("users"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { turnId, userId, text }) => {
    const started = Date.now();
    let starting = false;
    let finished = false;
    try {
      const r = await generateText({
        model: wrapLanguageModel({ model: convexGateway(FAST_MODEL), middleware: metered(ctx, { userId, model: FAST_MODEL, action: "fast path" }) }),
        instructions:
          "You hear one spoken message from someone working out. Call startingNow if they are starting something timed right now: an exercise, a hold, a rest, or a countdown (\"OK, starting\", \"starting my plank\", \"give me thirty seconds\", \"go\"). Call finishedThis if they're saying they finished what they're doing or want the next thing (\"done\", \"finished\", \"next\", \"OK done with those\"). Call notStarting for anything else: questions, logging a set with numbers, chat.",
        prompt: text,
        toolChoice: "required",
        tools: {
          startingNow: tool({ inputSchema: z.object({}) }),
          finishedThis: tool({ inputSchema: z.object({}) }),
          notStarting: tool({ inputSchema: z.object({}) }),
        },
      });
      starting = r.toolCalls[0]?.toolName === "startingNow";
      finished = r.toolCalls[0]?.toolName === "finishedThis";
    } catch (e) {
      // Over budget or failed: the coach handles the message alone.
      if (!isBudgetLimit(e)) console.warn("fast path failed", e);
    }
    await ctx.runMutation(internal.fast.apply, { turnId, ms: Date.now() - started, model: FAST_MODEL, starting, finished });
    return null;
  },
});

export const apply = internalMutation({
  args: { turnId: v.id("turns"), ms: v.number(), model: v.string(), starting: v.boolean(), finished: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { turnId, ms, model, starting, finished }) => {
    const t = await ctx.db.get(turnId);
    if (!t) return null;
    const trace = (label: string, how: string) =>
      recordTrace(ctx, { userId: t.userId, key: turnId, kind: "model", label, ms, detail: { model, how } });
    // A routine is running: it starts its own countdowns, and "done" moves it on right away.
    const run = await activeRun(ctx, t.userId);
    if (run) {
      if (finished && run.status === "waiting") {
        const r = await routineControl(ctx, t.userId, "next", { item: run.item + 1 });
        return await trace("⚡ Fast path: done, routine moved on", `${r} The coach's own "next" for this step does nothing now.`);
      }
      return await trace("⚡ Fast path: a routine is running", "The routine starts its own countdowns, so nothing to mark.");
    }
    if (finished) starting = false;
    if (!starting) return await trace("⚡ Fast path: not starting anything", "The coach handles it alone.");
    if (t.timerStarted || t.replied) {
      return await trace("⚡ Fast path: the coach got there first", "The coach already started the clock, so there's nothing to mark.");
    }
    const markId = await ctx.runMutation(internal.training.startMark, { userId: t.userId });
    const ackId = await ctx.db.insert("messages", { userId: t.userId, role: "coach", text: ACK, ack: true, replyTo: t.replyTo, at: Date.now() });
    await ctx.db.patch(turnId, { markId, ackId });
    await trace(
      "⚡ Fast path marked the start",
      "A small model only decided they're starting something, and the start tone played. The coach's startTimer or startStopwatch counts from this moment.",
    );
    return null;
  },
});
