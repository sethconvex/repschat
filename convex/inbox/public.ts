// The app's way into the coach's thread (convex/inbox/coach.ts). Every input is an inbox item:
// words go through `coach.send`, words still being said through `coach.send` with
// `partial: true`, and talking over the coach through `coach.stop`. The page reads the thread through `messages` (one page at a time) and
// `streaming` (the text of the model call in flight), with useThread from
// @convex-dev/agent/log/react.

import { vPageSpec, type ReplyOptions } from "@convex-dev/agent/log";
import { ConvexError, v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "../_generated/server";
import { picturesAllowed } from "../device";
import { outOfCreditToday, requireUserId } from "../users";
import { coach, TOOLS } from "./coach";
import { activeRun } from "../routineRun";
import { settleOrphans } from "./model";
import { draftOptions, draftOptionsRead, writeTurn, type SendInput } from "./rules";

/** The user's thread, made on first use. */
export async function threadOf(ctx: MutationCtx, userId: Id<"users">): Promise<string> {
  const user = await ctx.db.get(userId);
  if (!user) throw new Error("no such user");
  if (user.logThreadId) return user.logThreadId;
  const threadId = await coach.createThread(ctx, { userId });
  await ctx.db.patch(userId, { logThreadId: threadId });
  return threadId;
}

// `drafted`: see SendInput (rules.ts).
const vSend = { text: v.string(), clientMsgId: v.string(), localTime: v.optional(v.string()), drafted: v.optional(v.boolean()) };

/**
 * Words the user said or typed. A second send with the same `clientMsgId` (a retried
 * mutation, a double tap) adds nothing: the inbox key is `u:<clientMsgId>`. `input` lets the
 * engine's `beforeSend` (rules.ts) set the time zone and start a draft with the words, in this
 * same transaction.
 */
export async function sendFor(ctx: MutationCtx, userId: Id<"users">, a: { text: string; clientMsgId: string; localTime?: string; drafted?: boolean }) {
  const began = Date.now();
  const threadId = await threadOf(ctx, userId);
  const r = await coach.send(ctx, threadId, a.text, { id: a.clientMsgId, input: { ...sendInput(userId, a.localTime), ...(a.drafted ? { drafted: true } : {}) } });
  // For the latency breakdown: when the words' transaction ran and how long it took. A late start
  // with a short run means it was retried (a write conflict).
  console.log(JSON.stringify({ event: "sendTx", clientId: a.clientMsgId, began, ms: Date.now() - began }));
  return r;
}

const sendInput = (userId: Id<"users">, localTime?: string): SendInput => ({ userId, ...(localTime ? { localTime } : {}) });

export const send = mutation({
  args: vSend,
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, a) => await sendFor(ctx, await requireUserId(ctx), a),
});

/** `send` for a given user: tests, the latency run (inbox/latency.ts) and the CLI. */
export const sendAs = internalMutation({
  args: { userId: v.id("users"), ...vSend },
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, { userId, ...a }) => await sendFor(ctx, userId, a),
});

/**
 * `sendAs` from an action, with the draft's model request sent from this action
 * (`coach.send` from an action, engine build 267d392c): no scheduled function stands between the words
 * and the request. The draft's model call runs here, not in coach.ts's `callModel`, so this waits
 * for it (`finished`) and for the cost settlements it started (model.ts, settleOrphans).
 */
export const sendFinalAs = internalAction({
  args: { userId: v.id("users"), ...vSend },
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, { userId, ...a }): Promise<{ sent: boolean }> => await sendFinalFor(ctx, userId, a),
});

export async function sendFinalFor(ctx: ActionCtx, userId: Id<"users">, { text, clientMsgId, localTime }: { text: string; clientMsgId: string; localTime?: string }) {
  // The draft's options are read here, beside the thread, so `send` sends the request as soon as
  // it has read the thread (engine build 344a61c7). `beforeSend` still makes the words the turn's.
  const asked = Date.now();
  const threadId = await ctx.runQuery(internal.inbox.public.threadFor, { userId });
  // A new account's first words: the thread is made by `send`'s mutation.
  if (!threadId) return await ctx.runMutation(internal.inbox.public.sendAs, { userId, text, clientMsgId, ...(localTime ? { localTime } : {}) });
  try {
    // `parts: false`: the reply's text is read by the speaker (speech.ts), not here.
    // The draft's options are read while the engine reads the thread, and the request goes out
    // beside `send`'s mutation (engine build ed846b9c). `beforeSend` still makes the words the turn's.
    const options = timedOptions(ctx, userId, clientMsgId, "sendFinal", asked);
    const r = await coach.send(ctx, threadId, text, { id: clientMsgId, input: sendInput(userId, localTime), parts: false, options });
    await r.finished;
    return { sent: r.sent };
  } finally {
    await settleOrphans(threadId);
  }
}

