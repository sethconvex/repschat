// Jev's end-of-speech judge for the app: after a short pause, how likely the user is done.
// The conversation itself runs on the event-log engine (convex/inbox/coach.ts).
//
// Jev also picks an opener ("Got it.") that the old turn loop kept for the turn, so the reply
// knew it had been said. The engine has no way to put words in the thread without a model call
// (PRESSURE-TEST.md), so an opener played now would be heard but missing from the model's
// context. `sound` is therefore always null.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { askFinished } from "./router";
import { talkFor, vTalk } from "./legacy";

const vJudged = v.object({ p: v.number(), ms: v.number(), sound: v.union(v.string(), v.null()) });
type Judged = { p: number; ms: number; sound: string | null };

/** Jev's probability that the user has finished speaking (router.ts, askFinished). */
export const heardAll = action({
  args: { text: v.string(), clientId: v.optional(v.string()) },
  returns: vJudged,
  handler: async (ctx, { text }): Promise<Judged> => {
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await judgeFor(ctx, userId, text);
  },
});

/** heardAll for a given user, from the CLI and tests. */
export const heardAllAs = internalAction({
  args: { userId: v.id("users"), text: v.string(), clientId: v.optional(v.string()) },
  returns: vJudged,
  handler: async (ctx, { userId, text }): Promise<Judged> => judgeFor(ctx, userId, text),
});

/** `lines`: the recent chat lines Jev reads, if the caller started reading them already (hear.ts). */
export async function judgeFor(ctx: ActionCtx, userId: Id<"users">, text: string, _clientId?: string, lines?: Promise<string[]>): Promise<Judged> {
  const recent: string[] = await (lines ?? ctx.runQuery(internal.inbox.public.recentLines, { userId }));
  const { p, ms } = await askFinished(recent, text.slice(0, 400));
  return { p, ms, sound: null };
}

/**
 * The old iPhone builds' one call per turn (up to 1.0): their words, or a held draft of them,
 * sent to the engine. It returns once the reply's copy for those builds is done (legacy.ts).
 */
export const talk = action({
  args: vTalk,
  returns: v.boolean(),
  handler: async (ctx, a): Promise<boolean> => {
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await talkFor(ctx, userId, a);
  },
});

/** `talk` for a given user, to test the old builds' path from the CLI. */
export const talkAsLegacy = internalAction({
  args: { userId: v.id("users"), ...vTalk },
  returns: v.boolean(),
  handler: async (ctx, { userId, ...a }): Promise<boolean> => await talkFor(ctx, userId, a),
});
