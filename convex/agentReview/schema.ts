// An agent reviewer: a model reads the app's recent transcripts and records what went wrong
// or ran slow. Findings are kept by fingerprint across runs, so the same problem seen again is
// counted, not filed twice, and a problem marked fixed that comes back is flagged as regressed.
// Each run's counts are the trend: problems per 100 turns, falling as the agent improves.

import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const vKind = v.union(
  v.literal("error"), // did or said the wrong thing
  v.literal("slow"), // took longer than it needed to
  v.literal("wasted"), // spent calls, tokens or the user's time on nothing
  v.literal("confusing"), // the user couldn't tell what happened
  v.literal("missed"), // should have done something and didn't
);

export const vStatus = v.union(
  v.literal("open"),
  v.literal("fixing"),
  v.literal("fixed"),
  v.literal("regressed"),
  v.literal("wontfix"),
);

export default defineSchema({
  // How far each source's transcripts have been read.
  cursors: defineTable({ source: v.string(), reviewedTo: v.number() }).index("by_source", ["source"]),

  runs: defineTable({
    source: v.string(),
    from: v.number(),
    to: v.number(),
    items: v.number(),
    model: v.string(),
    ms: v.number(),
    inputTokens: v.optional(v.number()),
    outputTokens: v.optional(v.number()),
    summary: v.string(),
    // Findings this run saw, by kind, and how many were new or came back after a fix.
    counts: v.record(v.string(), v.number()),
    newFindings: v.number(),
    regressions: v.number(),
  }).index("by_source", ["source"]),

  findings: defineTable({
    source: v.string(),
    fingerprint: v.string(),
    kind: vKind,
    severity: v.number(),
    title: v.string(),
    // What in the system produced it, and the system-level change that would stop it.
    cause: v.string(),
    fix: v.string(),
    status: vStatus,
    note: v.optional(v.string()),
    firstSeen: v.number(),
    lastSeen: v.number(),
    // How many items showed it, over all runs.
    seen: v.number(),
    fixedAt: v.optional(v.number()),
  })
    .index("by_fingerprint", ["source", "fingerprint"])
    .index("by_status", ["source", "status", "lastSeen"]),

  // Where a finding was seen: the app's item id (a turn) and the words that show it.
  examples: defineTable({
    findingId: v.id("findings"),
    runId: v.id("runs"),
    itemId: v.string(),
    at: v.number(),
    quote: v.string(),
  }).index("by_finding", ["findingId", "at"]),
});
