// What the user is training for ("five strict pull-ups", "lose ten pounds", "climb the silks"),
// and how each goal is going, for the coach's current state. The coach plans days toward these,
// says how today's work serves them, and progresses targets from the history shown here.

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { canonicalName, localDay } from "./training";

const DAY = 24 * 60 * 60 * 1000;

export const vGoalTarget = v.object({
  metric: v.union(v.literal("reps"), v.literal("weight"), v.literal("seconds"), v.literal("bodyWeight")),
  value: v.number(),
  unit: v.optional(v.string()),
});

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Add a goal, or replace the one with the same wording. */
export const toolSetGoal = internalMutation({
  args: {
    userId: v.id("users"),
    text: v.string(),
    why: v.optional(v.string()),
    exercises: v.optional(v.array(v.string())),
    target: v.optional(vGoalTarget),
    by: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { userId, exercises, ...fields }) => {
    const names = await Promise.all((exercises ?? []).map((e) => canonicalName(ctx, userId, e)));
    const row = { ...fields, userId, exercises: names, status: "active" as const, setAt: Date.now() };
    const existing = (await activeGoals(ctx, userId)).find((g) => sameText(g.text, fields.text));
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("goals", row);
    return `Goal saved: ${fields.text}${names.length ? ` (counts: ${names.join(", ")})` : ""}.`;
  },
});

export const toolUpdateGoal = internalMutation({
  args: { userId: v.id("users"), goal: v.string(), status: v.union(v.literal("done"), v.literal("dropped")) },
  returns: v.string(),
  handler: async (ctx, { userId, goal, status }) => {
    const g = (await activeGoals(ctx, userId)).find((x) => sameText(x.text, goal));
    if (!g) return `No active goal "${goal}".`;
    await ctx.db.patch(g._id, { status, endedAt: Date.now() });
    return `Marked "${g.text}" ${status}.`;
  },
});

async function activeGoals(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("goals")
    .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "active"))
    .collect();
}

function sessionLine(rows: Doc<"sets">[], fmtDay: (at: number) => string) {
  const each = rows.map((s) => {
    const bits: string[] = [];
    if (s.reps !== undefined) bits.push(`${s.reps}`);
    if (s.weight !== undefined) bits.push(`@${s.weight}${s.weightUnit ?? ""}`);
    if (s.durationSec !== undefined) bits.push(`${s.durationSec}s`);
    if (s.side) bits.push(s.side);
    return bits.join(" ") || "done";
  });
  return `${fmtDay(rows[0]!.at)}: ${each.join(", ")}`;
}

/** Each active goal with what bears on it: recent sessions of its exercises, or the weight trend. */
export async function describeGoals(ctx: QueryCtx, userId: Id<"users">, now: number): Promise<string[]> {
  const goals = await activeGoals(ctx, userId);
  if (!goals.length) return [];
  // The user's own calendar day, like every other date the coach sees (training.localDay).
  const offset = (await ctx.db.get(userId))?.utcOffsetMin;
  const fmtDay = (at: number) => localDay(at, offset);
  const sets = await ctx.db
    .query("sets")
    .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", now - 120 * DAY))
    .order("desc")
    .take(2000);
  const weights = await ctx.db
    .query("bodyWeights")
    .withIndex("by_user_live", (q) => q.eq("userId", userId).eq("removedAt", undefined).gte("at", now - 120 * DAY))
    .collect();
  return goals.map((g) => {
    const head = `"${g.text}"${g.by ? ` by ${g.by}` : ""}${g.why ? ` (why: ${g.why})` : ""}, set ${fmtDay(g.setAt)}`;
    const parts: string[] = [];
    if (g.target) parts.push(`target ${g.target.value}${g.target.unit ? ` ${g.target.unit}` : ""} ${g.target.metric}`);
    if (g.target?.metric === "bodyWeight") {
      if (weights.length) {
        const first = weights[0]!, last = weights[weights.length - 1]!;
        parts.push(`weight ${first.weight}${first.unit} on ${fmtDay(first.at)}, now ${last.weight}${last.unit} (${fmtDay(last.at)})`);
      } else parts.push("no weigh-ins yet");
    }
    for (const name of g.exercises) {
      const mine = sets.filter((s) => s.exercise.toLowerCase() === name.toLowerCase());
      if (!mine.length) {
        parts.push(`${name}: not done in the last four months`);
        continue;
      }
      // Newest four sessions (a day each), oldest first, so the trend reads left to right.
      const byDay = new Map<string, Doc<"sets">[]>();
      for (const s of mine) byDay.set(fmtDay(s.at), [...(byDay.get(fmtDay(s.at)) ?? []), s]);
      const days = [...byDay.values()].slice(0, 4).reverse().map((rows) => sessionLine(rows.reverse(), fmtDay));
      parts.push(`${name}: ${days.join(" | ")}`);
    }
    return `${head}. ${parts.join("; ")}.`;
  });
}
