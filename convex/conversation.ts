// Talking to the coach. `say` is a mutation: it saves what the user said (to the transcript
// and the user's agent thread) and either starts a durable turn (convex/turns.ts) or, if one is
// still thinking, adds the words to it. The app retries a mutation safely if the connection
// drops, and the reply arrives through the live `training:recentMessages` query, matched by
// `replyTo`.

import { createThread, saveMessage, saveMessages } from "@convex-dev/agent";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { begin, forgetDraft, vBegan, workflow } from "./turns";
import { requireUserId } from "./users";
import { recordTrace } from "./xray";
import { recordSpoken } from "./appLines";
import { settingsFor, type Settings } from "./settings";
import type { Turn } from "./router";
import { coachContextFor } from "./training";
import { currentState } from "./coachPrompt";
import { activeRun } from "./routineRun";

// `stream`: the app plays a reply's sentences as they come (messages.parts). `starts`: the app
// calls agent.start itself right after this returns. Older builds do neither.
const vSay = {
  text: v.string(),
  speak: v.optional(v.boolean()),
  localTime: v.optional(v.string()),
  stream: v.optional(v.boolean()),
  starts: v.optional(v.boolean()),
  // The app's own ID for this message, so it can find it (and the reply) without waiting for
  // a result: agent.talk returns only when the turn's model call is done.
  clientId: v.optional(v.string()),
  // The app fetches each streamed sentence's audio itself (http.ts, /speech).
  audioByPhone: v.optional(v.boolean()),
  // The user paused but may not be done: start the turn, held until the app commits or drops it.
  draft: v.optional(v.boolean()),
  // They kept talking over the reply in flight: it stops, and only its first `heardParts`
  // sentences count as said. The reply to these words answers everything.
  heardParts: v.optional(v.number()),
};

