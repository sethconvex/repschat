// Internal helpers for testing the coach from the CLI.
import { listMessages } from "@convex-dev/agent";
import { vPoseReading } from "./poseShape";
import { ai, DEMO_LIMITS } from "./budget";
import { components } from "./_generated/api";
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";

/** The X-ray of the turn behind a user message, compactly. */
export const trace = internalQuery({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const m = await ctx.db.get(messageId);
    if (!m) return null;
    const turn = m.turnId ? await ctx.db.get(m.turnId) : null;
    const key = turn?._id ?? m._id;
    const first = turn ? await ctx.db.get(turn.firstMessageId) : m;
    const t0 = first?.at ?? m.at;
    const traces = await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", key)).take(80);
    const replies = turn
      ? (await ctx.db.query("messages").withIndex("by_replyTo", (q) => q.eq("replyTo", turn.replyTo)).take(5)).map(
          (r) => `${r.ack ? "ACK" : "REPLY"} +${r.at - t0}ms: ${r.text}`,
        )
      : [];
    const timers = turn
      ? (await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", turn.userId)).collect())
          .filter((x) => x.startedAt >= t0 - 1000)
          .map((x) => `${x.label} ${x.durationSec}s ${x.status}`)
      : [];
    return {
      status: turn?.status,
      steps: traces.map((x) => `+${x.at - t0}ms ${x.label}${x.ms !== undefined ? ` (${x.ms}ms)` : ""}`),
      replies,
      timers,
    };
  },
});

/** Start the user's coach on a fresh agent thread (the transcript is kept). */
export const resetThread = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    await ctx.db.patch(userId, { threadId: undefined });
  },
});

/**
 * A sign-in code for the CLI test account, so a browser test can sign in without an inbox.
 * Internal: only someone with the deploy key can run it.
 */
export const testSignInCode = internalMutation({
  args: { userId: v.id("users") },
  returns: v.object({ email: v.string(), code: v.string() }),
  handler: async (ctx, { userId }) => {
    const u = await ctx.db.get(userId);
    if (!u?.email?.endsWith("@reps.chat")) throw new Error("test accounts only");
    await ctx.db.patch(userId, { emailVerified: true });
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${u.email}:${code}`));
    const codeHash = [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
    await ctx.db.insert("emailCodes", { email: u.email, codeHash, expiresAt: Date.now() + 10 * 60_000, attempts: 0 });
    return { email: u.email, code };
  },
});

/**
 * For a recorded sign-up on the simulator: makes the code just emailed to one of Resend's test
 * addresses (delivered@resend.dev, which accepts mail and keeps no inbox) equal `code`, so the
 * test can type it. False until a code from the last two minutes exists.
 */
export const setTestCode = internalMutation({
  args: { email: v.string(), code: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { email, code }) => {
    if (!email.endsWith("@resend.dev")) throw new Error("Resend test addresses only");
    const row = await ctx.db
      .query("emailCodes")
      .withIndex("by_email", (q) => q.eq("email", email))
      .order("desc")
      .first();
    if (!row || row.ticketHash || row._creationTime < Date.now() - 120_000) return false;
    const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${email}:${code}`));
    const codeHash = [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
    await ctx.db.patch(row._id, { codeHash });
    return true;
  },
});

/** The user's agent thread as the model sees it: order, step, role, who wrote it, text. */
export const threadDump = internalQuery({
  args: { userId: v.id("users"), n: v.optional(v.number()) },
  handler: async (ctx, { userId, n }) => {
    const threadId = (await ctx.db.get(userId))?.threadId;
    if (!threadId) return [];
    const res = await listMessages(ctx, components.agent, { threadId, excludeToolMessages: false, paginationOpts: { cursor: null, numItems: n ?? 30 } });
    return res.page.reverse().map((m) => `${m.order}.${m.stepOrder} ${m.message?.role}${m.agentName ? `(${m.agentName})` : ""} ${m.status}: ${JSON.stringify(m.message?.content).slice(0, 100)}`);
  },
});

/** For tests: camera readings for a (demo) user, as if their phone had sent one a second. */
export const fakePose = internalMutation({
  args: { userId: v.id("users"), reading: vPoseReading, seconds: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, reading, seconds }) => {
    const now = Date.now();
    for (let i = seconds; i > 0; i--) await ctx.db.insert("poseSamples", { userId, at: now - i * 1000, reading });
    const row = await ctx.db.query("poseReadings").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    const fields = { on: true, at: now, reading, seenReading: reading };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("poseReadings", { userId, ...fields });
    return null;
  },
});

/** For tests: a demo user's daily AI spend limit, to see what happens over it. */
export const setSpendLimit = internalMutation({
  args: { userId: v.id("users"), dailySpendLimitNanos: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, dailySpendLimitNanos }) => {
    if (!(await ctx.db.get(userId))?.demo && (await ctx.db.get(userId))?.email) throw new Error("test users only");
    await ai.users.setLimits(ctx, { userId, ...DEMO_LIMITS, dailySpendLimitNanos });
    return null;
  },
});
