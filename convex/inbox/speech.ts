// The coach's spoken replies. A model call's text is split into sentences, and each is spoken
// as soon as it's complete in the text the engine has saved (`coach.streaming` while the call
// runs, the answer once it's done). Only saved text is spoken, so what the user hears is
// always in the model's context: if they talk over it, `coach.truncate` keeps exactly what was
// said up to there (inbox/public.ts, interrupt).
//
// The page asks for sentence i of model call n before it exists (http.ts, /speech); the
// endpoint polls `sentence` until it does, then streams its audio.

import { v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import { coach } from "./coach";
import { latestCallN } from "./thread";

/**
 * Where a spoken sentence ends in `text`, or -1. A sentence is at least 12 characters, so "OK."
 * or "Mr." doesn't become a clip of its own. The reply's first words are what the user waits
 * for, so a long first sentence goes out at its first clause break.
 */
export function sentenceEnd(text: string, first: boolean): number {
  const re = /[.!?]["”')\]]*\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) if (m.index >= 11) return m.index + m[0].length;
  if (first) {
    const clause = /[,;:—–]\s+/g;
    while ((m = clause.exec(text))) if (m.index >= 12) return m.index + m[0].length;
  }
  return -1;
}

/** The sentences in `text`, with where each starts. `final`: the text is all there is, so the rest is a sentence too. */
export function sentences(text: string, final: boolean): Array<{ start: number; text: string }> {
  const out: Array<{ start: number; text: string }> = [];
  let at = 0;
  for (;;) {
    const rest = text.slice(at);
    let end = sentenceEnd(rest, out.length === 0);
    if (end <= 0) {
      if (!final || !rest.trim()) break;
      end = rest.length;
    }
    const s = rest.slice(0, end);
    if (s.trim()) out.push({ start: at + (s.length - s.trimStart().length), text: s.trim() });
    at += end;
  }
  return out;
}


/**
 * Sentence `i` of model call `n` on the thread: `ready` with its text and where it starts in the
 * answer, `wait` while the call is still writing (or hasn't started), `end` when the call is
 * over and has no sentence `i`. The speaker polls this while a call streams (http.ts, /speech),
 * so it reads call `n`'s text, live or logged, in one component call (`coach.readReply`).
 */
export const sentence = internalQuery({
  args: { threadId: v.string(), n: v.number(), i: v.number() },
  returns: v.union(
    v.object({ kind: v.literal("ready"), text: v.string(), start: v.number() }),
    v.object({ kind: v.literal("wait") }),
    v.object({ kind: v.literal("end") }),
    // /talk is speaking this call (talk.ts, `claim`): the page plays it from there.
    v.object({ kind: v.literal("talk") }),
  ),
  handler: async (ctx, { threadId, n, i }) => {
    const t = await coach.readReply(ctx, { threadId, n });
    if (t) {
      // `textEnded`: the text ends a text part (a tool call or the end follows), so its last
      // sentence is whole even without a full stop. A call that stopped running is all there is.
      const s = sentences(t.text, t.textEnded || !t.running)[i];
      // A sentence /speech would make: unless /talk speaks this call (talk.ts, claimOf).
      if (s) {
        const c = await claimOf(ctx, threadId, n);
        if (c === "talk") return { kind: "talk" as const };
        if (c === "wait") return { kind: "wait" as const };
      }
      return s ? { kind: "ready" as const, ...s } : !t.running ? { kind: "end" as const } : { kind: "wait" as const };
    }
    // No text for call `n`: it hasn't started, or it ended with nothing to say (it failed, or
    // stop ended it before it wrote anything) and a later call has started.
    const latest = await latestCallN(ctx, threadId);
    return latest !== null && latest > n ? { kind: "end" as const } : { kind: "wait" as const };
  },
});

/** How long a /talk claim stands (talkClaims). A pending one ends sooner: /talk died before it said. */
const CLAIM_MS = 3 * 60_000;
const PENDING_MS = 30_000;

/**
 * /talk (talk.ts) speaks the reply of the draft under `clientId`, with no `n`: it's still a
 * draft. Written before the draft starts, so no text of its call can be saved before the claim
 * exists. Old claims of the thread are removed here.
 */
export const claim = internalMutation({
  args: { threadId: v.string(), clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId, clientId }) => {
    const now = Date.now();
    await ctx.db.insert("talkClaims", { threadId, clientId, at: now });
    const old = await ctx.db
      .query("talkClaims")
      .withIndex("by_thread", (q) => q.eq("threadId", threadId).lt("at", now - CLAIM_MS))
      .take(20);
    for (const c of old) await ctx.db.delete(c._id);
    return null;
  },
});

/** The draft under `clientId` became model call `n`, or (null) it ended without being committed. */
export const settleClaim = internalMutation({
  args: { clientId: v.string(), n: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { clientId, n }) => {
    const c = await ctx.db
      .query("talkClaims")
      .withIndex("by_client", (q) => q.eq("clientId", clientId))
      .unique();
    if (c && c.n === undefined && !c.done) await ctx.db.patch(c._id, n === null ? { done: true } : { n });
    return null;
  },
});

/**
 * What /talk's claims say about call `n` of the thread: `talk` when /talk speaks it, `wait` while
 * a draft's claim has no call yet (its commit can make it call `n`), `free` otherwise.
 */
async function claimOf(ctx: QueryCtx, threadId: string, n: number): Promise<"talk" | "wait" | "free"> {
  const now = Date.now();
  const rows = await ctx.db
    .query("talkClaims")
    .withIndex("by_thread", (q) => q.eq("threadId", threadId).gt("at", now - CLAIM_MS))
    .collect();
  if (rows.some((c) => c.n === n)) return "talk";
  if (rows.some((c) => c.n === undefined && !c.done && c.at > now - PENDING_MS)) return "wait";
  return "free";
}