/**
 * The page's words when no draft of theirs runs (web/src/talk.ts, sendWords): `sendFinalAs` for
 * the signed-in user. The reply's request goes out from this action, so no `advance` or
 * workpool hop stands in front of it. The page doesn't wait on it to show anything.
 */
export const sendFinal = action({
  args: vSend,
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, a): Promise<{ sent: boolean }> => {
    const userId = await ctx.runQuery(internal.users.currentId, {});
    if (!userId) throw new ConvexError("Not signed in");
    return await sendFinalFor(ctx, userId, a);
  },
});

/**
 * A draft of partial words, started by the transcription call (hear.ts, `judge.start`) as soon
 * as it has them, with the model request sent from this action (`coach.startDraft`). Production
 * started its held reply there too: it saves the words' round trip to the page and back, and the
 * `advance` and workpool hop of `sendPartial`. The final words under `clientMsgId` commit it
 * (handlers.ts, `on`); other words drop it.
 */
export const draftAs = internalAction({
  // `threadId` and `options`: read by the caller already (hear.ts, while the audio was
  // transcribed). `scheduledAt`: when the caller scheduled this, to log the scheduler's hop.
  args: { userId: v.id("users"), text: v.string(), clientMsgId: v.string(), threadId: v.optional(v.string()), options: v.optional(v.any()), scheduledAt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { userId, text, clientMsgId, threadId: given, options: read, scheduledAt }) => {
    const asked = Date.now();
    if (scheduledAt !== undefined) console.log(JSON.stringify({ event: "turnSetup", path: "draftAs", clientId: clientMsgId, hopMs: asked - scheduledAt, at: asked }));
    // `writeTurn` (makeTurn) makes these words the turn's, for the race's pick (model.ts,
    // savePick) about 100 ms after the request. The engine sends the request beside the mutation
    // that writes the draft's row (engine build ed846b9c).
    if (given && read) {
      try {
        const turn = ctx.runMutation(internal.inbox.public.makeTurn, { threadId: given, clientId: clientMsgId });
        const d = await coach.startDraft(ctx, given, { ...read, key: clientMsgId, user: text });
        await turn;
        await d.finished;
      } finally {
        await settleOrphans(given);
      }
      return null;
    }
    const known = await ctx.runQuery(internal.inbox.public.threadFor, { userId });
    // The draft's options are read while the engine reads the thread (`options`), and the request
    // goes out beside the mutation that writes the draft's row (engine build ed846b9c). A new
    // account has no thread yet: prepareDraftAs makes one, with the options.
    const made = known ? null : await ctx.runMutation(internal.inbox.public.prepareDraftAs, { userId, clientMsgId });
    const threadId = known ?? made!.threadId;
    const options = made ? Promise.resolve(made.options) : timedOptions(ctx, userId, clientMsgId, "draftAs", asked);
    try {
      // `writeTurn` makes these words the turn's, for the race's pick (model.ts, savePick) about
      // 100 ms after the request; prepareDraftAs did it already for a new account.
      const turn = made ? null : ctx.runMutation(internal.inbox.public.makeTurn, { threadId, clientId: clientMsgId });
      const d = await coach.startDraft(ctx, threadId, { key: clientMsgId, user: text, options });
      await turn;
      await d.finished;
    } finally {
      await settleOrphans(threadId);
    }
    return null;
  },
});

/**
 * The options of a draft answering words `clientId`, read without a write. The caller makes the
 * words the turn's: `makeTurn`, or `beforeSend` for final words.
 */
