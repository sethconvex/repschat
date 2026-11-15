// Deleting an account, from the app's settings (App Store rule 5.1.1(v)).
//
// Everything the user made is deleted, in batches so a long history fits: workouts, sets, the
// conversation (here and in the coach's agent thread), timers, routines, goals, weigh-ins,
// push tokens, passkeys. The sign-in method's record stays pointing at the now-empty user row,
// so signing in again later starts over with nothing.

import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id, TableNames } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./users";

// Tables with the user's rows, and an index whose first field is userId.
const OWNED: Array<[TableNames, string]> = [
  ["messages", "by_user_at"],
  ["sets", "by_user_at"],
  ["workouts", "by_user_started"],
  ["activities", "by_user_ended"],
  ["timers", "by_user_status"],
  ["timerEvents", "by_user_at"],
  ["turns", "by_user_status"],
  ["routines", "by_user_name"],
  ["routineRuns", "by_user_status"],
  ["exercises", "by_user_name"],
  ["goals", "by_user_status"],
  ["bodyWeights", "by_user_at"],
  ["pushTokens", "by_user"],
  ["deviceRequests", "by_user_status"],
  ["traces", "by_user"],
  ["poseReadings", "by_user"],
  ["uiPrefs", "by_user"],
  ["cameraWish", "by_user"],
  ["poseSamples", "by_user_at"],
  ["audioLog", "by_user_at"],
  ["turnSpeech", "by_user"],
  ["heartRateNow", "by_user"],
  ["toolOutcomes", "by_user"],
];
const BATCH = 400;

export const deleteAccount = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const sessions = await ctx.runQuery(components.auth.public.listSessions, { userId });
    await ctx.runMutation(components.auth.public.revokeSessions, { sessionIds: sessions.map((s) => s.sessionId) });
    await ctx.runMutation(components.authPasskey.registration.deleteUser, { userId });
    await ctx.runMutation(components.authUsername.public.deleteUsername, { userId });
    await ctx.runMutation(components.agent.users.deleteAllForUserIdAsync, { userId });
    await ctx.db.replace(userId, {});
    await ctx.scheduler.runAfter(0, internal.account.purge, { userId, table: 0 });
    return null;
  },
});

export const purge = internalMutation({
  args: { userId: v.id("users"), table: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, table }) => {
    const entry = OWNED[table];
    if (!entry) return null;
    const [name, index] = entry;
    const rows = await (ctx.db.query(name) as any)
      .withIndex(index, (q: any) => q.eq("userId", userId))
      .take(BATCH);
    for (const r of rows) await deleteRow(ctx, name, r._id);
    // This table again if it was full, else the next one.
    await ctx.scheduler.runAfter(0, internal.account.purge, { userId, table: rows.length === BATCH ? table : table + 1 });
    return null;
  },
});

async function deleteRow(ctx: MutationCtx, _table: TableNames, id: Id<any>) {
  await ctx.db.delete(id);
}
