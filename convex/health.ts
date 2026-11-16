// Apple Health numbers for a day (sleep, HRV, resting heart rate). They live on the phone; the
// phone can send them here and the planner uses whatever arrived (convex/planner.ts). Nothing
// depends on them: a user who never sends any gets plans from their training alone.

import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUserId } from "./users";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A finite number in [lo, hi], or a thrown error naming the field. */
function bounded(name: string, x: number | undefined, lo: number, hi: number) {
  if (x === undefined) return undefined;
  if (!Number.isFinite(x) || x < lo || x > hi) throw new Error(`${name} out of range`);
  return Math.round(x * 10) / 10;
}

/**
 * The phone sends one row per day, the date in the user's own calendar (the night's sleep
 * belongs to the morning it ended). Sending a day again replaces it. Up to 14 days at once,
 * for a first sync.
 */
const vDays = v.array(
  v.object({
    date: v.string(),
    sleepHours: v.optional(v.number()),
    hrvMs: v.optional(v.number()),
    restingHr: v.optional(v.number()),
  }),
);

export const reportDaily = mutation({
  args: { days: vDays },
  returns: v.null(),
  handler: async (ctx, { days }) => await report(ctx, await requireUserId(ctx), days),
});

/** For testing from the CLI. */
export const reportDailyFor = internalMutation({
  args: { userId: v.id("users"), days: vDays },
  returns: v.null(),
  handler: async (ctx, { userId, days }) => await report(ctx, userId, days),
});

async function report(ctx: MutationCtx, userId: Id<"users">, days: Array<{ date: string; sleepHours?: number; hrvMs?: number; restingHr?: number }>) {
  {
    if (days.length > 14) throw new Error("at most 14 days at once");
    for (const d of days) {
      if (!DATE.test(d.date)) throw new Error("date must be YYYY-MM-DD");
      const row = {
        sleepHours: bounded("sleepHours", d.sleepHours, 0, 24),
        hrvMs: bounded("hrvMs", d.hrvMs, 1, 400),
        restingHr: bounded("restingHr", d.restingHr, 20, 250),
        at: Date.now(),
      };
      const cur = await ctx.db
        .query("dailyHealth")
        .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", d.date))
        .unique();
      if (cur) await ctx.db.replace(cur._id, { userId, date: d.date, ...row });
      else await ctx.db.insert("dailyHealth", { userId, date: d.date, ...row });
    }
    return null;
  }
}

/** The last `days` days' rows as lines for a prompt, oldest first. Empty when none were sent. */
export async function healthLines(ctx: QueryCtx, userId: Id<"users">, fromDate: string): Promise<string[]> {
  const rows = await ctx.db
    .query("dailyHealth")
    .withIndex("by_user_date", (q) => q.eq("userId", userId).gte("date", fromDate))
    .take(31);
  return rows.map((r) => {
    const parts = [
      r.sleepHours !== undefined ? `slept ${r.sleepHours}h` : null,
      r.hrvMs !== undefined ? `HRV ${r.hrvMs}ms` : null,
      r.restingHr !== undefined ? `resting HR ${r.restingHr}` : null,
    ].filter(Boolean);
    return `${r.date}: ${parts.join(", ") || "no numbers"}`;
  });
}
