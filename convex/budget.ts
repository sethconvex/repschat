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
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx } from "./_generated/server";

export const ai = new AIBudget(components.aiBudget);

export const DOLLAR = 1_000_000_000; // nanodollars
// One person's coaching: a long workout is ~100 model calls at well under a cent each.
// The dollar cap bounds spend. The per-minute and concurrency caps only stop a runaway loop, so
// they sit well above normal use: every spoken line is its own speech call, and starting a
// routine records a clip for each cue, so one busy minute is easily 20 to 30 calls.
export const USER_LIMITS = { dailySpendLimitNanos: 2 * DOLLAR, requestsPerMinute: 120, maxConcurrent: 12, warnAtPct: 0.8 };
// A demo account: enough for a short workout (about 15 spoken coach turns at ~2.5 cents each),
// and it can't be refilled by anyone but us. Past it, the app asks for an email (users.me outOfCredit).
export const DEMO_LIMITS = { ...USER_LIMITS, dailySpendLimitNanos: (2 * DOLLAR) / 5 };
// The whole deployment, as a backstop.
const GLOBAL_DAILY_NANOS = 50 * DOLLAR;

export const isBudgetLimit = (e: unknown) => e instanceof ConvexError && (e.data as any)?.kind === "AIBudgetLimit";

/** A per-minute or concurrency limit: it clears in seconds, unlike a spend cap. */
const isMomentary = (e: unknown) => isBudgetLimit(e) && /rate_limit|max_concurrent/.test(String((e as ConvexError<any>).data?.code));

/**
 * A write conflict in the budget component's own tables: a user's sentences are spoken and their
 * model calls made at once, and each reservation writes the same per-user rows (`rateLimits`,
 * `buckets`), so one can lose to the others on every one of Convex's automatic retries.
 */
export const isBudgetConflict = (e: unknown) => /changed while this mutation was being run/.test(String((e as Error)?.message ?? e));

/**
 * `ai.meter`, waiting out a per-minute or concurrency limit (up to about 20 seconds) instead of
 * failing, so a burst of calls is slowed, not refused. Only a spend cap reaches the caller as a
 * limit. A rejected call reserved nothing, so trying it again is safe. A write conflict before
 * `run` started is tried again after a short random wait, so the calls stop colliding; after
 * `run` started it reaches the caller, since trying again would make the call twice.
 */
async function meter(ctx: ActionCtx, opts: Parameters<typeof ai.meter>[1], run: Parameters<typeof ai.meter>[2]) {
  let conflicts = 0;
  for (let wait = 1000; ; ) {
    let ran = false;
    try {
      return await ai.meter(ctx, opts, (...a: Parameters<typeof run>) => ((ran = true), run(...a)));
    } catch (e) {
      if (isBudgetConflict(e) && !ran && ++conflicts <= 5) {
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 100 * conflicts));
        continue;
      }
      // A spend cap: the user is out of credit until it resets. The page says so (users.me),
      // and coach calls stop being tried (inbox/public.ts, beforeModelCall).
      if (isBudgetLimit(e) && !isMomentary(e)) await ctx.runMutation(internal.users.markOutOfCredit, { userId: opts.userId as Id<"users"> }).catch(() => {});
      if (!isMomentary(e) || wait > 8000) throw e;
      await new Promise((r) => setTimeout(r, wait));
      wait *= 2;
    }
  }
}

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

/** About what one coach turn costs with its voice (a Sonnet call, the fast path, a spoken line). */
export const TURN_NANOS = (3 * DOLLAR) / 100;

// Speech and transcription. The gateway's speech endpoint returns only audio, with no cost
// (no header, no body field, and /v1/models lists no prices), so speech is charged at a
// list-price estimate: ElevenLabs Flash at about $0.05 per 1,000 characters. Transcription
// responses carry the real cost (convex/hear.ts); the per-second figure below only sizes the
// reservation. Over the cap, ai.meter throws like any model call.
export const SPEECH_NANOS_PER_CHAR = 50_000;
export const HEARING_NANOS_PER_SEC = 170_000; // reservation only; observed ~$0.006/min

/** Reserve `costNanos`, run, then charge the real cost if `actual` finds one (else the estimate). */
export async function meterCost<T>(
  ctx: ActionCtx,
  opts: { userId: Id<"users">; model: string; action: string; what: string; costNanos: number },
  run: () => Promise<T>,
  actual?: (result: T) => number | undefined,
): Promise<T> {
  let out: T;
  await meter(
    ctx,
    { userId: opts.userId, model: opts.model, action: opts.action, messages: [{ role: "user", content: opts.what }] as any, estimatedCostNanos: opts.costNanos },
    async () => {
      out = await run();
      return { text: "", costNanos: actual?.(out) ?? opts.costNanos };
    },
  );
  return out!;
}

