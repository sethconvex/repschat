// Old iPhone builds on the new engine. Builds up to 1.0 talk to the coach through
// `agent:talk`, `conversation:commitDraft`/`dropDraft`/`wasSaved`/`say`, read the chat from
// `training:recentMessages` (the `messages` table), and fetch each sentence's audio from
// `/speech?c=<clientId>&i=<n>` or `?m=<messageId>&i=<n>`. The engine keeps the conversation in
// its own thread (inbox/coach.ts), so this file sends those builds' words to it and copies each
// of their turns back into `messages` in the shape they read: the user's line with its
// `clientId`, and one coach row per turn whose `parts` are the turn's sentences, `streaming`
// until the turn is over. `/speech` (http.ts) serves sentence n of the same list, so the part a
// build plays and the audio it fetches for it always match (`turnSentences`).
//
// The copies carry `legacy: true`; the web app reads the thread itself and leaves them out
// (training.ts, recentMessages with `hideLegacy`).

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { coach } from "./inbox/coach";
import { sendFor, sendFinalFor } from "./inbox/public";
import { isWords, latestMessages, toolParts } from "./inbox/thread";

/**
 * The sentences of `text`, split so that more text never moves a split already made. Old builds
 * play part i as soon as /speech has it and then ask for part i + 1, so a part that grew after
 * it was played would be lost. `sentences` (inbox/speech.ts) ends a long first sentence at a
 * comma only while no full stop has arrived; here the first part ends at whichever comes first,
 * a full stop or a comma at least 12 characters in, which more text can't change.
 */
export function stableSentences(text: string, final: boolean): string[] {
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const rest = text.slice(at);
    let end = -1;
    const stop = /[.!?]["”')\]]*\s+/g;
    let m: RegExpExecArray | null;
    while ((m = stop.exec(rest))) if (m.index >= 11) { end = m.index + m[0].length; break; }
    if (out.length === 0 && at === 0) {
      const clause = /[,;:—–]\s+/g;
      while ((m = clause.exec(rest))) if (m.index >= 12) { if (end < 0 || m.index + m[0].length < end) end = m.index + m[0].length; break; }
    }
    if (end <= 0) {
      if (final && rest.trim()) out.push(rest.trim());
      return out;
    }
    if (rest.slice(0, end).trim()) out.push(rest.slice(0, end).trim());
    at += end;
  }
}

/** How long a turn's copy follows the thread before giving up. */
const MIRROR_MS = 120_000;
const BUSY = new Set(["thinking", "running"]);
const FAILED = new Set(["failed", "refused", "limit"]);
const FAILED_LINE = "Sorry, I couldn't answer that just now. Try again in a bit.";

/**
 * The sentences of the coach's reply to the old build's words under `clientId`: every model
 * call from the first after those words up to the next words of theirs, in order, split as
 * /speech splits them (inbox/speech.ts, `sentences`). `done`: no more will come. Before the
 * words are in the thread (a draft not yet committed), the draft's own text under that key.
 */
