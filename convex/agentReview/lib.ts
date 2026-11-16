import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { vKind, vStatus } from "./schema";

const EXAMPLES_KEPT = 8;

/** How far `source` has been reviewed (ms), or 0. */
export const cursor = query({
  args: { source: v.string() },
  returns: v.number(),
  handler: async (ctx, { source }) =>
    (await ctx.db.query("cursors").withIndex("by_source", (q) => q.eq("source", source)).unique())?.reviewedTo ?? 0,
});

/** The findings the reviewer should know about, so it reuses their fingerprints. */
export const known = query({
  args: { source: v.string(), limit: v.optional(v.number()) },
  returns: v.array(v.object({ fingerprint: v.string(), kind: v.string(), title: v.string(), status: v.string(), seen: v.number() })),
  handler: async (ctx, { source, limit }) => {
    const rows = await ctx.db
      .query("findings")
      .withIndex("by_fingerprint", (q) => q.eq("source", source))
      .take(500);
    return rows
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, limit ?? 150)
      .map((f) => ({ fingerprint: f.fingerprint, kind: f.kind, title: f.title, status: f.status, seen: f.seen }));
  },
});

const vFound = v.object({
  fingerprint: v.string(),
  kind: vKind,
  severity: v.number(),
  title: v.string(),
  cause: v.string(),
  fix: v.string(),
  examples: v.array(v.object({ itemId: v.string(), at: v.number(), quote: v.string() })),
});

/** Save one review: the run, its findings merged into the known ones, and the new cursor. */
export const record = mutation({
  args: {
    source: v.string(),
    from: v.number(),
    to: v.number(),
    items: v.number(),
    model: v.string(),
    ms: v.number(),
    inputTokens: v.optional(v.number()),
    outputTokens: v.optional(v.number()),
    summary: v.string(),
    findings: v.array(vFound),
  },
  returns: v.object({ runId: v.id("runs"), newFindings: v.number(), regressions: v.number() }),
  handler: async (ctx, a) => {
    const counts: Record<string, number> = {};
    for (const f of a.findings) counts[f.kind] = (counts[f.kind] ?? 0) + f.examples.length;
    const runId = await ctx.db.insert("runs", {
      source: a.source, from: a.from, to: a.to, items: a.items, model: a.model, ms: a.ms,
      inputTokens: a.inputTokens, outputTokens: a.outputTokens, summary: a.summary,
      counts, newFindings: 0, regressions: 0,
    });
    let newFindings = 0, regressions = 0;
    const now = Date.now();
    for (const f of a.findings) {
      const fingerprint = f.fingerprint.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
      const n = Math.max(1, f.examples.length);
      const old = await ctx.db
        .query("findings")
        .withIndex("by_fingerprint", (q) => q.eq("source", a.source).eq("fingerprint", fingerprint))
        .unique();
      let id;
      if (old) {
        // Seen again after it was marked fixed: the fix didn't hold.
        const back = old.status === "fixed" && (old.fixedAt ?? 0) < a.from;
        if (back) regressions++;
        await ctx.db.patch(old._id, {
          lastSeen: now,
          seen: old.seen + n,
          severity: Math.max(old.severity, f.severity),
          ...(back ? { status: "regressed" as const } : {}),
        });
        id = old._id;
      } else {
        newFindings++;
        id = await ctx.db.insert("findings", {
          source: a.source, fingerprint, kind: f.kind, severity: f.severity, title: f.title,
          cause: f.cause, fix: f.fix, status: "open", firstSeen: now, lastSeen: now, seen: n,
        });
      }
      for (const e of f.examples) await ctx.db.insert("examples", { findingId: id, runId, itemId: e.itemId, at: e.at, quote: e.quote.slice(0, 600) });
      const ex = await ctx.db.query("examples").withIndex("by_finding", (q) => q.eq("findingId", id)).order("desc").collect();
      for (const e of ex.slice(EXAMPLES_KEPT)) await ctx.db.delete(e._id);
    }
    await ctx.db.patch(runId, { newFindings, regressions });
    const c = await ctx.db.query("cursors").withIndex("by_source", (q) => q.eq("source", a.source)).unique();
    if (c) await ctx.db.patch(c._id, { reviewedTo: Math.max(c.reviewedTo, a.to) });
    else await ctx.db.insert("cursors", { source: a.source, reviewedTo: a.to });
    return { runId, newFindings, regressions };
  },
});

