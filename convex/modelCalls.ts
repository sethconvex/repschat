// Keyed model calls: a prototype of the proposal's `generateOnce`.
//
// Each model call gets a key (the turn, which generation, which step). The answer is saved
// under that key before anything else happens. If the step dies afterwards and runs again, the
// same key finds the saved answer and returns it: no second call, no second bill, and the
// same tool call IDs, so a write the model asked for still runs exactly once.
//
// Chaos mode crashes each turn once, right after the model answers, to show this working.

import type { LanguageModelMiddleware } from "ai";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type ActionCtx } from "./_generated/server";

export const get = internalQuery({
  args: { key: v.string() },
  returns: v.union(v.null(), v.object({ result: v.string(), ms: v.number() })),
  handler: async (ctx, { key }) => {
    const row = await ctx.db
      .query("modelCalls")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    return row ? { result: row.result, ms: row.ms } : null;
  },
});

/** Save an answer. A second save under the same key keeps the first. */
export const save = internalMutation({
  args: { key: v.string(), result: v.string(), model: v.string(), ms: v.number() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const row = await ctx.db
      .query("modelCalls")
      .withIndex("by_key", (q) => q.eq("key", a.key))
      .first();
    if (!row) await ctx.db.insert("modelCalls", { ...a, at: Date.now() });
    return null;
  },
});

/** Chaos: claim this turn's one crash. True the first time only. */
export const claimCrash = internalMutation({
  args: { turnId: v.id("turns") },
  returns: v.boolean(),
  handler: async (ctx, { turnId }) => {
    const t = await ctx.db.get(turnId);
    if (!t || t.crashed) return false;
    const user = await ctx.db.get(t.userId);
    if (!user?.chaos) return false;
    await ctx.db.patch(turnId, { crashed: true });
    return true;
  },
});

/** What each model call returned, by step number, for the X-ray. */
export type CallLog = Array<{ key: string; reused: boolean; ms: number; result: any }>;

/**
 * Middleware that keys every model call made through it as `${prefix}:s${n}`. `log` collects
 * what happened for the X-ray.
 */
export function keyedCalls(
  ctx: ActionCtx,
  opts: { prefix: string; stepNumber: number; model: string; turnId: Id<"turns">; userId: Id<"users">; log: CallLog },
): LanguageModelMiddleware {
  return {
    wrapGenerate: async ({ doGenerate }) => {
      const key = `${opts.prefix}:s${opts.stepNumber}`;
      const saved = await ctx.runQuery(internal.modelCalls.get, { key });
      if (saved) {
        const r = JSON.parse(saved.result);
        if (r.response?.timestamp) r.response.timestamp = new Date(r.response.timestamp);
        opts.log[opts.stepNumber] = { key, reused: true, ms: 0, result: r };
        return r;
      }
      const started = Date.now();
      const result = await doGenerate();
      const ms = Date.now() - started;
      const { response, ...rest } = result as any;
      const keep = { ...rest, response: response ? { id: response.id, modelId: response.modelId, timestamp: response.timestamp } : undefined };
      await ctx.runMutation(internal.modelCalls.save, { key, result: JSON.stringify(keep), model: opts.model, ms });
      opts.log[opts.stepNumber] = { key, reused: false, ms, result };
      if (await ctx.runMutation(internal.modelCalls.claimCrash, { turnId: opts.turnId })) {
        await ctx.runMutation(internal.xray.record, {
          userId: opts.userId,
          key: opts.turnId,
          kind: "note",
          label: "💥 Chaos: crashed right after the model answered",
          detail: JSON.stringify({
            key,
            what: "The action died after the model's answer was saved under its key, before the agent recorded it. The workflow retries; the retry finds the saved answer.",
          }),
        });
        throw new Error("Chaos: crashed after the model answered");
      }
      return result;
    },
  };
}