export async function turnSentences(ctx: QueryCtx, threadId: string, clientId: string): Promise<Turn> {
  const page = await latestMessages(ctx, threadId, 60);
  const msgs = page.page;
  const ui = msgs.findIndex((m) => isWords(m) && m.id === `u:${clientId}`);
  if (ui < 0) {
    const d = await coach.readReply(ctx, { threadId, draftId: clientId });
    return { found: false, parts: d ? stableSentences(d.text, d.textEnded || !d.running) : [], done: false, shows: [], toolCallIds: [] };
  }
  const nOf = (from: number, to: number) =>
    msgs.slice(from, to).flatMap((m) => (m.role === "assistant" && m.metadata?.n !== undefined && !m.metadata.record ? [m.metadata.n] : []));
  const before = nOf(0, ui);
  // A handle's outcome is a user record (handles.ts, postHandleOutcome): the coach's answer to
  // it belongs to the turn, as the old engine's delivery did.
  const nextUser = msgs.findIndex((m, i) => i > ui && isWords(m));
  const mine = nOf(ui + 1, nextUser < 0 ? msgs.length : nextUser);
  // The calls before their words end at `base`; theirs run from base + 1 to the call before the
  // next user words (`last`), or on while the thread is busy.
  let base = before.length ? Math.max(...before) : mine.length ? Math.min(...mine) - 1 : -1;
  if (!before.length && !mine.length) {
    const latest = await coach.readReply(ctx, { threadId });
    if (latest && !page.isDone) base = latest.running ? latest.n - 1 : latest.n;
  }
  const last = nextUser < 0 ? null : mine.length ? Math.max(...mine) : base;
  const parts: string[] = [];
  let writing = false;
  for (let n = base + 1; last === null || n <= last; n++) {
    const t = await coach.readReply(ctx, { threadId, n });
    if (!t) break;
    // The old engine's `done` (the text part ended) is `textEnded`; its `logged` and `ended`
    // (the call is over) are `!running`.
    parts.push(...stableSentences(t.text, t.textEnded || !t.running));
    if (t.running) {
      writing = true;
      break;
    }
  }
  const pending = msgs[ui]?.metadata?.pending ?? false;
  const done = !writing && !pending && (nextUser >= 0 || !BUSY.has(page.status ?? "idle"));
  // The model call failed or the budget refused it: old builds have no other way to say so, and
  // would otherwise wait in silence. The line goes into `parts`, so /speech says it too.
  if (done && !parts.length && nextUser < 0 && FAILED.has(page.status ?? "")) parts.push(FAILED_LINE);
  // The reply's tool calls: howTo's exercise is a picture under the reply, and a share or
  // routine card is found by its call (inbox/tools.ts, callShares and callCards).
  const calls = msgs.slice(ui + 1, nextUser < 0 ? msgs.length : nextUser).flatMap((m) => (m.role === "assistant" ? toolParts(m) : []));
  const shows = calls.flatMap((p) => (p.toolName === "howTo" && typeof (p.input as { exercise?: unknown })?.exercise === "string" ? [(p.input as { exercise: string }).exercise] : []));
  return { found: true, parts, done, shows, toolCallIds: calls.map((p) => p.toolCallId) };
}

type Turn = { found: boolean; parts: string[]; done: boolean; shows: string[]; toolCallIds: string[] };
const vTurn = v.object({ found: v.boolean(), parts: v.array(v.string()), done: v.boolean(), shows: v.array(v.string()), toolCallIds: v.array(v.string()) });

export const turn = internalQuery({
  args: { userId: v.id("users"), clientId: v.string() },
  returns: vTurn,
  handler: async (ctx, { userId, clientId }) => {
    const threadId = (await ctx.db.get(userId))?.logThreadId;
    if (!threadId) return { found: false, parts: [], done: false, shows: [], toolCallIds: [] };
    return await turnSentences(ctx, threadId, clientId);
  },
});

/** The client ID an old build's `/speech?m=` means: the words a copied reply answers. */
export const clientOfReply = internalQuery({
  args: { userId: v.id("users"), messageId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { userId, messageId }) => {
    const id = ctx.db.normalizeId("messages", messageId);
    const reply = id ? await ctx.db.get(id) : null;
    if (!reply || reply.userId !== userId || !reply.replyTo) return null;
    return (await ctx.db.get(reply.replyTo))?.clientId ?? null;
  },
});

/** The user's line, as the old build shows it. Once per client ID. */
async function saveLine(ctx: MutationCtx, userId: Id<"users">, text: string, clientId: string): Promise<Id<"messages">> {
  const recent = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(30);
  const had = recent.find((m) => m.role === "user" && m.clientId === clientId);
  if (had) return had._id;
  return await ctx.db.insert("messages", { userId, role: "user", text, clientId, legacy: true, at: Date.now() });
}

export const saveLineAs = internalMutation({
  args: { userId: v.id("users"), text: v.string(), clientId: v.string() },
  returns: v.id("messages"),
  handler: async (ctx, { userId, text, clientId }) => await saveLine(ctx, userId, text, clientId),
});