/** Meter every call through this model for `userId`, named `action` in the spend log. */
export function metered(ctx: ActionCtx, opts: { userId: Id<"users">; model: string; action: string; pending?: Promise<unknown>[] }): LanguageModelMiddleware {
  return {
    // A streamed call is settled when its stream ends. `pending` gets the settlement, for the
    // action to wait on before it returns.
    wrapStream: async ({ doStream, params }) => {
      let handOut!: (r: Awaited<ReturnType<typeof doStream>>) => void;
      let fail!: (e: unknown) => void;
      const out = new Promise<Awaited<ReturnType<typeof doStream>>>((res, rej) => ((handOut = res), (fail = rej)));
      // The request is sent now, while ai.meter reserves the budget (its startRequest mutation
      // took about 25 ms before every call), as speech does (coach.ts, speechResponse). The first
      // run of ai.meter's callback takes this stream; a retried run (meter, momentary errors)
      // sends a new one. Over the cap, ai.meter throws without running it, and the stream is
      // cancelled unread.
      let early: Promise<Awaited<ReturnType<typeof doStream>>> | null = Promise.resolve(doStream());
      early.catch(() => {});
      const settled = meter(
        ctx,
        { userId: opts.userId, model: opts.model, action: opts.action, messages: asMessages(params.prompt as any) as any },
        async () => {
          const first = early;
          early = null;
          const r = await (first ?? doStream());
          let text = "";
          let usage: any, meta: any;
          let ended!: () => void;
          const end = new Promise<void>((res) => (ended = res));
          // Settled when the stream ends or when the reader cancels it: the engine's stop and
          // truncate abort a call mid-stream (convex/inbox/public.ts, interruptFor), and a
          // TransformStream's flush never runs then, so the call would wait here until the
          // action timed out.
          const reader = r.stream.getReader();
          const tapped = new ReadableStream<any>({
            async pull(c) {
              const { done, value: chunk } = await reader.read();
              if (done) {
                ended();
                return c.close();
              }
              if (chunk.type === "text-delta") text += chunk.delta ?? "";
              if (chunk.type === "finish") ((usage = chunk.usage), (meta = chunk.providerMetadata));
              c.enqueue(chunk);
            },
            cancel(reason) {
              ended();
              return reader.cancel(reason);
            },
          });
          handOut({ ...r, stream: tapped });
          await end;
          const cost = meta?.convexGateway?.cost ?? meta?.anthropic?.usage?.cost;
          return { text, usage, ...(typeof cost === "number" ? { costNanos: Math.round(cost * DOLLAR) } : {}) };
        },
      ).catch((e) => {
        if (early) early.then((r) => r.stream.cancel()).catch(() => {});
        fail(e);
      });
      opts.pending?.push(settled);
      return await out;
    },
    wrapGenerate: async ({ doGenerate, params }) => {
      let result: Awaited<ReturnType<typeof doGenerate>> | undefined;
      await meter(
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
    // The component has no price for Sonnet 5.5, so it reserved a worst case before each call
    // and blocked a demo user who had spent $0.10 of $0.25. Same price as Sonnet 5; the
    // charge itself still comes from the gateway's reported cost (metered()).
    await ai.prices.set(ctx, { model: "anthropic/claude-sonnet-5.5", inputNanosPerMTok: 3 * DOLLAR, outputNanosPerMTok: 15 * DOLLAR });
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
      secondsAgo: Math.round((Date.now() - r._creationTime) / 1000),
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

/** From the CLI: the whole deployment's spend today against its cap. */
export const globalStatus = internalQuery({
  args: {},
  handler: async (ctx) => {
    const s = await ai.global.status(ctx);
    return { spentTodayUsd: s.spentTodayNanos / DOLLAR, dailyLimitUsd: (s.dailySpendLimitNanos ?? 0) / DOLLAR };
  },
});

/** One user's spend today, limits, and whether a call would be let through: `npx convex run budget:userStatus`. */
export const userStatus = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => await ai.users.get(ctx, { userId }),
});

/**
 * Settle a user's calls still pending after `olderThanSec` at their reserved estimate (the
 * reconciler would after 30 minutes). For reservations left by a request that died mid-call.
 */
export const settleStuck = internalAction({
  args: { userId: v.id("users"), olderThanSec: v.optional(v.number()) },
  returns: v.number(),
  handler: async (ctx, { userId, olderThanSec }) => {
    const rows = (await ai.requests.list(ctx, { userId, limit: 200 })) as any[];
    const cutoff = Date.now() - (olderThanSec ?? 60) * 1000;
    let n = 0;
    for (const r of rows) {
      if (r.status !== "pending" || r._creationTime > cutoff) continue;
      await ai.settle(ctx, { requestId: r._id, error: "abandoned: the request ended before settling" });
      n++;
    }
    return n;
  },
});