export const draftSetup = internalQuery({
  args: { userId: v.id("users"), clientId: v.string() },
  returns: v.any(),
  handler: async (ctx, { userId, clientId }) => {
    const [user, run] = await Promise.all([ctx.db.get(userId), activeRun(ctx, userId)]);
    if (!user) throw new Error("no such user");
    return await draftOptionsRead(ctx, user, !!run, clientId, Object.keys(TOOLS));
  },
});

/**
 * `draftSetup`, logged when it returns (`turnSetup`, ms after `asked`), for the latency
 * breakdown beside modelTiming's request time.
 */
function timedOptions(ctx: ActionCtx, userId: Id<"users">, clientId: string, path: string, asked: number): Promise<ReplyOptions> {
  return ctx.runQuery(internal.inbox.public.draftSetup, { userId, clientId }).then((o) => {
    console.log(JSON.stringify({ event: "turnSetup", path, clientId, readMs: Date.now() - asked, at: Date.now() }));
    return o;
  });
}

/** Makes words `clientId` the thread's turn (rules.ts, writeTurn), for draftAs. */
export const makeTurn = internalMutation({
  args: { threadId: v.string(), clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { threadId, clientId }) => {
    await writeTurn(ctx, threadId, { clientId });
    return null;
  },
});

/**
 * The thread and the draft options for partial words under `clientMsgId`, for a caller that
 * starts the draft itself with `coach.startDraft` (engine build 344a9137), which runs no app
 * code before the draft.
 */
export const prepareDraftAs = internalMutation({
  args: { userId: v.id("users"), clientMsgId: v.string() },
  returns: v.any(),
  handler: async (ctx, { userId, clientMsgId }) => {
    const [user, run] = await Promise.all([ctx.db.get(userId), activeRun(ctx, userId)]);
    if (!user) throw new Error("no such user");
    const threadId = await threadOf(ctx, userId);
    return { threadId, options: await draftOptions(ctx, threadId, user, !!run, clientMsgId, Object.keys(TOOLS)) };
  },
});

/**
 * Words the user is still saying, at a pause (web/src/talk.ts, onDraft), under the id the final
 * words will have. `on` drafts a reply to them (handlers.ts, `partial`) and commits it when the
 * final words match. Never saved in the thread. The key makes a repeat of the same words one item.
 */
const sendPartialFor = async (ctx: MutationCtx, userId: Id<"users">, text: string, clientMsgId: string) =>
  await coach.send(ctx, await threadOf(ctx, userId), { event: "partial", id: clientMsgId, text }, { key: `partial:${clientMsgId}:${text}` });

export const sendPartial = mutation({
  args: { text: v.string(), clientMsgId: v.string() },
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, { text, clientMsgId }) => await sendPartialFor(ctx, await requireUserId(ctx), text, clientMsgId),
});

export const sendPartialAs = internalMutation({
  args: { userId: v.id("users"), text: v.string(), clientMsgId: v.string() },
  returns: v.object({ sent: v.boolean() }),
  handler: async (ctx, { userId, text, clientMsgId }) => await sendPartialFor(ctx, userId, text, clientMsgId),
});

/**
 * They talked over the coach, or pressed stop. `heard`: how many characters of the answer
 * being spoken they heard; without it the engine cuts at the playback position the page
 * reported (`played`). The next prompt keeps only what was said, and drafts are dropped.
 */
export async function interruptFor(ctx: MutationCtx, userId: Id<"users">, heard?: number, n?: number) {
  const threadId = await threadOf(ctx, userId);
  // `n`: the call `heard` was measured on. The engine cuts at `heard` only if that call is still
  // the one in flight when it drains the stop; a later call is cut at 0 (legacy.ts, heardChars).
  await coach.stop(ctx, { threadId, ...(heard !== undefined ? { heard: Math.max(0, Math.round(heard)) } : {}), ...(n !== undefined ? { n } : {}) });
  return null;
}

export const interrupt = mutation({
  args: { heard: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { heard }) => interruptFor(ctx, await requireUserId(ctx), heard),
});

export const interruptAs = internalMutation({
  args: { userId: v.id("users"), heard: v.optional(v.number()), n: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { userId, heard, n }) => interruptFor(ctx, userId, heard, n),
});