/** The copy of the coach's reply to `lineId`, made or brought up to date. */
export const writeReply = internalMutation({
  args: { userId: v.id("users"), lineId: v.id("messages"), turn: vTurn },
  returns: v.null(),
  handler: async (ctx, { userId, lineId, turn: { parts, done, shows, toolCallIds } }) => {
    const row = await ctx.db.query("messages").withIndex("by_replyTo", (q) => q.eq("replyTo", lineId)).first();
    let share: { url: string; label: string } | undefined;
    const routines: Id<"routines">[] = [];
    for (const id of toolCallIds.slice(0, 50)) {
      const sh = await ctx.db.query("callShares").withIndex("by_toolCall", (q) => q.eq("toolCallId", id)).first();
      if (sh && !share) share = { url: sh.url, label: sh.label };
      const c = await ctx.db.query("callCards").withIndex("by_toolCall", (q) => q.eq("toolCallId", id)).first();
      for (const r of c?.routineIds ?? []) if (!routines.includes(r)) routines.push(r);
    }
    const fields = {
      text: parts.join(" "),
      parts: parts.map((text) => ({ text, ready: true })),
      streaming: !done,
      ...(shows.length ? { shows } : {}),
      ...(share ? { share } : {}),
      ...(routines.length ? { routines } : {}),
    };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("messages", { userId, role: "coach", replyTo: lineId, legacy: true, at: Date.now(), ...fields });
    return null;
  },
});

/** Follow the turn for `clientId` and keep its copy current until it's over. */
async function mirror(ctx: ActionCtx, userId: Id<"users">, clientId: string, lineId: Id<"messages">) {
  const start = Date.now();
  let shown = "";
  for (;;) {
    const t = await ctx.runQuery(internal.legacy.turn, { userId, clientId });
    const over = Date.now() - start > MIRROR_MS;
    const key = `${t.parts.length}/${t.toolCallIds.length}`;
    if (t.found && (key !== shown || t.done || over)) {
      await ctx.runMutation(internal.legacy.writeReply, { userId, lineId, turn: { ...t, done: t.done || over } });
      shown = key;
    }
    if ((t.found && t.done) || over) return;
    await new Promise((r) => setTimeout(r, 80));
  }
}

export const mirrorAs = internalAction({
  args: { userId: v.id("users"), clientId: v.string(), lineId: v.id("messages") },
  returns: v.null(),
  handler: async (ctx, { userId, clientId, lineId }) => {
    await mirror(ctx, userId, clientId, lineId);
    return null;
  },
});

/**
 * `heardParts`: they talked over the last reply after hearing that many of its sentences. The
 * engine keeps the answer up to where they stopped hearing it (`coach.truncate` with `at`, in
 * characters of the call in flight).
 *
 * This query finds where those sentences end in the reply in flight, and that call's number, or
 * null with no reply in flight. `talkFor` runs it outside the mutation that stops the reply (`inbox.public.interruptAs`):
 * `coach.readReply` reads the reply's chunks, which the model call inserts into at every clause
 * end, and inside the mutation each insert made the stop conflict and retry until it failed. The
 * sentences already heard don't change, so reading them a moment before the stop loses nothing.
 */
export const heardChars = internalQuery({
  args: { userId: v.id("users"), heardParts: v.number() },
  returns: v.union(v.object({ heard: v.number(), n: v.number() }), v.null()),
  handler: async (ctx, { userId, heardParts }) => {
    const threadId = (await ctx.db.get(userId))?.logThreadId;
    if (!threadId) return null;
    const t = await coach.readReply(ctx, { threadId });
    if (!t) return null;
    let heard = 0;
    for (const part of stableSentences(t.text, false).slice(0, heardParts)) heard = t.text.indexOf(part, heard) + part.length;
    // `n` goes with the stop, so a call that started since this read isn't cut at this offset.
    return { heard, n: t.n };
  },
});

export const vTalk = {
  text: v.string(),
  clientId: v.string(),
  speak: v.optional(v.boolean()),
  localTime: v.optional(v.string()),
  audio: v.optional(v.literal("phone")),
  draft: v.optional(v.boolean()),
  heardParts: v.optional(v.union(v.number(), v.int64())),
};

