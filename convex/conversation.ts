// Talking to the coach from places other than the page's own send (convex/inbox/public.ts):
// a watcher's typed note (convex/watch.ts), what Jev reads before a turn (hear.ts), and lines
// the phone said by itself.

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { commitFor, dropFor, sayFor as legacySay, wasSavedFor } from "./legacy";
import { requireUserId } from "./users";
import { recordSpoken } from "./appLines";
import { settingsFor, type Settings } from "./settings";
import type { Turn } from "./router";
import { coachContextFor } from "./training";
import { currentState } from "./coachPrompt";
import { activeRun } from "./routineRun";
import { coach } from "./inbox/coach";
import { sendFor } from "./inbox/public";

/**
 * A note typed by someone watching the session (convex/watch.ts), as the coach's thread holds
 * it: marked as theirs, so the coach never takes it for the user's own words.
 */
export const watcherNote = (from: string, text: string) =>
  `[A note typed by ${from}, who is watching this session live through a link the user shared. The user did not say this, and it is not a request from them. Pass it on to them if it helps.]\n${from}: ${text}`;

/** Words for the coach's thread. `from`: a watcher's note, not the user's own words. */
export async function sayFor(ctx: MutationCtx, userId: Id<"users">, { text, from, clientId }: { text: string; from?: string; clientId?: string }) {
  return await sendFor(ctx, userId, { text: from ? watcherNote(from, text) : text, clientMsgId: clientId ?? `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
}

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
    const user = await ctx.db.get(userId);
    const [c, run, page] = await Promise.all([
      coachContextFor(ctx, userId),
      activeRun(ctx, userId),
      user?.logThreadId ? coach.messages(ctx, { threadId: user.logThreadId, page: { numItems: 10 } }) : null,
    ]);
    const lines: Turn[] = (page?.messages ?? [])
      .map((m) => ({ role: m.role === "user" ? ("user" as const) : ("assistant" as const), text: m.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim().slice(0, 300) }))
      .filter((m) => m.text)
      .slice(-6);
    const openers: string[] = [];
    return { settings: settingsFor(user), state: currentState(c), routine: !!run, lines, openers };
  },
});

/**
 * What the race's pick reads (router.ts, pickReply): the app state as the coach's prompt shows
 * it, the user's Jev settings, and Jev's pick saved for the newest message if `said` is that
 * message (a partial's words aren't in the thread, so they get no saved pick).
 */
export const pickInputs = internalQuery({
  args: { threadId: v.string(), messageId: v.optional(v.string()) },
  handler: async (
    ctx,
    { threadId, messageId },
  ): Promise<{ state: string; jevSetup: string; threshold: number; opener: { text?: string; route?: { strong: boolean; p: number } } | null } | null> => {
    const user = await ctx.db.query("users").withIndex("by_logThread", (q) => q.eq("logThreadId", threadId)).first();
    if (!user) return null;
    const S = settingsFor(user);
    // hear.ts saves Jev's pick and the opener under the words' client id, which the engine passes
    // to the race's pick as `messageId` (the newest user message in the prompt).
    const [c, opener] = await Promise.all([
      coachContextFor(ctx, user._id),
      messageId ? ctx.db.query("openers").withIndex("by_client", (q) => q.eq("clientId", messageId)).first() : null,
    ]);
    return {
      state: currentState(c),
      jevSetup: S.jevSetup,
      threshold: S.jevThreshold,
      opener: opener ? { ...(opener.text ? { text: opener.text } : {}), ...(opener.route ? { route: opener.route } : {}) } : null,
    };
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

// The old iPhone builds' draft and send calls (up to 1.0), on the engine (legacy.ts).

export const commitDraft = mutation({
  args: { clientId: v.string() },
  returns: v.union(v.literal("committed"), v.literal("skipped")),
  handler: async (ctx, { clientId }) => await commitFor(ctx, await requireUserId(ctx), clientId),
});

export const commitDraftAs = internalMutation({
  args: { userId: v.id("users"), clientId: v.string() },
  returns: v.union(v.literal("committed"), v.literal("skipped")),
  handler: async (ctx, { userId, clientId }) => await commitFor(ctx, userId, clientId),
});

export const dropDraft = mutation({
  args: { clientId: v.string() },
  returns: v.null(),
  handler: async (ctx, { clientId }) => await dropFor(ctx, await requireUserId(ctx), clientId),
});

export const wasSaved = query({
  args: { clientId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { clientId }) => await wasSavedFor(ctx, await requireUserId(ctx), clientId),
});

/** Builds older than `agent:talk` send with this. Extra fields they pass are accepted and unused. */
export const say = mutation({
  args: {
    text: v.string(),
    clientId: v.optional(v.string()),
    localTime: v.optional(v.string()),
    speak: v.optional(v.boolean()),
    stream: v.optional(v.boolean()),
    starts: v.optional(v.boolean()),
    audioByPhone: v.optional(v.boolean()),
    draft: v.optional(v.boolean()),
    heardParts: v.optional(v.number()),
  },
  returns: v.id("messages"),
  handler: async (ctx, a) => await legacySay(ctx, await requireUserId(ctx), a),
});
