// AI spend, per user, through @convex-dev/ai-budget.
//
// Every model call is metered: reserved against the user's limits before it runs (a call over
// a hard cap throws instead of running) and settled at its real cost after, taken from the
// gateway's response when it reports one. The middleware sits inside the saved-answer
// middleware (modelCalls.ts), so an answer reused on a retry is never charged again.
//
// The component's own `languageModel` builds a plain gateway model; Coach needs the Anthropic
// Messages model for `effort: "low"` (Sonnet 5.5 answers in ~1.5s instead of ~4.5s), so it
// meters its own model with `ai.meter` instead.

import { AIBudget } from "@convex-dev/ai-budget";
import type { LanguageModelMiddleware } from "ai";
import { ConvexError, v } from "convex/values";
import { components } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type ActionCtx, type MutationCtx } from "./_generated/server";

export const ai = new AIBudget(components.aiBudget);

const DOLLAR = 1_000_000_000; // nanodollars
// One person's coaching: a long workout is ~100 model calls at well under a cent each.
export const USER_LIMITS = { dailySpendLimitNanos: 2 * DOLLAR, requestsPerMinute: 40, maxConcurrent: 6, warnAtPct: 0.8 };
// A demo account: enough for a short workout (about 15 coach turns), and it can't be refilled
// by anyone but us.
export const DEMO_LIMITS = { ...USER_LIMITS, dailySpendLimitNanos: DOLLAR / 4, requestsPerMinute: 20 };
// The whole deployment, as a backstop.
const GLOBAL_DAILY_NANOS = 50 * DOLLAR;

export const isBudgetLimit = (e: unknown) => e instanceof ConvexError && (e.data as any)?.kind === "AIBudgetLimit";

/** The prompt as plain messages, for the budget's estimate and its request log. */
function asMessages(prompt: any[]): Array<{ role: string; content: string }> {
  return (prompt ?? []).map((m: any) => ({
    role: m.role,
    content:
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).map((p: any) => p.text ?? (p.type === "tool-result" ? JSON.stringify(p.output ?? "") : "")).join("\n"),
  }));
}

/** Meter every call through this model for `userId`, named `action` in the spend log. */
export function metered(ctx: ActionCtx, opts: { userId: Id<"users">; model: string; action: string }): LanguageModelMiddleware {
  return {
    wrapGenerate: async ({ doGenerate, params }) => {
      let result: Awaited<ReturnType<typeof doGenerate>> | undefined;
      await ai.meter(
        ctx,
        { userId: opts.userId, model: opts.model, action: opts.action, messages: asMessages(params.prompt as any) as any },
        async () => {
          result = await doGenerate();
          // The gateway reports the real cost: under `convexGateway` for the plain model, inside
          // `anthropic.usage` for the Messages model.
          const meta = result.providerMetadata as any;
          const cost = meta?.convexGateway?.cost ?? meta?.anthropic?.usage?.cost;
          return {
            text: result.content.map((c: any) => (c.type === "text" ? c.text : "")).join(""),
            usage: result.usage,
            ...(typeof cost === "number" ? { costNanos: Math.round(cost * DOLLAR) } : {}),
          };
        },
      );
      return result!;
    },
  };
}

export async function setUserLimits(ctx: MutationCtx, userId: Id<"users">, opts: { demo?: boolean } = {}) {
  await ai.users.setLimits(ctx, { userId, ...(opts.demo ? DEMO_LIMITS : USER_LIMITS) });
}

/** Once per deployment: the global cap, and limits for users made before budgets existed. */
export const setup = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    await ai.global.setLimits(ctx, { dailySpendLimitNanos: GLOBAL_DAILY_NANOS });
    const users = await ctx.db.query("users").take(1000);
    for (const u of users) await setUserLimits(ctx, u._id, { demo: u.demo });
    return users.length;
  },
});

/** The latest metered calls for a user, from the CLI. */
export const recent = internalQuery({
  args: { userId: v.id("users"), limit: v.optional(v.number()) },
  handler: async (ctx, { userId, limit }) =>
    ((await ai.requests.list(ctx, { userId, limit: limit ?? 10 })) as any[]).map((r) => ({
      action: r.actionName,
      model: r.model,
      status: r.status,
      costUsd: (r.costNanos ?? 0) / 1e9,
      tokens: `${r.promptTokens ?? "?"} in / ${r.completionTokens ?? "?"} out`,
      unpriced: r.unpricedModel ?? false,
      costSource: r.costSource,
    })),
});

/** From the CLI: change one user's daily cap in dollars (omit to reset to the default). */
export const setDailyLimit = internalMutation({
  args: { userId: v.id("users"), dollars: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { userId, dollars }) => {
    await ai.users.setLimits(ctx, { userId, ...USER_LIMITS, ...(dollars !== undefined ? { dailySpendLimitNanos: Math.round(dollars * DOLLAR) } : {}) });
    return null;
  },
});
