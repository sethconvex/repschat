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
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { isBudgetLimit, metered } from "./budget";
import { recordTrace } from "./xray";
import { activeRun, control as routineControl } from "./routineRun";
import { openActivities } from "./training";

const FAST_MODEL = process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-5.5";

export const ACK = "Starting.";

export const run = internalAction({
  args: { turnId: v.id("turns"), userId: v.id("users"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { turnId, userId, text }) => {
    const started = Date.now();
    // The last few exchanges, so the message is read in context: "20." answering "how many did
    // you get?" or "I didn't start, reset it all" isn't someone starting. The start tone can't
    // be taken back, so this decision gets the same conversation a person would hear.
    const recent = await ctx.runQuery(internal.fast.recentTalk, { userId });
    let starting = false;
    let finished = false;
    try {
      const r = await generateText({
        model: wrapLanguageModel({ model: convexGateway(FAST_MODEL), middleware: metered(ctx, { userId, model: FAST_MODEL, action: "fast path" }) }),
        instructions:
          "You hear one spoken message from someone working out. Call startingNow if they are starting something timed right now: an exercise, a hold, a rest, or a countdown (\"OK, starting\", \"starting my plank\", \"give me thirty seconds\", \"go\"). Call finishedThis if they're saying they finished what they're doing or want the next thing (\"done\", \"finished\", \"next\", \"OK done with those\"). Call notStarting for anything else: questions, logging a set with numbers, chat.",
        prompt: `${recent ? `The conversation so far:\n${recent}\n\n` : ""}Their new message: "${text}"`,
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

export const recentTalk = internalQuery({
  args: { userId: v.id("users") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { userId }) => {
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .take(10);
    // The newest message is the one being decided; it's passed on its own.
    const lines = recent
      .slice(1)
      .filter((m) => !m.ack)
      .slice(0, 6)
      .reverse()
      .map((m) => `${m.role === "user" ? "Them" : "Coach"}: ${m.text}`);
    return lines.length ? lines.join("\n") : null;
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
      // A stopwatch of their own is running: "done" is for that, and the coach stops it.
      const ownClock = (await openActivities(ctx, t.userId)).length > 0;
      if (finished && run.status === "waiting" && !ownClock) {
        const r = await routineControl(ctx, t.userId, "next", { item: run.item + 1, turnId });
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
    // "Starting." is said only before the reply has begun: after it, it comes out of order
    // ("Can do." → the reply → "Starting."), and the reply already says what's starting.
    if (t.streamed?.length) {
      await ctx.db.patch(turnId, { markId });
      return await trace("⚡ Fast path marked the start (unsaid)", "The reply had already begun, so the start is marked without saying \"Starting.\"");
    }
    const ackId = await ctx.db.insert("messages", { userId: t.userId, role: "coach", text: ACK, ack: true, replyTo: t.replyTo, at: Date.now() });
    await ctx.db.patch(turnId, { markId, ackId });
    await trace(
      "⚡ Fast path marked the start",
      "A small model only decided they're starting something, and the start tone played. The coach's startTimer or startStopwatch counts from this moment.",
    );
    return null;
  },
});
