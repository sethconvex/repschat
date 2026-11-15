// Heart rate from the user's Apple Watch, live during a workout. The watch app runs a workout
// session and sends a reading every few seconds through the phone (ios/CoachWatch). The coach
// sees the latest in its current state, and readHeartRate answers from it at once instead of
// waiting on the phone (convex/device.ts).

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { answerWaiting } from "./device";
import { requireUserId } from "./users";

/** A reading this recent answers "what's my heart rate" without asking the phone. */
export const FRESH_MS = 20_000;

export async function latestHeartRate(ctx: QueryCtx | MutationCtx, userId: Id<"users">) {
  return await ctx.db.query("heartRateNow").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
}

export const describe = (r: { bpm: number; at: number }, now: number) =>
  `${Math.round(r.bpm)} bpm from their watch, ${Math.max(0, Math.round((now - r.at) / 1000))} seconds ago`;

export const report = mutation({
  args: { bpm: v.number(), at: v.number() },
  returns: v.null(),
  handler: async (ctx, { bpm, at }) => {
    const userId = await requireUserId(ctx);
    if (!(bpm > 20 && bpm < 260)) return null;
    const when = Math.min(at, Date.now());
    const row = await latestHeartRate(ctx, userId);
    if (row && row.at >= when) return null;
    if (row) await ctx.db.patch(row._id, { bpm, at: when });
    else await ctx.db.insert("heartRateNow", { userId, bpm, at: when });
    await answerWaiting(ctx, userId, "readHeartRate", `Heart rate: ${describe({ bpm, at: when }, Date.now())}.`);
    return null;
  },
});
