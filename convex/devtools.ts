// Internal helpers for testing the coach from the CLI.
import { listMessages } from "@convex-dev/agent";
import { vPoseReading } from "./poseShape";
import { answerWaiting } from "./device";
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

/**
 * The last few minutes of sound, as one timeline: what the timer workflow planned (PLAN), what
 * the phone played or skipped (the audioLog kinds), and the coach's messages (MSG). Times are
 * seconds before now; `late` is how far after its planned time a cue was heard.
 */
export const audioTimeline = internalQuery({
  args: { userId: v.id("users"), minutes: v.optional(v.number()) },
  handler: async (ctx, { userId, minutes }) => {
    const since = Date.now() - (minutes ?? 5) * 60_000;
    const end = Date.now();
    const rows: Array<{ at: number; line: string }> = [];
    const log = await ctx.db.query("audioLog").withIndex("by_user_at", (q) => q.eq("userId", userId).gt("at", since)).take(2000);
    for (const e of log) {
      const late = e.planned !== undefined ? ` late ${Math.round(e.at - e.planned)}ms` : "";
      const ms = e.ms !== undefined ? ` ${Math.round(e.ms)}ms` : "";
      rows.push({ at: e.at, line: `${e.kind}${e.text ? ` "${e.text}"` : ""}${ms}${late}${e.detail ? ` (${e.detail})` : ""}` });
    }
    const plans = await ctx.db.query("timerEvents").withIndex("by_user_at", (q) => q.eq("userId", userId).gt("at", since)).take(500);
    for (const p of plans) rows.push({ at: p.at, line: `PLAN ${p.kind} "${p.text}" ${p.status}` });
    const msgs = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId).gt("at", since)).take(200);
    for (const m of msgs) rows.push({ at: m.at, line: `MSG ${m.role}${m.ack ? " ack" : ""}: ${m.text.slice(0, 90)}` });
    rows.sort((a, b) => a.at - b.at);
    const t = (ms: number) => new Date(ms).toISOString().slice(11, 23);
    return rows.map((r) => `${t(r.at)} -${((end - r.at) / 1000).toFixed(1)}s ${r.line}`);
  },
});

/** Where each recent turn's time went: every step's offset from the user's words, and its length. */
export const latency = internalQuery({
  args: { userId: v.id("users"), n: v.optional(v.number()) },
  handler: async (ctx, { userId, n }) => {
    const turns = (await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId)).order("desc").take(400))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, n ?? 15);
    const out: string[] = [];
    for (const t of turns.reverse()) {
      const first = await ctx.db.get(t.firstMessageId);
      const t0 = first?.at ?? t.startedAt;
      const traces = await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", t._id)).take(60);
      const replies = await ctx.db.query("messages").withIndex("by_replyTo", (q) => q.eq("replyTo", t.replyTo)).take(5);
      const audio = await ctx.db.query("audioLog").withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", t0).lte("at", t0 + 30_000)).take(40);
      out.push(`— "${first?.text.slice(0, 60)}" ${new Date(t0).toISOString().slice(11, 19)}`);
      const rows: Array<[number, string]> = [
        ...traces.map((x): [number, string] => [x.at - t0, `${x.label.slice(0, 70)}${x.ms !== undefined ? ` [${x.ms}ms]` : ""}`]),
        ...replies.map((r): [number, string] => [r.at - t0, `${r.ack ? "ACK" : "REPLY"} (${r.text.split(/\s+/).length} words)`]),
        ...audio.filter((a) => a.kind.startsWith("speech")).map((a): [number, string] => [a.at - t0, `phone ${a.kind}${a.ms !== undefined ? ` [${Math.round(a.ms)}ms]` : ""}`]),
      ];
      rows.sort((a, b) => a[0] - b[0]);
      for (const [d, l] of rows) out.push(`  +${d} ${l}`);
    }
    return out;
  },
});

/** For tests: a heart rate from a demo user's "watch". */
export const fakeHeartRate = internalMutation({
  args: { userId: v.id("users"), bpm: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, bpm }) => {
    const row = await ctx.db.query("heartRateNow").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    if (row) await ctx.db.patch(row._id, { bpm, at: Date.now() });
    else await ctx.db.insert("heartRateNow", { userId, bpm, at: Date.now() });
    await answerWaiting(ctx, userId, "readHeartRate", `Heart rate: ${bpm} bpm from their watch, just now.`);
    return null;
  },
});

/** For tests and backfills: a user's UTC offset in minutes (normally saved from what the phone sends). */
export const setUtcOffset = internalMutation({
  args: { userId: v.id("users"), minutes: v.number() },
  handler: async (ctx, { userId, minutes }) => ctx.db.patch(userId, { utcOffsetMin: minutes }),
});

/** For model comparisons on test accounts: the coach's model for one user (omit to reset). */
export const setCoachModel = internalMutation({
  args: { userId: v.id("users"), model: v.optional(v.string()), thinkingOff: v.optional(v.boolean()) },
  handler: async (ctx, { userId, model, thinkingOff }) => ctx.db.patch(userId, { coachModel: model, coachThinkingOff: thinkingOff }),
});

