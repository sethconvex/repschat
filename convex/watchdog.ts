// Stopwatches are open-ended, so a missed "done" leaves one running for good, and stopping it
// later would log a fifteen-minute plank. Each stopwatch gets a deadline when it starts
// (`watchAt`, set in training.ts from the user's history for that exercise). Every minute this
// reads the stopwatches whose deadline has passed, through the `by_watchAt` index, stops each
// without logging, and has the coach say so out loud and ask how long they really went.

import { v } from "convex/values";
import { stopwatchEnded } from "./inbox/handles";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { speakText } from "./coach";
import { postUnprompted } from "./appLines";

const spokenMinutes = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m === 1 ? "a minute" : `${m} minutes`;
};

export const sweep = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = Date.now();
    const due = await ctx.db
      .query("activities")
      .withIndex("by_watchAt", (q) => q.gt("watchAt", 0).lte("watchAt", now))
      .take(100);
    for (const a of due) {
      await ctx.db.patch(a._id, { watchAt: undefined, ...(a.endedAt === undefined ? { endedAt: now, abandoned: true } : {}) });
      if (a.endedAt !== undefined) continue;
      // The coach started it: its thread gets the outcome, and the coach says what happened.
      if (a.handle) {
        await stopwatchEnded(ctx, a._id, null);
        continue;
      }
      const text = `Your ${a.exercise.toLowerCase()} stopwatch ran ${spokenMinutes(now - a.startedAt)}, which looks like a missed done, so I stopped it without logging. How long did you actually go?`;
      await ctx.scheduler.runAfter(0, internal.watchdog.announce, { userId: a.userId, text });
    }
    // More than a batch due: keep going now rather than waiting a minute.
    if (due.length === 100) await ctx.scheduler.runAfter(0, internal.watchdog.sweep, {});
    return due.length;
  },
});

/** Say it: spoken in the coach's voice, posted to the transcript, and pushed if the app is away. */
export const announce = internalAction({
  args: { userId: v.id("users"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, text }) => {
    const voiceId = await ctx.runQuery(internal.users.voiceOf, { userId });
    const audioUrl = await speakText(ctx, text, voiceId, userId);
    const said = await ctx.runMutation(internal.watchdog.post, { userId, text, ...(audioUrl ? { audioUrl } : {}) });
    if (said) await ctx.runAction(internal.pushSend.toUser, { userId, title: "Coach", body: text, thread: "watchdog" });
    return null;
  },
});

export const post = internalMutation({
  args: { userId: v.id("users"), text: v.string(), audioUrl: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { userId, text, audioUrl }) => {
    return (await postUnprompted(ctx, userId, { text, ...(audioUrl ? { audioUrl } : {}) })) !== null;
  },
});
