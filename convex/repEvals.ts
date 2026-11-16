// Rep-count regressions. The cases are logged sets the camera counted (convex/reps.ts,
// repLabels): what the camera counted next to what the user counted, either because they
// corrected it ("no, that was 8") or let it stand. The phone's rep counter runs on the phone, so
// the server can't replay it; each pose engine and app build is scored on the sets it counted,
// and the run is kept by the agentReview component like the coach's evals (convex/evals.ts).
//
//   npx convex run repEvals:run '{}'        score every engine@build with new labels
//   npx convex run repEvals:runs '{}'       the runs, newest first
//
// A run's label is "engine@build", so each build gets its own accuracy; `run` also compares each
// engine's newest build with its previous one and lists the engines that got worse. Within one
// label, a case that passed and now fails (a count later corrected) is the component's regression.

import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { internalAction, internalQuery } from "./_generated/server";
import { Evaluator } from "./agentReviewClient";

const SUITE = "rep-count";
const evaluator = new Evaluator(components.agentReview, { judgeName: "count-match" });
/** An engine's newest build is a regression when its exact rate drops this much from the build before. */
const DROP = 0.05;

const vCase = v.object({
  id: v.string(),
  engine: v.string(),
  build: v.string(),
  exercise: v.string(),
  camera: v.number(),
  user: v.number(),
  how: v.union(v.literal("logged"), v.literal("corrected")),
  at: v.number(),
});

/** Every label, newest first (all users: this is the developer's view). */
export const cases = internalQuery({
  args: { limit: v.optional(v.number()) },
  returns: v.array(vCase),
  handler: async (ctx, { limit }) => {
    const rows = await ctx.db
      .query("repLabels")
      .withIndex("by_at")
      .order("desc")
      .take(Math.max(1, Math.min(Math.floor(limit ?? 2000), 4000)));
    return rows.map((l) => ({
      id: l._id,
      engine: l.engine,
      build: l.build ?? "unknown",
      exercise: l.exercise,
      camera: l.countedByCamera,
      user: l.countedByUser,
      how: l.how,
      at: l.at,
    }));
  },
});

type Case = { id: string; engine: string; build: string; exercise: string; camera: number; user: number; how: "logged" | "corrected"; at: number };

function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}

export const run = internalAction({
  args: {
    // Score again even when the labels haven't changed since the last run.
    force: v.optional(v.boolean()),
    engine: v.optional(v.string()),
    note: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, { force, engine, note }) => {
    const all: Case[] = await ctx.runQuery(internal.repEvals.cases, {});
    const groups = new Map<string, Case[]>();
    for (const c of all) {
      if (engine && c.engine !== engine) continue;
      const key = `${c.engine}@${c.build}`;
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    const prior: any[] = await evaluator.runs(ctx, SUITE);
    const scored: Record<string, unknown> = {};
    for (const [label, cs] of groups) {
      // The note carries a fingerprint of the labels, so an unchanged set isn't recorded twice.
      const print = `labels:${hash(cs.map((c) => `${c.id}:${c.camera}:${c.user}`).sort().join(","))}`;
      const last = prior.find((r) => r.label === label);
      if (!force && last?.note?.includes(print)) {
        scored[label] = { skipped: "no new labels", runId: last._id };
        continue;
      }
      const r = await evaluator.record(ctx, {
        suite: SUITE,
        label,
        note: [note, `${cs.filter((c) => c.how === "corrected").length} corrected of ${cs.length}`, print].filter(Boolean).join(" | "),
        results: cs.map((c) => ({
          caseId: c.id,
          output: `${c.exercise}: camera ${c.camera}, user ${c.user} (${c.how})`,
          answers: { exact: c.camera === c.user ? 1 : 0, withinOne: Math.abs(c.camera - c.user) <= 1 ? 1 : 0 },
        })),
      });
      scored[label] = { ...r, cases: cs.length };
    }
    return { scored, trend: await trend(ctx, engine) };
  },
});

/** Each engine's builds in the order they were scored, with the newest compared to the one before. */
async function trend(ctx: Parameters<typeof evaluator.runs>[0], engine?: string) {
  const rows: any[] = await ctx.runQuery(components.agentReview.lib.evalRuns, { suite: SUITE, limit: 200 });
  // Newest run per label, oldest label first.
  const latest = new Map<string, any>();
  for (const r of rows) if (!latest.has(r.label)) latest.set(r.label, r);
  const byEngine = new Map<string, Array<{ build: string; cases: number; exact: number; withinOne: number; at: number }>>();
  for (const r of [...latest.values()].sort((a, b) => a._creationTime - b._creationTime)) {
    const at = r.label.lastIndexOf("@");
    const e = r.label.slice(0, at);
    if (engine && e !== engine) continue;
    byEngine.set(e, [
      ...(byEngine.get(e) ?? []),
      { build: r.label.slice(at + 1), cases: r.cases, exact: r.scores.exact ?? 0, withinOne: r.scores.withinOne ?? 0, at: r._creationTime },
    ]);
  }
  return [...byEngine].map(([e, builds]) => {
    const [prev, now] = builds.slice(-2).length === 2 ? builds.slice(-2) : [null, builds.at(-1)!];
    return {
      engine: e,
      builds,
      regressed: prev ? now.exact < prev.exact - DROP : false,
      ...(prev ? { change: `${prev.build} ${Math.round(prev.exact * 100)}% → ${now.build} ${Math.round(now.exact * 100)}% exact` } : {}),
    };
  });
}

export const runs = internalQuery({
  args: { label: v.optional(v.string()) },
  returns: v.array(v.any()),
  handler: async (ctx, { label }) => await ctx.runQuery(components.agentReview.lib.evalRuns, { suite: SUITE, ...(label ? { label } : {}) }),
});
