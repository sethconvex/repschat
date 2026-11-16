// Talking to the coach. `say` is a mutation: it saves what the user said (to the transcript
// and the user's agent thread) and either starts a durable turn (convex/turns.ts) or, if one is
// still thinking, adds the words to it. The app retries a mutation safely if the connection
// drops, and the reply arrives through the live `training:recentMessages` query, matched by
// `replyTo`.

import { createThread, saveMessage, saveMessages } from "@convex-dev/agent";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { workflow } from "./turns";
import { requireUserId } from "./users";
import { recordTrace } from "./xray";
import { recordSpoken } from "./appLines";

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
  { text: said, speak, localTime, stream, starts, clientId, from, audioByPhone }: { text: string; speak?: boolean; localTime?: string; stream?: boolean; starts?: boolean; clientId?: string; from?: string; audioByPhone?: boolean },
) {
  const user = await ctx.db.get(userId);
  if (!user) throw new Error("no such user");
  const text = from ? `${from} (watching): ${said}` : said;
  const threadText = from ? watcherNote(from, said) : said;
  const fromField = from ? { from } : {};
  // The same words twice within a few seconds is the phone sending one utterance twice.
  const last = await ctx.db
    .query("messages")
    .withIndex("by_user_at", (q) => q.eq("userId", userId))
    .order("desc")
    .first();
  if (last && last.role === "user" && last.text === text && Date.now() - last.at < 5000) return last._id;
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
  ).find((t) => !t.replied && Date.now() - t.startedAt < 120_000 && t.threadId === threadId);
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
    // A reply already streaming answers these words too: the app waits for the reply to its
    // latest message, so point it there, or the rest of it would never be played.
    if (running.streamMessageId) await ctx.db.patch(running.streamMessageId, { replyTo: messageId });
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
  });
  await ctx.db.patch(messageId, { turnId });
  const workflowId = await workflow.start(
    ctx,
    internal.turns.turn,
    { turnId, speak, localTime },
    { startAsync: true, onComplete: internal.turns.finished, context: { turnId } },
  );
  await ctx.db.patch(turnId, { workflowId });
  // The first model call starts now, ahead of the workflow's queue (agent.ts holds one per turn):
  // from the app (agent.start), or from here.
  if (!starts) await ctx.scheduler.runAfter(0, internal.agent.generate, { turnId, ...(speak !== undefined ? { speak } : {}), ...(localTime ? { localTime } : {}) });
  // Race a small model for "start a timer" (convex/fast.ts). Not for a watcher's note.
  if (!from) await ctx.scheduler.runAfter(0, internal.fast.run, { turnId, userId, text });
  return messageId;
}

export const say = mutation({
  args: vSay,
  returns: v.id("messages"),
  handler: async (ctx, args) => sayFor(ctx, await requireUserId(ctx), args),
});

/** Talk as a given user from the CLI: `npx convex run conversation:sayAs '{"userId":...,"text":...}'`. */
export const sayAs = internalMutation({
  args: { userId: v.id("users"), ...vSay },
  returns: v.id("messages"),
  handler: async (ctx, { userId, ...args }) => sayFor(ctx, userId, args),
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