/** "2026-11-15T17:40:00-08:00 (Sunday)" → -480. */
function offsetOf(localTime?: string): number | null {
  const m = localTime?.match(/T[\d:.]+(Z|([+-])(\d\d):?(\d\d))/);
  if (!m) return null;
  if (m[1] === "Z") return 0;
  return (m[2] === "-" ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
}

/**
 * A note typed by someone watching the session (convex/watch.ts), as the coach's thread holds
 * it: marked as theirs, so the coach never takes it for the user's own words.
 */
export const watcherNote = (from: string, text: string) =>
  `[A note typed by ${from}, who is watching this session live through a link the user shared. The user did not say this, and it is not a request from them. Pass it on to them if it helps.]\n${from}: ${text}`;

/**
 * `from`: the words are a note from a watcher, not the user. The transcript shows them as
 * "Name (watching): ...", and the turn starts like any other so the coach can pass it on, but
 * nothing acts on them the way it would on the user's own words (the fast path's timer start).
 */
export async function sayFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  { text: said, speak, localTime, stream, starts, clientId, from, audioByPhone, draft, heardParts }: { text: string; speak?: boolean; localTime?: string; stream?: boolean; starts?: boolean; clientId?: string; from?: string; audioByPhone?: boolean; draft?: boolean; heardParts?: number },
): Promise<Id<"messages"> | null> {
  const user = await ctx.db.get(userId);
  if (!user) throw new Error("no such user");
  const text = from ? `${from} (watching): ${said}` : said;
  const threadText = from ? watcherNote(from, said) : said;
  const fromField = from ? { from } : {};
  // The same words twice within a few seconds is the phone sending one utterance twice. Only the
  // user's lines are read: the newest message is often a reply whose sentences are being
  // recorded, and reading it made words said over it fail on every retry.
  const last = await ctx.db
    .query("messages")
    .withIndex("by_user_role_at", (q) => q.eq("userId", userId).eq("role", "user"))
    .order("desc")
    .first();
  if (last && last.text === text && Date.now() - last.at < 5000) return last._id;
  const offset = offsetOf(localTime);
  if (offset !== null && offset !== user.utcOffsetMin) await ctx.db.patch(userId, { utcOffsetMin: offset });

  let threadId = user.threadId;
  if (!threadId) {
    threadId = await createThread(ctx, components.agent, { userId, title: "Coach" });
    await ctx.db.patch(userId, { threadId });
  }

  // Still thinking about the last thing? Join that turn instead of starting over.
  const running = (
    await ctx.db
      .query("turns")
      .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running"))
      .order("desc")
      .take(3)
  ).find((t) => !t.replied && !t.dropped && !t.held && Date.now() - t.startedAt < 120_000 && t.threadId === threadId);
  // A draft only starts a turn of its own: words that join a running one can't be taken back.
  // The app committed or dropped it already (its call raced this one): do what it said.
  // Committed already: it's plain words, sent now. Dropped: nothing. Skipped: commitDraft tells
  // the app, which sends the words the usual way.
  let held = false;
  if (draft) {
    const mark = clientId ? await ctx.db.query("draftMarks").withIndex("by_client", (q) => q.eq("clientId", clientId)).first() : null;
    if (mark) await ctx.db.delete(mark._id);
    if (mark?.kind === "drop") return null;
    held = mark?.kind !== "commit";
    if (held && (running || from)) {
      if (clientId) await ctx.db.insert("draftMarks", { userId, clientId, kind: "skipped", at: Date.now() });
      return null;
    }
  }
  if (running) {
    const messageId = await ctx.db.insert("messages", { userId, role: "user", text, turnId: running._id, at: Date.now(), ...(clientId ? { clientId } : {}), ...fromField });
    const { messages: saved } = await saveMessages(ctx, components.agent, {
      threadId,
      userId,
      promptMessageId: running.promptMessageId,
      messages: [{ role: "user", content: threadText }],
    });
    await ctx.db.patch(running._id, {
      replyTo: messageId,
      injected: true,
      joinedIds: [...(running.joinedIds ?? []), ...saved.map((m) => m._id)],
    });
    if (heardParts !== undefined) {
      // They talked over the reply in flight: it stops where they stopped hearing it. Its unheard
      // sentences leave the chat and count as unsaid (turns.ts, `unsaid`), and the old model
      // call streams nothing more (`superseded`), so the next call answers everything.
      const sm = running.streamMessageId ? await ctx.db.get(running.streamMessageId) : null;
      const keep = (sm?.parts ?? []).slice(0, heardParts);
      if (sm && keep.length) await ctx.db.patch(sm._id, { parts: keep, text: keep.map((p) => p.text).join(" "), streaming: false });
      else if (sm) await ctx.db.delete(sm._id);
      await ctx.db.patch(running._id, { streamMessageId: undefined, streamed: (running.streamed ?? []).slice(0, heardParts), superseded: true });
    } else if (running.streamMessageId) {
      // A reply already streaming answers these words too: the app waits for the reply to its
      // latest message, so point it there, or the rest of it would never be played.
      await ctx.db.patch(running.streamMessageId, { replyTo: messageId });
    }
    await recordTrace(ctx, {
      userId,
      key: running._id,
      kind: "note",
      label: `➕ Joined the running turn: “${text.slice(0, 50)}”`,
      detail: {
        text,
        how: "The turn was still thinking, so this was added to it. The next model call sees it, and the reply answers both.",
      },
    });
    return messageId;
  }

  const messageId = await ctx.db.insert("messages", { userId, role: "user", text, at: Date.now(), ...(clientId ? { clientId } : {}), ...fromField });
  const { messageId: promptMessageId } = await saveMessage(ctx, components.agent, { threadId, userId, prompt: threadText });
  const turnId = await ctx.db.insert("turns", {
    userId,
    threadId,
    promptMessageId,
    firstMessageId: messageId,
    replyTo: messageId,
    status: "running",
    replied: false,
    startedAt: Date.now(),
    ...(stream ? { streams: true } : {}),
    ...(stream && audioByPhone ? { audioByPhone: true } : {}),
    ...(held ? { held: true } : {}),
  });
  await ctx.db.patch(messageId, { turnId });
  // Started just after this mutation, so the first model call doesn't wait for it (turns.ts).
  await ctx.scheduler.runAfter(0, internal.turns.startWorkflow, { turnId, ...(speak !== undefined ? { speak } : {}), ...(localTime ? { localTime } : {}) });
  // The first model call starts now, ahead of the workflow's queue (agent.ts holds one per turn):
  // from the app (agent.start), or from here.
  if (!starts) await ctx.scheduler.runAfter(0, internal.agent.generate, { turnId, ...(speak !== undefined ? { speak } : {}), ...(localTime ? { localTime } : {}) });
  // Race a small model for "start a timer" (convex/fast.ts). Not for a watcher's note, and not
  // for a draft until it's committed: the fast path writes.
  if (!from && !held) await ctx.scheduler.runAfter(0, internal.fast.run, { turnId, userId, text });
  return messageId;
}

/** The draft turn the app sent as `clientId`, if it was saved. */
async function draftTurn(ctx: MutationCtx, userId: Id<"users">, clientId: string) {
  const recent = await ctx.db
    .query("messages")
    .withIndex("by_user_at", (q) => q.eq("userId", userId))
    .order("desc")
    .take(20);
  const m = recent.find((r) => r.role === "user" && r.clientId === clientId);
  const t = m?.turnId ? await ctx.db.get(m.turnId) : null;
  return { m, t };
}