/** Findings with their examples, worst and most seen first. */
export const findings = query({
  args: { source: v.string(), status: v.optional(vStatus), limit: v.optional(v.number()) },
  returns: v.array(v.any()),
  handler: async (ctx, { source, status, limit }) => {
    const rows = status
      ? await ctx.db.query("findings").withIndex("by_status", (q) => q.eq("source", source).eq("status", status)).take(300)
      : await ctx.db.query("findings").withIndex("by_fingerprint", (q) => q.eq("source", source)).take(300);
    rows.sort((a, b) => b.severity - a.severity || b.seen - a.seen);
    return await Promise.all(
      rows.slice(0, limit ?? 50).map(async (f) => ({
        ...f,
        examples: await ctx.db.query("examples").withIndex("by_finding", (q) => q.eq("findingId", f._id)).order("desc").take(EXAMPLES_KEPT),
      })),
    );
  },
});

/** Mark a finding as being fixed, fixed (from now on, seeing it again is a regression), or won't fix. */
export const setStatus = mutation({
  args: { source: v.string(), fingerprint: v.string(), status: vStatus, note: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { source, fingerprint, status, note }) => {
    const f = await ctx.db
      .query("findings")
      .withIndex("by_fingerprint", (q) => q.eq("source", source).eq("fingerprint", fingerprint))
      .unique();
    if (!f) throw new Error(`no finding ${fingerprint}`);
    await ctx.db.patch(f._id, { status, ...(note !== undefined ? { note } : {}), ...(status === "fixed" ? { fixedAt: Date.now() } : {}) });
    return null;
  },
});

/** Recent runs, newest first: the trend of problems per item. */
export const runs = query({
  args: { source: v.string(), limit: v.optional(v.number()) },
  returns: v.array(v.any()),
  handler: async (ctx, { source, limit }) =>
    await ctx.db.query("runs").withIndex("by_source", (q) => q.eq("source", source)).order("desc").take(limit ?? 20),
});

/** Save a graded eval run and say which cases regressed since the last run with its label. */
export const recordEval = mutation({
  args: {
    suite: v.string(),
    label: v.string(),
    judge: v.string(),
    ms: v.number(),
    note: v.optional(v.string()),
    results: v.array(
      v.object({ caseId: v.string(), output: v.string(), answers: v.record(v.string(), v.number()), pass: v.boolean(), reasons: v.optional(v.string()), ms: v.optional(v.number()) }),
    ),
  },
  returns: v.object({ runId: v.id("evalRuns"), passed: v.number(), scores: v.record(v.string(), v.number()), regressions: v.array(v.string()) }),
  handler: async (ctx, a) => {
    // Grades from different judges don't compare: the last run with this label and judge.
    const last = (
      await ctx.db
        .query("evalRuns")
        .withIndex("by_suite_label", (q) => q.eq("suite", a.suite).eq("label", a.label))
        .order("desc")
        .take(20)
    ).find((r) => r.judge === a.judge);
    const passedBefore = new Set<string>();
    if (last) {
      for (const r of await ctx.db.query("evalResults").withIndex("by_run", (q) => q.eq("runId", last._id)).collect()) {
        if (r.pass) passedBefore.add(r.caseId);
      }
    }
    const regressions = a.results.filter((r) => !r.pass && passedBefore.has(r.caseId)).map((r) => r.caseId);
    const scores: Record<string, number> = {};
    for (const r of a.results) for (const [q, p] of Object.entries(r.answers)) scores[q] = (scores[q] ?? 0) + p / a.results.length;
    const passed = a.results.filter((r) => r.pass).length;
    const runId = await ctx.db.insert("evalRuns", {
      suite: a.suite,
      label: a.label,
      judge: a.judge,
      cases: a.results.length,
      ms: a.ms,
      scores,
      passed,
      regressions,
      ...(a.note ? { note: a.note } : {}),
    });
    for (const r of a.results) await ctx.db.insert("evalResults", { runId, ...r });
    return { runId, passed, scores, regressions };
  },
});

/** Eval runs of a suite, newest first, optionally for one label. */
export const evalRuns = query({
  args: { suite: v.string(), label: v.optional(v.string()), limit: v.optional(v.number()) },
  returns: v.array(v.any()),
  handler: async (ctx, { suite, label, limit }) => {
    const q = label
      ? ctx.db.query("evalRuns").withIndex("by_suite_label", (q) => q.eq("suite", suite).eq("label", label))
      : ctx.db.query("evalRuns").withIndex("by_suite_label", (q) => q.eq("suite", suite));
    const rows = await q.order("desc").take(limit ?? 20);
    return rows.sort((a, b) => b._creationTime - a._creationTime);
  },
});

/** One run's graded cases. */
export const evalResults = query({
  args: { runId: v.id("evalRuns") },
  returns: v.array(v.any()),
  handler: async (ctx, { runId }) => await ctx.db.query("evalResults").withIndex("by_run", (q) => q.eq("runId", runId)).collect(),
});