/** Latency work: each recent turn's model calls (model, ms, cache read/write/uncached tokens) and speech steps, from the X-ray. */
export const turnTimes = internalQuery({
  args: { userId: v.id("users"), n: v.optional(v.number()) },
  handler: async (ctx, { userId, n }) => {
    const turns = (await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId)).order("desc").take(400))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, n ?? 5);
    const out: string[] = [];
    for (const t of turns.reverse()) {
      const first = await ctx.db.get(t.firstMessageId);
      const t0 = first?.at ?? t.startedAt;
      out.push(`— "${first?.text.slice(0, 50)}" ${new Date(t0).toISOString().slice(11, 19)}`);
      const traces = await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", t._id)).take(60);
      for (const x of traces) {
        let extra = "";
        if (x.kind === "model") {
          try {
            const d = JSON.parse(x.detail);
            const u = d.usage?.inputTokenDetails;
            extra = ` ${String(d.model).split("/").pop()} in=${d.usage?.inputTokens} read=${u?.cacheReadTokens} write=${u?.cacheWriteTokens} uncached=${u?.noCacheTokens} out=${d.usage?.outputTokens}`;
          } catch {}
        }
        out.push(`  +${x.at - t0} ${x.label.slice(0, 80)}${x.ms !== undefined ? ` [${x.ms}ms]` : ""}${extra}`);
      }
      const replies = await ctx.db.query("messages").withIndex("by_replyTo", (q) => q.eq("replyTo", t.replyTo)).take(5);
      for (const r of replies) out.push(`  +${r.at - t0} REPLY msg: ${r.text.slice(0, 60)}`);
    }
    return out;
  },
});

/** Latency work: the latest model step's request for a user, as the X-ray saved it. */
export const lastModelRequest = internalQuery({
  args: { userId: v.id("users"), skip: v.optional(v.number()) },
  handler: async (ctx, { userId, skip }) => {
    const rows = await ctx.db.query("traces").withIndex("by_user", (q) => q.eq("userId", userId)).order("desc").take(200);
    const m = rows.filter((r) => r.kind === "model" && r.label.startsWith("Model"))[skip ?? 0];
    return m ? m.detail : null;
  },
});

/** Debugging: a user's chat as it shows in the app, newest `n` lines, with what each turn did. */
export const chatDump = internalQuery({
  args: { userId: v.id("users"), n: v.optional(v.number()), before: v.optional(v.number()) },
  handler: async (ctx, { userId, n, before }) => {
    const ms = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId).lt("at", before ?? Date.now() + 1)).order("desc").take(n ?? 60);
    return ms.reverse().map((m) => `${m._id} ${new Date(m.at - 8 * 3600e3).toISOString().slice(5, 19)} ${m.role}${m.ack ? "(ack)" : ""}${m.opener ? "(opener)" : ""}: ${m.text}${m.actions?.length ? `  [${m.actions.join("; ")}]` : ""}`);
  },
});

/** Debugging: timers that overlapped another of the same user's, newest first, since `since`. */
export const overlappingTimers = internalQuery({
  args: { since: v.number() },
  handler: async (ctx, { since }) => {
    const ts = (await ctx.db.query("timers").order("desc").take(800)).filter((t) => t.startedAt >= since);
    const out: string[] = [];
    for (const t of ts) {
      const other = ts.find((o) => o._id !== t._id && o.userId === t.userId && o.startedAt <= t.startedAt && o.endsAt > t.startedAt && o.status !== "cancelled");
      if (other) out.push(`${t.userId} ${new Date(t.startedAt - 8 * 3600e3).toISOString().slice(5, 19)} "${t.label}" ${t.durationSec}s ${t.status}${t.runId ? " (routine)" : ""} while "${other.label}" ${other.durationSec}s ${other.status}${other.runId ? " (routine)" : ""}`);
    }
    return out;
  },
});

/** Debugging: a user's timers and routine runs since `since`, in order. */
export const clockDump = internalQuery({
  args: { userId: v.id("users"), since: v.number() },
  handler: async (ctx, { userId, since }) => {
    const t = (s: number) => new Date(s - 8 * 3600e3).toISOString().slice(11, 19);
    const timers = (await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId)).collect()).filter((x) => x.startedAt >= since);
    const runs = (await ctx.db.query("routineRuns").order("desc").take(50)).filter((r) => r.userId === userId && r.startedAt >= since);
    return [
      ...timers.map((x) => [x.startedAt, `timer ${t(x.startedAt)}–${t(x.endsAt)} "${x.label}" ${x.durationSec}s ${x.status}${x.runId ? " (routine)" : ""}${x.perSideSec ? ` perSide ${x.perSideSec}` : ""}`] as const),
      ...runs.map((r) => [r.startedAt, `run ${t(r.startedAt)} "${r.name}" status=${r.status} item=${r.item} set=${r.set} ${JSON.stringify(r.items.map((i) => [i.exercise, i.durationSec, i.perSide, i.sets]))}`] as const),
    ].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  },
});