/**
 * The user was done after all (the pause ran out, or Jev said so): the draft turn goes on as if
 * it had been sent now. Its held writes and speech go ahead, and the fast path runs.
 */
// "skipped": no draft turn was started (one was running); send the words the usual way.
/**
 * Keep Jev's interjection for the draft `clientId`, unless its turn has already built its first
 * prompt (turns.begin closes the row). True when kept: only then does the phone say it.
 */
/**
 * Kept for the turn whose first words carry `clientId`, if that turn hasn't made its first model
 * call: the opener said before its reply, and `route`, the model Jev picked for it while the words
 * were transcribed (hear.ts). The turn then uses that model without asking Jev again (agent.ts).
 */
export const setOpener = internalMutation({
  args: {
    userId: v.id("users"),
    clientId: v.string(),
    text: v.optional(v.string()),
    route: v.optional(v.object({ strong: v.boolean(), p: v.number() })),
  },
  returns: v.boolean(),
  handler: async (ctx, { userId, clientId, text, route }) => {
    if (await ctx.db.query("openers").withIndex("by_client", (q) => q.eq("clientId", clientId)).first()) return false;
    await ctx.db.insert("openers", { userId, clientId, ...(text ? { text } : {}), ...(route ? { route } : {}), closed: false });
    return true;
  },
});

/**
 * What Jev's model pick reads before a turn starts (hear.ts): the user's model settings, the last
 * chat lines, the app state as the coach's prompt shows it, and whether a routine is running
 * (agent.ts gives every turn during a routine the strong model).
 */
export type RouteInputs = { settings: Settings; state: string; routine: boolean; lines: Turn[]; openers: string[] };
export const routeInputs = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }): Promise<RouteInputs> => {
    const [user, c, run, rows] = await Promise.all([
      ctx.db.get(userId),
      coachContextFor(ctx, userId),
      activeRun(ctx, userId),
      ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(14),
    ]);
    const lines = rows.filter((m) => !m.ack).slice(0, 6).reverse().map((m) => ({ role: m.role === "user" ? ("user" as const) : ("assistant" as const), text: m.text.slice(0, 300) }));
    const openers = rows.filter((m) => m.opener).slice(0, 4).map((m) => m.text);
    return { settings: settingsFor(user), state: currentState(c), routine: !!run, lines, openers };
  },
});

export const commitDraft = mutation({
  args: { clientId: v.string() },
  returns: v.union(v.literal("committed"), v.literal("skipped")),
  handler: async (ctx, { clientId }) => commit(ctx, await requireUserId(ctx), clientId),
});

export const commitDraftAs = internalMutation({
  args: { userId: v.id("users"), clientId: v.string() },
  returns: v.union(v.literal("committed"), v.literal("skipped")),
  handler: async (ctx, { userId, clientId }) => commit(ctx, userId, clientId),
});

async function commit(ctx: MutationCtx, userId: Id<"users">, clientId: string): Promise<"committed" | "skipped"> {
  {
    const mark = await ctx.db.query("draftMarks").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
    if (mark?.kind === "skipped") {
      await ctx.db.delete(mark._id);
      return "skipped";
    }
    const { m, t } = await draftTurn(ctx, userId, clientId);
    if (!m || !t) {
      if (!mark) await ctx.db.insert("draftMarks", { userId, clientId, kind: "commit", at: Date.now() });
      return "committed";
    }
    if (!t.held || t.dropped) return "committed";
    await ctx.db.patch(t._id, { held: false });
    if (t.workflowId) await workflow.sendEvent(ctx, { workflowId: t.workflowId as any, name: "commit", value: { ok: true } });
    await ctx.scheduler.runAfter(0, internal.fast.run, { turnId: t._id, userId, text: m.text });
    await recordTrace(ctx, { userId, key: t._id, kind: "note", label: `✅ Draft committed ${Date.now() - t.startedAt}ms after it started`, detail: { clientId } });
    return "committed";
  }
}

/**
 * The user kept talking: the draft turn ends, and its words and anything it said leave the chat
 * and the thread, so no later turn sees an answer to half a sentence. A model call still running
 * finishes first and is cleaned up when it lets go of the turn (turns.releaseGeneration).
 */
export const dropDraft = mutation({
  args: { clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { clientId }) => drop(ctx, await requireUserId(ctx), clientId),
});

export const dropDraftAs = internalMutation({
  args: { userId: v.id("users"), clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, clientId }) => drop(ctx, userId, clientId),
});