/**
 * A sentence of the reply started playing at character `chars` of the answer
 * (web/src/talk.ts). handlers.ts reads it as `thread.heard`: once the coach is audible, new words
 * wait for its answer instead of restarting it, and "Starting." isn't said over it.
 */
export const played = mutation({
  args: { chars: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { chars }) => {
    const threadId = (await ctx.db.get(await requireUserId(ctx)))?.logThreadId;
    return threadId ? await coach.reportHeard(ctx, { threadId, chars: Math.max(0, Math.round(chars)) }) : false;
  },
});

/** The signed-in user's thread, or null before they've said anything. */
export const myThread = query({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx) => (await ctx.db.get(await requireUserId(ctx)))?.logThreadId ?? null,
});

/** `threadId` must be the signed-in user's own: the engine does no authorization of its own. */
async function own(ctx: QueryCtx, threadId: string) {
  const u = await ctx.db.get(await requireUserId(ctx));
  if (u?.logThreadId !== threadId) throw new Error("Not your thread");
}

// useThread (@convex-dev/agent/log/react) passes the thread's id to both queries.
export const messages = query({
  args: { threadId: v.string(), page: v.optional(vPageSpec) },
  handler: async (ctx, { threadId, page }) => {
    await own(ctx, threadId);
    return await coach.messages(ctx, { threadId, ...(page ? { page } : {}) });
  },
});

export const streaming = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    await own(ctx, threadId);
    return await coach.streaming(ctx, { threadId });
  },
});

/** The thread's id for the signed-in user, for the speech endpoint (http.ts, /speech). */
export const threadFor = internalQuery({
  args: { userId: v.id("users") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { userId }) => (await ctx.db.get(userId))?.logThreadId ?? null,
});

/** The send buttons and routine cards under the replies to these tool calls (inbox/tools.ts). */
export const extras = query({
  args: { toolCallIds: v.array(v.string()) },
  handler: async (ctx, { toolCallIds }) => {
    const userId = await requireUserId(ctx);
    const shares: Record<string, { url: string; label: string }> = {};
    const cards: Record<string, Id<"routines">[]> = {};
    for (const id of toolCallIds.slice(0, 100)) {
      const s = await ctx.db.query("callShares").withIndex("by_toolCall", (q) => q.eq("toolCallId", id)).first();
      if (s) shares[id] = { url: s.url, label: s.label };
      const c = await ctx.db.query("callCards").withIndex("by_toolCall", (q) => q.eq("toolCallId", id)).first();
      if (c) cards[id] = c.routineIds;
    }
    const routines = await Promise.all([...new Set(Object.values(cards).flat())].map((id) => ctx.db.get(id)));
    return { shares, cards, routines: routines.filter((r) => r && r.userId === userId) };
  },
});

/** The last few lines of the conversation, for Jev's "finished speaking?" (agent.ts, heardAll). */
export const recentLines = internalQuery({
  args: { userId: v.id("users") },
  returns: v.array(v.string()),
  handler: async (ctx, { userId }) => {
    const threadId = (await ctx.db.get(userId))?.logThreadId;
    if (!threadId) return [];
    const page = await coach.messages(ctx, { threadId, page: { numItems: 8 } });
    return page.messages
      .map((m) => ({ role: m.role, text: m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim() }))
      .filter((m) => m.text && m.role !== "system")
      .slice(-6)
      .map((m) => `${m.role === "user" ? "user" : "coach"}: ${m.text.slice(0, 300)}`);
  },
});

/**
 * Run by `advance` before each model call, in its transaction: no call once the budget has
 * refused one of the user's calls today (users.ts, outOfCreditToday), so a refused turn isn't
 * tried again. metered() (budget.ts) reserves and charges the call itself.
 */
export const beforeModelCall = internalMutation({
  args: { threadId: v.string(), userId: v.optional(v.string()), n: v.number() },
  returns: v.object({ allow: v.boolean(), reason: v.optional(v.string()) }),
  handler: async (ctx, { userId }) => {
    if (!userId) return { allow: true };
    const user = await ctx.db.get(userId as Id<"users">);
    if (user && (await outOfCreditToday(ctx, user))) return { allow: false, reason: "Out of AI credit for today." };
    return { allow: true };
  },
});
