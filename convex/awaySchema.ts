// Tables for what the coach does while the user is away (convex/planner.ts, convex/health.ts)
// and for watch links (convex/watch.ts). Spread into schema.ts; kept here so the spike touches
// schema.ts in one line.

import { defineTable } from "convex/server";
import { v } from "convex/values";

/** One planned exercise. The same fields as a routine item, so a day can become a routine. */
export const vPlanItem = v.object({
  exercise: v.string(),
  sets: v.optional(v.number()),
  reps: v.optional(v.number()),
  weight: v.optional(v.number()),
  weightUnit: v.optional(v.string()),
  durationSec: v.optional(v.number()),
  restSec: v.optional(v.number()),
  perSide: v.optional(v.boolean()),
  notes: v.optional(v.string()),
});

export const vPlanDay = v.object({
  // The user's own calendar date, "2026-11-16".
  date: v.string(),
  kind: v.union(v.literal("train"), v.literal("light"), v.literal("rest")),
  title: v.string(),
  items: v.array(vPlanItem),
  notes: v.optional(v.string()),
});

export const awayTables = {
  // A week's plan, written Sunday evening by the planner. `weekOf` is the Monday it starts.
  weekPlans: defineTable({
    userId: v.id("users"),
    weekOf: v.string(),
    // Why the week looks the way it does, in a sentence or two (soreness, sleep, last week).
    why: v.string(),
    days: v.array(vPlanDay),
    model: v.string(),
    at: v.number(),
  }).index("by_user_week", ["userId", "weekOf"]),

  // One line a morning, said when the app opens ("Light day: your squats slowed on Thursday.").
  checkIns: defineTable({
    userId: v.id("users"),
    date: v.string(),
    text: v.string(),
    at: v.number(),
    // The app said it.
    heardAt: v.optional(v.number()),
    pushed: v.optional(v.boolean()),
  }).index("by_user_date", ["userId", "date"]),

  // What Apple Health knew about a day, sent by the phone (convex/health.ts). Optional input.
  dailyHealth: defineTable({
    userId: v.id("users"),
    date: v.string(),
    sleepHours: v.optional(v.number()),
    hrvMs: v.optional(v.number()),
    restingHr: v.optional(v.number()),
    at: v.number(),
  }).index("by_user_date", ["userId", "date"]),

  // A link someone can open to watch the user's session live (convex/watch.ts). The token is
  // kept only as its SHA-256.
  watchShares: defineTable({
    userId: v.id("users"),
    tokenHash: v.string(),
    // The only name the watcher sees.
    displayName: v.string(),
    // The transcript shown starts here: the open workout's start, or when the link was made.
    since: v.number(),
    createdAt: v.number(),
    expiresAt: v.number(),
    revokedAt: v.optional(v.number()),
    // Notes the watcher sent, for the rate limit.
    notes: v.number(),
    lastNoteAt: v.optional(v.number()),
  })
    .index("by_token", ["tokenHash"])
    .index("by_user_created", ["userId", "createdAt"]),
};
