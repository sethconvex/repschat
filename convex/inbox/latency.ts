// How long the coach on the thread engine takes to start talking, on the same 15 lines, pinned
// settings and fresh accounts as the old loop's runner (latency.ts on main), so the two compare.
//
//   CONVEX_DEPLOYMENT=dev:rugged-shrimp-979 npx convex run inbox/latency:run '{"partial":"same"}'
//
// The clock starts at the end of speech and stops at the first byte of the first sentence's
// streamed audio, made the way the /speech endpoint makes it (http.ts, speech): poll
// `speech.sentence` until the sentence is saved, then `speechResponse`. The final words are sent
// FINAL_MS after the end of speech: the median from the last word to the final transcript on
// grand-loris-783's real turns (PRESSURE-TEST.md, "Latency breakdown on main"). Jev picks inside
// the race (router.ts, pickReply), so nothing is picked before the clock.
//
// `partial`: what the page sends at the end of speech, before the final words (web/src/talk.ts).
//   "none"  nothing
//   "same"  the final words: the speculative reply is kept
//   "cut"   the words without the last one: the speculative reply is dropped

import { v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { speechResponse } from "../coach";
import type { Settings } from "../settings";
import type { StreamPart } from "@convex-dev/agent/log";
import { coach } from "./coach";
import { latestMessages, textOf } from "./thread";
import { settleOrphans } from "./model";
import { threadOf } from "./public";
import { sameWords } from "./handlers";
import { sentences } from "./speech";

// The old loop's runner pins these (latency.ts on main, PINNED); change neither alone.
const PINNED: Settings = {
  fast: "anthropic/claude-haiku-5.5",
  fastThinkingOff: true,
  strong: "anthropic/claude-sonnet-5.5",
  strongThinkingOff: true,
  effort: "low",
  jevSetup: "context",
  jevThreshold: 0.65,
};

const CONVERSATIONS: Array<{ name: string; facts?: string[]; lines: string[] }> = [
  {
    name: "leg day",
    lines: ["Hey coach, I'm doing legs today", "Did ten squats at one thirty five", "Same again", "Start a ninety second rest", "How much time is left", "What should I do next"],
  },
  {
    name: "hurt and garbled",
    facts: ["Their name is Sam"],
    lines: [
      "I hurt my left shoulder last month, remember that",
      "What can I do instead of overhead press",
      "Can't want you to keep the the plan for my",
      "I weigh one eighty two",
      "Actually wait, I meant one eighty four",
    ],
  },
  { name: "small talk", lines: ["Good morning", "Thanks", "How do I do a plank", "Start a one minute plank"] },
];

export const newAccount = internalMutation({
  args: { name: v.string(), facts: v.optional(v.array(v.string())) },
  returns: v.object({ userId: v.id("users"), threadId: v.string() }),
  handler: async (ctx, { name, facts }) => {
    const userId = await ctx.db.insert("users", {
      email: `latency-${name.replace(/\W+/g, "-")}-${Date.now()}@reps.chat`,
      coachSettings: PINNED,
      weightUnit: "lb",
      ...(facts ? { facts } : {}),
    });
    return { userId, threadId: await threadOf(ctx, userId) };
  },
});

/** The newest model call number on the thread, and whether anything still runs. */
export const where = internalQuery({
  args: { threadId: v.string() },
  returns: v.object({ n: v.number(), busy: v.boolean(), texts: v.array(v.object({ n: v.number(), text: v.string() })) }),
  handler: async (ctx, { threadId }) => {
    const [page, live] = await Promise.all([latestMessages(ctx, threadId, 20), coach.readReply(ctx, { threadId })]);
    const n = Math.max(-1, live?.n ?? -1, ...page.page.map((m) => m.metadata?.n ?? -1));
    const texts = page.page.flatMap((m) => (m.role === "assistant" && m.metadata?.n !== undefined ? [{ n: m.metadata.n, text: textOf(m).trim() }] : []));
    return { n, busy: !!live || page.status === "thinking" || page.status === "running", texts };
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The median from the last word to the final transcript (PRESSURE-TEST.md). */
const FINAL_MS = 620;

type Turn1 = { conversation: string; said: string; textMs: number | null; firstAudioMs: number | null; modelCalls: number; silent: boolean; kept: boolean | null; reply: string } & Times;
/** Absolute times for matching a turn to the function log: end of speech, final words sent, first audio byte. */
type Times = { threadId: string; clientMsgId: string; n: number; speechEndAt: number; finalAt: number; audioAt: number | null };

export const run = internalAction({
  // `lines`: say these on one fresh account ("custom") instead of the fixed conversations.
  // `send`: the final words go through `public.sendFinalAs` (an action, with `coach.streamText` from
  // an action), `public.sendAs` (the mutation the page calls), or "stream": `coach.streamText` from
  // this action, with the first sentence read from its `fullStream` as it arrives and no polling.
  args: {
    only: v.optional(v.string()),
    lines: v.optional(v.array(v.string())),
    partial: v.optional(v.union(v.literal("none"), v.literal("same"), v.literal("cut"))),
    send: v.optional(v.union(v.literal("action"), v.literal("mutation"), v.literal("stream"))),
  },
  returns: v.any(),
  handler: async (ctx, { only, lines, partial = "none", send = "action" }): Promise<any> => {
    const turns: Turn1[] = [];
    const set = lines ? [{ name: "custom", lines }] : CONVERSATIONS.filter((c) => !only || c.name === only);
    for (const c of set as typeof CONVERSATIONS) {
      const { userId, threadId } = await ctx.runMutation(internal.inbox.latency.newAccount, { name: c.name, facts: c.facts });
      const voice: string | null = await ctx.runQuery(internal.users.voiceOf, { userId });
      for (const said of c.lines) {
        const clientMsgId = crypto.randomUUID();
        const before = (await ctx.runQuery(internal.inbox.latency.where, { threadId })).n;
        // The end of speech.
        const t0 = Date.now();
        const early = partial === "same" ? said : partial === "cut" ? said.split(" ").slice(0, -1).join(" ") : null;
        // "stream": the partial's draft runs its model call in this action (`coach.streamText` with
        // `draft`), and its first sentence is read from its `fullStream`. The final words'
        // `onInput` commits it when the words match; its stream goes on through the commit.
        let early1: Promise<{ text: string } | null> = Promise.resolve(null);
        if (early && send === "stream") {
          const { options } = await ctx.runMutation(internal.inbox.public.prepareDraftAs, { userId, clientMsgId });
          const d = await coach.streamText(ctx, { threadId, userId }, { ...options, prompt: early, draft: { id: clientMsgId } });
          early1 = firstSentence(d.fullStream);
        } else if (early) await ctx.runMutation(internal.inbox.public.sendPartialAs, { userId, text: early, clientMsgId });
        await sleep(Math.max(0, t0 + FINAL_MS - Date.now()));
        const finalAt = Date.now();
        const final = { userId, text: said, clientMsgId, localTime: "2026-11-16T08:00:00-08:00" };
        // The action runs the draft's model call to its end, so the clock doesn't wait for it:
        // it's awaited once the turn is measured, as a page that called it wouldn't wait either.
        let sending: Promise<unknown>;
        // "stream": the first sentence of the reply's text, as `coach.streamText` hands it over.
        let streamed: Promise<{ text: string } | null> = Promise.resolve(null);
        if (send === "stream" && early && sameWords(early, said)) {
          // The draft this action runs has these words: a plain send keeps it, and its stream is
          // already being read (`early1`).
          sending = ctx.runMutation(internal.inbox.public.sendAs, final).finally(() => settleOrphans(threadId));
          streamed = early1;
        } else if (send === "stream") {
          // Other words (or none earlier): the send's reply replaces the partial's draft, whose
          // stream ends. The reply's options are draftSetup's, as sendFinalFor reads them.
          const options = await ctx.runQuery(internal.inbox.public.draftSetup, { userId, clientId: clientMsgId });
          await ctx.runMutation(internal.inbox.public.makeTurn, { threadId, clientId: clientMsgId });
          const r = await coach.streamText(ctx, { threadId, userId }, { ...options, prompt: said, id: clientMsgId });
          sending = r.finished.finally(() => settleOrphans(threadId));
          streamed = firstSentence(r.fullStream);
        } else sending = send === "action" ? ctx.runAction(internal.inbox.public.sendFinalAs, final) : ctx.runMutation(internal.inbox.public.sendAs, final);
        sending.catch(() => {});
        if (send === "mutation") await sending;
        // Whether the speculative reply was kept: streamed as call -1 and confirmed.
        let kept: boolean | null = null;
        // The first sentence of this turn: call before+1, or a later call if that one only called tools.
        let n = before + 1;
        // No draft started (the thread was busy, or a partial's draft had these words), or its
        // call wrote no sentence (it only called tools): the sentence is polled as on the page.
        let first: { text: string } | null = await streamed;
        let silent = false;
        while (!first && Date.now() - t0 < 60_000) {
          if (early && !kept) kept = await ctx.runQuery(internal.inbox.latency.speculating, { threadId });
          const s = await ctx.runQuery(internal.inbox.speech.sentence, { threadId, n, i: 0 });
          if (s.kind === "ready") first = s;
          else if (s.kind === "end") {
            if (n === before + 1) silent = true;
            n++;
          } else await sleep(20);
        }
        const textMs = first ? Date.now() - t0 : null;
        let firstAudioMs: number | null = null;
        let audioAt: number | null = null;
        if (first) {
          try {
            const res = await speechResponse(ctx, first.text, voice, userId);
            const reader = res.body!.getReader();
            await reader.read();
            audioAt = Date.now();
            firstAudioMs = audioAt - t0;
            await reader.cancel();
          } catch (e) {
            console.warn("speech failed", e);
          }
        }
        // Let the turn finish (its tool follow-ups) before the next line.
        let w = await ctx.runQuery(internal.inbox.latency.where, { threadId });
        await sending;
        while (w.busy && Date.now() - t0 < 60_000) {
          await sleep(300);
          w = await ctx.runQuery(internal.inbox.latency.where, { threadId });
        }
        await sleep(1500);
        w = await ctx.runQuery(internal.inbox.latency.where, { threadId });
        turns.push({
          threadId,
          clientMsgId,
          n,
          speechEndAt: t0,
          finalAt,
          audioAt,
          conversation: c.name,
          said,
          textMs,
          kept,
          firstAudioMs,
          modelCalls: w.n - before,
          silent,
          reply: w.texts.filter((x) => x.n > before).map((x) => x.text).join(" ").slice(0, 120),
        });
      }
    }
    const audio = turns.map((t) => t.firstAudioMs).filter((x): x is number => x !== null).sort((a, b) => a - b);
    const summary = {
      turns: turns.length,
      noAudio: turns.length - audio.length,
      medianFirstAudioMs: audio[Math.floor(audio.length / 2)] ?? null,
      p90FirstAudioMs: audio[Math.min(audio.length - 1, Math.floor(audio.length * 0.9))] ?? null,
      modelCalls: turns.reduce((a, t) => a + t.modelCalls, 0),
      silent: turns.filter((t) => t.silent).length,
      kept: turns.filter((t) => t.kept).length,
      partial,
    };
    return {
      summary,
      turns: turns.map((t) => `${t.firstAudioMs ?? "—"}ms (text ${t.textMs ?? "—"})${t.kept ? " kept" : ""} calls:${t.modelCalls}${t.silent ? " SILENT" : ""} | ${t.said} → ${t.reply}`),
      times: turns.map(({ conversation, said, threadId, clientMsgId, n, speechEndAt, finalAt, audioAt, kept, textMs, firstAudioMs, modelCalls }) => ({ conversation, said, threadId, clientMsgId, n, speechEndAt, finalAt, audioAt, kept, textMs, firstAudioMs, modelCalls })),
    };
  },
});

/** The draft of the newest words' partial transcript became the reply (handlers.ts, rules.ts setTurn). */
export const speculating = internalQuery({
  args: { threadId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { threadId }) => !!(await ctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique())?.kept,
});

/** The newest latency account's thread for `name`, with tool calls, for reading one odd turn. */
export const dump = internalQuery({
  args: { name: v.string() },
  returns: v.any(),
  handler: async (ctx, { name }) => {
    const prefix = `latency-${name.replace(/\W+/g, "-")}-`;
    let user = null;
    for await (const u of ctx.db.query("users").order("desc")) if (u.email?.startsWith(prefix)) { user = u; break; }
    if (!user?.logThreadId) return null;
    const page = await latestMessages(ctx, user.logThreadId, 60);
    return page.page.map((m) => `${m.metadata?.n ?? "-"} ${m.role}: ${(m.parts as any[]).map((p) => (p.type === "text" ? p.text : `[${p.type}${p.toolName ? " " + p.toolName : ""}${p.input ? " " + JSON.stringify(p.input) : ""}${p.output !== undefined ? " → " + JSON.stringify(p.output).slice(0, 80) : ""}]`)).join(" ").slice(0, 220)}`);
  },
});

/** The newest latency account's timers and timer events for `name`, with times. */
export const clocks = internalQuery({
  args: { name: v.string() },
  returns: v.any(),
  handler: async (ctx, { name }) => {
    const prefix = `latency-${name.replace(/\W+/g, "-")}-`;
    let user = null;
    for await (const u of ctx.db.query("users").order("desc")) if (u.email?.startsWith(prefix)) { user = u; break; }
    if (!user) return null;
    const t0 = user._creationTime;
    const timers = await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", user._id)).collect();
    const out: string[] = [];
    for (const t of timers) {
      out.push(`timer ${t._id.slice(-4)} ${t.label} ${t.status} created +${Math.round(t._creationTime - t0)}`);
      for (const e of await ctx.db.query("timerEvents").withIndex("by_timer", (q) => q.eq("timerId", t._id)).collect())
        out.push(`  ${e.kind} "${e.text}" at +${Math.round(e.at - t0)} ${e.status}`);
    }
    const page = await latestMessages(ctx, user.logThreadId!, 60);
    for (const m of page.page) out.push(`msg ${m.metadata?.n ?? "-"} ${m.role}${m.metadata?.record ? "(app)" : ""}: ${textOf(m).slice(0, 50)}`);
    return out;
  },
});

/** The newest latency account's engine log for `name`: each event's type, time and short body. */
export const events = internalQuery({
  args: { name: v.string(), after: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { name, after }) => {
    const prefix = `latency-${name.replace(/\W+/g, "-")}-`;
    let user = null;
    for await (const u of ctx.db.query("users").order("desc")) if (u.email?.startsWith(prefix)) { user = u; break; }
    if (!user?.logThreadId) return null;
    const evs: any[] = await ctx.runQuery(components.agentLog.log.load, { threadId: user.logThreadId as any, from: "start" });
    return evs.slice(after ?? 0).map((e) => `${e.seq} ${e.key ?? ""} ${JSON.stringify(e.body).slice(0, 300)}`);
  },
});

/**
 * For every latency account made after `since`: the three lines from each "Ten seconds." on, as
 * the thread shows them. With a held follow-up the end's line ("Time!") should come second.
 */
export const endOrder = internalQuery({
  args: { since: v.number() },
  returns: v.any(),
  handler: async (ctx, { since }) => {
    const out: string[] = [];
    for await (const u of ctx.db.query("users").order("desc")) {
      if (u._creationTime < since) break;
      if (!u.email?.startsWith("latency-") || !u.logThreadId) continue;
      const page = await latestMessages(ctx, u.logThreadId, 60);
      const lines = page.page.map((m) => `${m.role === "assistant" && m.metadata?.n === undefined ? "app" : m.role}: ${textOf(m).slice(0, 40)}`);
      lines.forEach((l, i) => l === "app: Ten seconds." && out.push(`${u.email!.split("-").slice(1, -1).join(" ")} | ${lines.slice(i, i + 3).join(" | ")}`));
    }
    return out;
  },
});

/** The first spoken sentence of a model call's text as `fullStream` hands it over, or null if it wrote none. */
async function firstSentence(parts: AsyncIterable<StreamPart>): Promise<{ text: string } | null> {
  let text = "";
  for await (const p of parts) {
    if (p.type === "data-lead") continue;
    if (p.type === "text-delta") text += p.text;
    const s = sentences(text, p.type === "text-end")[0];
    if (s) return s;
  }
  return null;
}