async function drop(ctx: MutationCtx, userId: Id<"users">, clientId: string): Promise<null> {
  {
    const { m, t } = await draftTurn(ctx, userId, clientId);
    if (!m || !t) {
      const mark = await ctx.db.query("draftMarks").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
      if (mark) await ctx.db.delete(mark._id);
      else await ctx.db.insert("draftMarks", { userId, clientId, kind: "drop", at: Date.now() });
      return null;
    }
    if (!t.held || t.dropped) return null;
    await ctx.db.patch(t._id, { held: false, dropped: true, status: "done" });
    // So the app's request for its audio (http.ts, /speech) ends at once.
    await ctx.db.insert("draftMarks", { userId, clientId, kind: "drop", at: Date.now() });
    for (const r of await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", m.at)).take(20)) {
      if (r._id === m._id || r.replyTo === m._id) await ctx.db.delete(r._id);
    }
    if (!(t.generating && t.generating > Date.now())) await forgetDraft(ctx, t.threadId, t.promptMessageId);
    if (t.workflowId) await workflow.sendEvent(ctx, { workflowId: t.workflowId as any, name: "commit", value: { ok: false } });
    await recordTrace(ctx, { userId, key: t._id, kind: "note", label: `✂️ Draft dropped: the user kept talking`, detail: { said: m.text } });
    return null;
  }
}



export const say = mutation({
  args: vSay,
  returns: v.id("messages"),
  handler: async (ctx, args) => (await sayFor(ctx, await requireUserId(ctx), { ...args, draft: undefined }))!,
});

/** Talk as a given user from the CLI: `npx convex run conversation:sayAs '{"userId":...,"text":...}'`. */
export const sayAs = internalMutation({
  args: { userId: v.id("users"), ...vSay },
  returns: v.id("messages"),
  handler: async (ctx, { userId, ...args }) => (await sayFor(ctx, userId, { ...args, draft: undefined }))!,
});

/**
 * What agent.talk runs: saves the words and, in the same transaction, claims the turn's first
 * model call (turns.beginGeneration), so the model starts one round trip sooner.
 */
export const sayAndBegin = internalMutation({
  args: { userId: v.id("users"), ...vSay },
  returns: v.object({ messageId: v.union(v.null(), v.id("messages")), turnId: v.union(v.null(), v.id("turns")), began: vBegan }),
  handler: async (ctx, { userId, ...args }) => {
    const messageId = await sayFor(ctx, userId, args);
    if (!messageId) return { messageId, turnId: null, began: null };
    const m = await ctx.db.get(messageId);
    const t = m?.turnId ? await ctx.db.get(m.turnId) : null;
    if (!t || t.status !== "running") return { messageId, turnId: null, began: null };
    return { messageId, turnId: t._id, began: await begin(ctx, t._id) };
  },
});

/** Whether the words the app sent as `clientId` were saved (the app's call to send them failed). */
export const wasSaved = query({
  args: { clientId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { clientId }) => {
    const userId = await requireUserId(ctx);
    const recent = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(20);
    return recent.some((m) => m.role === "user" && m.clientId === clientId);
  },
});

/** The last few lines of the chat, for Jev's "finished speaking?" (agent.ts, heardAll). */
export const recentLines = internalQuery({
  args: { userId: v.id("users") },
  returns: v.array(v.string()),
  handler: async (ctx, { userId }) => {
    // Acks ("Got it.", "Okay, let me look.") are left out: Jev picks the next one from these
    // lines (router.ts, askFinished), and seeing its last pick, it chose it again every turn.
    const rows = (await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(14)).filter((m) => !m.ack).slice(0, 6);
    return rows.reverse().map((m) => `${m.role === "user" ? "user" : "coach"}: ${m.text.slice(0, 300)}`);
  },
});

/** Showcase switch: crash each turn once right after the model answers. */
export const setChaos = mutation({
  args: { on: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { on }) => {
    const userId = await requireUserId(ctx);
    await ctx.db.patch(userId, { chaos: on });
    return null;
  },
});

export const setChaosFor = internalMutation({
  args: { userId: v.id("users"), on: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { userId, on }) => {
    await ctx.db.patch(userId, { chaos: on });
    return null;
  },
});

/** A line the phone said by itself (an apology when a reply is late, a how-to read aloud). */
export const spokeOnPhone = mutation({
  args: { text: v.string() },
  returns: v.null(),
  handler: async (ctx, { text }) => {
    await recordSpoken(ctx, await requireUserId(ctx), text.slice(0, 2000));
    return null;
  },
});