/** `agent:talk` from an old build: a draft, or words sent now and followed to the end of their turn. */
export async function talkFor(
  ctx: ActionCtx,
  userId: Id<"users">,
  a: { text: string; clientId: string; localTime?: string; draft?: boolean; heardParts?: number | bigint },
) {
  if (a.heardParts !== undefined) {
    const at = await ctx.runQuery(internal.legacy.heardChars, { userId, heardParts: Number(a.heardParts) });
    await ctx.runMutation(internal.inbox.public.interruptAs, { userId, ...(at ?? {}) });
  }
  if (a.draft) {
    await ctx.runMutation(internal.legacy.holdDraft, { userId, clientId: a.clientId, text: a.text });
    await ctx.runAction(internal.inbox.public.draftAs, { userId, text: a.text, clientMsgId: a.clientId });
    return true;
  }
  const lineId = await ctx.runMutation(internal.legacy.saveLineAs, { userId, text: a.text, clientId: a.clientId });
  const following = mirror(ctx, userId, a.clientId, lineId);
  await sendFinalFor(ctx, userId, { text: a.text, clientMsgId: a.clientId, ...(a.localTime ? { localTime: a.localTime } : {}) });
  await following;
  return true;
}

/** An old build's draft: its words, for `commitDraft`, which gets only the client ID. */
export const holdDraft = internalMutation({
  args: { userId: v.id("users"), clientId: v.string(), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, clientId, text }) => {
    // `dropDraft` can arrive first (dropFor leaves a dropped row then): the draft stays dropped.
    const had = await ctx.db.query("legacyDrafts").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
    if (had) return null;
    await ctx.db.insert("legacyDrafts", { userId, clientId, text, at: Date.now() });
    const old = await ctx.db.query("legacyDrafts").withIndex("by_user_at", (q) => q.eq("userId", userId).lt("at", Date.now() - 10 * 60_000)).take(20);
    for (const d of old) await ctx.db.delete(d._id);
    return null;
  },
});

/**
 * `conversation:commitDraft`: the draft under `clientId` is what they said. Its words become the
 * turn's (`sendFor` with `drafted`, as the web app commits a draft), and its reply is copied.
 * "skipped" when there's no such draft: the build then sends the words as new.
 */
export async function commitFor(ctx: MutationCtx, userId: Id<"users">, clientId: string): Promise<"committed" | "skipped"> {
  const d = await ctx.db.query("legacyDrafts").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
  if (!d || d.userId !== userId || d.dropped) return "skipped";
  await ctx.db.delete(d._id);
  const lineId = await saveLine(ctx, userId, d.text, clientId);
  await sendFor(ctx, userId, { text: d.text, clientMsgId: clientId, drafted: true });
  await ctx.scheduler.runAfter(0, internal.legacy.mirrorAs, { userId, clientId, lineId });
  return "committed";
}

/** `conversation:dropDraft`: they kept talking. The engine drops a draft once other words arrive. */
export async function dropFor(ctx: MutationCtx, userId: Id<"users">, clientId: string) {
  const d = await ctx.db.query("legacyDrafts").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
  if (d && d.userId === userId) await ctx.db.patch(d._id, { dropped: true });
  else if (!d) await ctx.db.insert("legacyDrafts", { userId, clientId, text: "", dropped: true, at: Date.now() });
  return null;
}

/** `conversation:wasSaved`: the words under `clientId` reached the chat. */
export async function wasSavedFor(ctx: QueryCtx, userId: Id<"users">, clientId: string) {
  const recent = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(20);
  return recent.some((m) => m.role === "user" && m.clientId === clientId);
}

/** `conversation:say` from builds older than drafts: the line now, the turn sent and copied after. */
export async function sayFor(ctx: MutationCtx, userId: Id<"users">, a: { text: string; clientId?: string; localTime?: string }) {
  const clientId = a.clientId ?? crypto.randomUUID();
  const lineId = await saveLine(ctx, userId, a.text, clientId);
  await ctx.scheduler.runAfter(0, internal.legacy.sendAndMirror, { userId, text: a.text, clientId, ...(a.localTime ? { localTime: a.localTime } : {}) });
  return lineId;
}

export const sendAndMirror = internalAction({
  args: { userId: v.id("users"), text: v.string(), clientId: v.string(), localTime: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { userId, ...a }) => {
    await talkFor(ctx, userId, a);
    return null;
  },
});
