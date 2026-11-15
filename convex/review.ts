// The coach's reviewer: every hour a strong model reads the turns since the last review and
// files what went wrong or ran slow (the agentReview component, convex/agentReview). Each item
// is one turn as it happened: what was heard, the model and tool steps with their timings, what
// the coach said, and what the phone actually played (convex/audioLog.ts).
//
//   npx convex run review:run                 review now
//   npx convex run review:findings            open findings, worst first
//   npx convex run review:mark '{"fingerprint": "...", "status": "fixed", "note": "commit abc"}'

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { Reviewer, type ReviewItem } from "./agentReviewClient";

const SOURCE = "coach";
const MODEL = process.env.REVIEW_MODEL ?? "anthropic/claude-opus-5.5";

const GUIDE = `A voice exercise coach. People talk to it mid-workout, often with the phone across the room: "starting my plank", "ten squats at 135", "what's next". It logs sets, runs timers and routines, and answers questions, out loud.

What good looks like:
- Fast. The user is holding a plank or resting between sets. Speech should start within about 1.5 seconds of them finishing talking. Mid-set replies are a sentence or two.
- Right. It logs what was actually done, starts the timer that was asked for, and never says something that disagrees with the state it was given (each model step gets the current state: timers, routine, sets, camera).
- Heard. Speech recognition makes mistakes; the coach should notice a transcript that doesn't make sense in context instead of acting on it.
- In sync. Countdown cues and the coach's voice shouldn't talk over each other or drift from the real timer.

How it's built: a fast model (Haiku) handles timer starts first and may say a short ack ("Starting."); then the main model (Sonnet) runs with tools; writes are tool calls applied by a mutation; routines and timers run on the server and say their own lines; the phone plays recorded speech and pre-recorded cues. Timings in the items are milliseconds after the user's words arrived. Audio lines come from the phone's log, on the server clock.

Fix the system, not the symptom: a fix is a change to a prompt example, tool shape, state the model sees, or code path, never a sentence added to the prompt for one case.`;

const reviewer = new Reviewer(components.agentReview, { model: convexGateway(MODEL), modelName: MODEL, guide: GUIDE });

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Settled turns created in (from, to], rendered for the reviewer. */
export const items = internalQuery({
  args: { from: v.number(), to: v.number(), limit: v.number() },
  handler: async (ctx, { from, to, limit }): Promise<ReviewItem[]> => {
    const turns = await ctx.db
      .query("turns")
      .withIndex("by_creation_time", (q) => q.gt("_creationTime", from).lte("_creationTime", to))
      .take(limit);
    const users = new Map<string, string>();
    const out: ReviewItem[] = [];
    for (const t of turns) {
      if (t.status === "running") break; // review in order; come back for it
      if (!users.has(t.userId)) users.set(t.userId, `user${users.size + 1}`);
      const first = await ctx.db.get(t.firstMessageId);
      const t0 = first?.at ?? t.startedAt;
      const traces = await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", t._id)).take(60);
      const end = Math.max(t0 + 20_000, ...traces.map((x) => x.at + (x.ms ?? 0))) + 15_000;
      const msgs = await ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", t.userId).gte("at", t0 - 15_000).lte("at", end))
        .take(30);
      const audio = await ctx.db
        .query("audioLog")
        .withIndex("by_user_at", (q) => q.eq("userId", t.userId).gte("at", t0 - 2_000).lte("at", end))
        .take(80);
      const lines: Array<[number, string]> = [];
      for (const m of msgs) {
        const who = m.role === "user" ? (m.turnId === t._id ? "USER (this turn)" : "USER") : m.ack ? "COACH ack" : m.replyTo ? "COACH reply" : "COACH (unprompted)";
        lines.push([m.at, `${who}: ${m.text}${m.actions?.length ? `  [did: ${m.actions.join("; ")}]` : ""}`]);
      }
      for (const x of traces) {
        const n = x.kind === "model" ? 1200 : 400;
        lines.push([x.at, `step ${x.kind} ${x.label}${x.ms !== undefined ? ` took ${x.ms}ms` : ""}: ${clip(x.detail, n)}`]);
      }
      for (const a of audio as Doc<"audioLog">[]) {
        lines.push([a.at, `phone ${a.kind}${a.text ? ` "${clip(a.text, 80)}"` : ""}${a.ms !== undefined ? ` ${Math.round(a.ms)}ms` : ""}${a.planned !== undefined ? ` (planned ${Math.round(a.planned - t0)})` : ""}${a.detail ? ` (${a.detail})` : ""}`]);
      }
      lines.sort((a, b) => a[0] - b[0]);
      out.push({
        id: t._id,
        at: t._creationTime,
        text: [
          `${users.get(t.userId)}, ${new Date(t0).toISOString()}, turn ${t.status}${t.limited ? " (over AI budget)" : ""}`,
          ...lines.map(([at, l]) => `${at - t0 >= 0 ? "+" : ""}${at - t0} ${l}`),
        ].join("\n"),
      });
    }
    return out;
  },
});

/** Review the turns since the last run. */
export const run = internalAction({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }): Promise<{ reviewed: number; runs?: unknown }> => {
    const n = limit ?? 60;
    const cursor = await reviewer.cursor(ctx, SOURCE);
    const from = cursor || Date.now() - 24 * 3600_000;
    const to = Date.now() - 2 * 60_000; // let recent turns settle
    const list: ReviewItem[] = await ctx.runQuery(internal.review.items, { from, to, limit: n });
    if (!list.length) return { reviewed: 0 };
    // A full page means more remain: stop at the last one, and the next run picks up there.
    const until = list.length === n ? list[list.length - 1].at : to;
    const runs = await reviewer.review(ctx, { source: SOURCE, from, to: until, items: list });
    return { reviewed: list.length, runs };
  },
});

/** Findings, worst and most seen first. */
export const findings = internalQuery({
  args: { status: v.optional(v.union(v.literal("open"), v.literal("fixing"), v.literal("fixed"), v.literal("regressed"), v.literal("wontfix"))), limit: v.optional(v.number()) },
  handler: async (ctx, { status, limit }) =>
    (await ctx.runQuery(components.agentReview.lib.findings, { source: SOURCE, status: status ?? "open", limit: limit ?? 30 })).map((f: any) => ({
      fingerprint: f.fingerprint,
      kind: f.kind,
      severity: f.severity,
      seen: f.seen,
      title: f.title,
      cause: f.cause,
      fix: f.fix,
      examples: f.examples.map((e: any) => `${e.itemId}: ${e.quote}`),
    })),
});

/** The trend: each run's problems per 100 turns. */
export const trend = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.runQuery(components.agentReview.lib.runs, { source: SOURCE, limit: 30 })).map((r: any) => {
      const problems = Object.values(r.counts as Record<string, number>).reduce((a, b) => a + b, 0);
      return `${new Date(r._creationTime).toISOString()} ${r.items} turns, ${((100 * problems) / Math.max(1, r.items)).toFixed(0)} problems/100 (${JSON.stringify(r.counts)}), ${r.newFindings} new, ${r.regressions} regressed: ${r.summary}`;
    }),
});

/** Mark a finding fixed (later sightings count as regressions), being fixed, or won't fix. */
export const mark = internalMutation({
  args: { fingerprint: v.string(), status: v.union(v.literal("open"), v.literal("fixing"), v.literal("fixed"), v.literal("wontfix")), note: v.optional(v.string()) },
  handler: async (ctx, a) => {
    await ctx.runMutation(components.agentReview.lib.setStatus, { source: SOURCE, ...a });
  },
});
