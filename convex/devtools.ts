// Internal helpers for testing the coach from the CLI.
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

