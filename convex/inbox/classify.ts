// The fast classifier: a small model races the coach's reply on one question about the user's
// newest words. "Are they starting something timed right now?" sends `starting`, and "are they
// saying they finished?" sends `finished`, as events to the coach's thread. handlers.ts decides
// what each means (one clock, "Starting." only before the answer, "done" moves a waiting routine
// on). It's started by handlers.ts onMessage through ctx.classify (rules.ts).

import { textModel } from "../fakeModels";
import { generateText, tool, wrapLanguageModel } from "ai";
import { v } from "convex/values";
import { z } from "zod";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { isBudgetLimit, metered } from "../budget";
import { coach } from "./coach";

const FAST_MODEL = process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-5.5";

/**
 * Tests set `answer` to script the classifier. With a scripted coach model (model.ts, testing)
 * and no `answer`, it doesn't run: it would take the coach's scripted answers.
 */
export const testing: { answer?: (text: string) => "starting" | "finished" | null; off?: boolean } = {};

export const run = internalAction({
  // `step`: the routine's step (1-based) when the words came in (rules.ts, classify). A
  // "finished" for it moves the routine on only from that step.
  args: { threadId: v.string(), userId: v.id("users"), clientId: v.string(), text: v.string(), step: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { threadId, userId, clientId, text, step }) => {
    let verdict: "starting" | "finished" | null = null;
    if (testing.answer) verdict = testing.answer(text);
    else if (testing.off) return null;
    else {
      // The last few exchanges, so "20." answering "how many did you get?" isn't someone
      // starting. The start tone can't be taken back.
      const recent = await ctx.runQuery(internal.inbox.classify.recentTalk, { threadId });
      try {
        const r = await generateText({
          model: wrapLanguageModel({ model: textModel(FAST_MODEL), middleware: metered(ctx, { userId, model: FAST_MODEL, action: "fast path" }) }),
          instructions:
            'You hear one spoken message from someone working out. Call startingNow if they are starting something timed right now: an exercise, a hold, a rest, or a countdown ("OK, starting", "starting my plank", "give me thirty seconds", "go"). Call finishedThis if they\'re saying they finished what they\'re doing or want the next thing ("done", "finished", "next", "OK done with those"). Call notStarting for anything else: questions, logging a set with numbers, chat.',
          prompt: `${recent ? `The conversation so far:\n${recent}\n\n` : ""}Their new message: "${text}"`,
          toolChoice: "required",
          tools: {
            startingNow: tool({ inputSchema: z.object({}) }),
            finishedThis: tool({ inputSchema: z.object({}) }),
            notStarting: tool({ inputSchema: z.object({}) }),
          },
        });
        const name = r.toolCalls[0]?.toolName;
        verdict = name === "startingNow" ? "starting" : name === "finishedThis" ? "finished" : null;
      } catch (e) {
        // Over budget or failed: the coach handles the message alone.
        if (!isBudgetLimit(e)) console.warn("fast classifier failed", e);
      }
    }
    if (verdict) await ctx.runMutation(internal.inbox.classify.report, { threadId, clientId, verdict, ...(step === undefined ? {} : { step }) });
    return null;
  },
});

export const report = internalMutation({
  args: { threadId: v.string(), clientId: v.string(), verdict: v.union(v.literal("starting"), v.literal("finished")), step: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { threadId, clientId, verdict, step }) => {
    // Keyed by the message, so a retried action sends it once.
    await coach.send(ctx, threadId, { event: verdict, clientId, ...(step === undefined ? {} : { step }) }, { key: `classify:${clientId}` });
    return null;
  },
});

/** The thread's last few lines before the newest message, oldest first. */
export const recentTalk = internalQuery({
  args: { threadId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { threadId }) => {
    const page = await coach.messages(ctx, { threadId, page: { numItems: 10 } });
    const lines = page.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({ who: m.role === "user" ? "Them" : "Coach", text: (m.parts as any[]).map((p) => (p.type === "text" ? p.text : "")).join("").trim() }))
      .filter((l) => l.text);
    // The newest user line is the one being decided; it's passed on its own.
    const lastUser = lines.findLastIndex((l) => l.who === "Them");
    const before = (lastUser === -1 ? lines : lines.slice(0, lastUser)).slice(-6);
    return before.length ? before.map((l) => `${l.who}: ${l.text}`).join("\n") : null;
  },
});
