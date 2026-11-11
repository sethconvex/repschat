// Load tests: N throwaway demo users all say something in the same instant, through the real
// path (sayFor: fast path, agent turn, speech). `results` then reports how long each reply took
// and what failed. From the CLI:
//   npx convex run loadtest:burst '{"n":25}'
//   npx convex run loadtest:results '{"runId":"..."}'
// Each turn is a real model call and a real voice clip, about 3 cents.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { sayFor } from "./conversation";
import { setUserLimits } from "./budget";

export const burst = internalMutation({
  args: { n: v.number(), text: v.optional(v.string()), label: v.optional(v.string()) },
  returns: v.id("loadRuns"),
  handler: async (ctx, { n, text, label }) => {
    const line = text ?? "Hey coach, I'm ready to plank. How long should I do?";
    const users: Id<"users">[] = [];
    for (let i = 0; i < n; i++) {
      // Demo limits, but not the demo flag: signInDemo counts flagged accounts to cap new
      // visitors per hour, and a load test once used up that cap for real people.
      const u = await ctx.db.insert("users", {});
      await setUserLimits(ctx, u, { demo: true });
      users.push(u);
    }
    // Each user speaks in their own mutation, as real users would, all scheduled for the same moment.
    const at = Date.now() + 1000;
    for (const userId of users) await ctx.scheduler.runAt(at, internal.loadtest.speak, { userId, text: line });
    return await ctx.db.insert("loadRuns", { label: label ?? `burst ${n}`, text: line, startedAt: at, users, messages: [] });
  },
});

export const speak = internalMutation({
  args: { userId: v.id("users"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, text }) => {
    await sayFor(ctx, userId, { text, speak: true });
    return null;
  },
});

/** Each user's first message in the run. */
async function spoken(ctx: QueryCtx, userId: Id<"users">, since: number) {
  return await ctx.db
    .query("messages")
    .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", since - 5000))
    .filter((q) => q.eq(q.field("role"), "user"))
    .first();
}

const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : null);

export const results = internalQuery({
  args: { runId: v.id("loadRuns") },
  returns: v.any(),
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const reply: number[] = [];
    const ack: number[] = [];
    let pending = 0, failed = 0, limited = 0, noVoice = 0;
    const errors: string[] = [];
    for (let i = 0; i < run.users.length; i++) {
      const userId = run.users[i];
      const msg = await spoken(ctx, userId, run.startedAt);
      if (!msg) {
        pending++;
        continue;
      }
      const after = await ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", msg.at))
        .take(10);
      const a = after.find((m) => m.role === "coach" && m.ack);
      if (a) ack.push(a.at - msg.at);
      const r = after.find((m) => m.role === "coach" && !m.ack && m.replyTo === msg._id);
      if (r) {
        reply.push(r.at - msg.at);
        if (!r.audioUrl) noVoice++;
      }
      const turns = await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId)).collect();
      for (const t of turns) {
        if (t.status === "failed") {
          failed++;
          const e = (t as any).error;
          if (e && errors.length < 5) errors.push(String(e).slice(0, 200));
        }
        if (t.limited) limited++;
      }
      if (!r && !turns.some((t) => t.status === "failed")) pending++;
    }
    reply.sort((a, b) => a - b);
    ack.sort((a, b) => a - b);
    const s = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);
    return {
      label: run.label,
      users: run.users.length,
      replied: reply.length,
      pending,
      failed,
      limited,
      noVoice,
      replySec: { p50: s(pct(reply, 50)), p95: s(pct(reply, 95)), max: s(reply.at(-1) ?? null) },
      fastPathSec: { n: ack.length, p50: s(pct(ack, 50)), p95: s(pct(ack, 95)) },
      errors,
    };
  },
});

/** Where the time went: each sampled turn's trace steps, in seconds after the user spoke. */
export const steps = internalQuery({
  args: { runId: v.id("loadRuns"), every: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { runId, every }) => {
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const rows = [];
    for (let i = 0; i < run.users.length; i += every ?? 12) {
      const msg = await spoken(ctx, run.users[i], run.startedAt);
      if (!msg) continue;
      const turn = (await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", msg.userId)).collect())[0];
      const tr = [
        ...(await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", msg._id)).collect()),
        ...(turn ? await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", turn._id)).collect() : []),
      ].sort((a, b) => a.at - b.at);
      rows.push(tr.map((t) => `${((t.at - msg.at) / 1000).toFixed(1)}s ${t.kind}:${t.label.slice(0, 36)}${t.ms ? ` (${(t.ms / 1000).toFixed(1)}s)` : ""}`));
    }
    return rows;
  },
});

/** Clear the demo flag from every load-test user, so they don't count against new visitors. */
export const unflag = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let n = 0;
    for (const run of await ctx.db.query("loadRuns").collect()) {
      for (const id of run.users) {
        const u = await ctx.db.get(id);
        if (u?.demo) {
          await ctx.db.patch(id, { demo: undefined });
          n++;
        }
      }
    }
    return n;
  },
});
