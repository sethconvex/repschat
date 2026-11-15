// The app's side of the agentReview component (convex/agentReview). The app renders its own
// transcripts as items and says what good looks like; the reviewer reads them in batches with
// a model, and the component keeps the findings across runs.
//
//   const reviewer = new Reviewer(components.agentReview, { model, guide });
//   await reviewer.review(ctx, { source: "coach", from, to, items });
//
// The improvement loop: the reviewer files findings by fingerprint; a developer (or a coding
// agent) fixes the system behind one and marks it fixed; later runs that see it again mark it
// regressed. Each run's counts per 100 items is the trend.

import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import type { ActionCtx } from "./_generated/server";
import type { components } from "./_generated/api";

export type ReviewItem = { id: string; at: number; text: string };

type Component = typeof components.agentReview;

const KINDS = ["error", "slow", "wasted", "confusing", "missed"] as const;

const Found = z.object({
  summary: z.string().describe("Two or three sentences: how the agent did over these items, and the biggest problem."),
  findings: z.array(
    z.object({
      fingerprint: z.string().describe("A short kebab-case name for the problem. Reuse a known fingerprint when it's the same problem."),
      kind: z.enum(KINDS),
      severity: z.number().int().min(1).max(3).describe("3: wrong for the user (bad data, wrong action, lost words). 2: noticeably slow or confusing. 1: minor."),
      title: z.string().describe("One sentence a developer reads in a list."),
      cause: z.string().describe("What in the system produced it: the code path, prompt example, missing state or race. Name it."),
      fix: z.string().describe("The system-level change that stops the whole class, not a sentence added to the prompt for this case."),
      examples: z.array(z.object({ itemId: z.string(), quote: z.string().describe("The lines that show it, copied from the item.") })),
    }),
  ),
});

const INSTRUCTIONS = `You review an AI agent's recent conversations to find where it went wrong and where it could be faster. Each item is one turn of the agent, with what the user said, what the agent did (model calls, tool calls, their timings) and what it said back.

Find real problems, with evidence from the items:
- error: it did or said the wrong thing (wrong tool, wrong data written, answered a question nobody asked, contradicted the state it was given).
- slow: the user waited longer than needed. Use the timings. Say which step took the time and why.
- wasted: model calls, tool calls or words that added nothing.
- confusing: the user could not tell what happened, or had to repeat themselves.
- missed: something the agent should have done and didn't.

For each, name the cause in the system and a fix that removes the whole class of problem. Fixes that add a special-case sentence to the prompt are not fixes; look for the example, field, state or race that made the model or code choose wrong.

Group the same problem across items under one finding. Reuse a known fingerprint when a problem matches one. Skip anything you can't support with a quote. It's fine to report nothing.`;

export class Reviewer {
  constructor(
    private component: Component,
    private opts: {
      /** The model that reviews. A strong one: it reads many turns at once. */
      model: LanguageModel;
      modelName: string;
      /** What the agent is for and what good looks like, in the app's words. */
      guide: string;
      /** Characters of items per model call. */
      batchChars?: number;
    },
  ) {}

  /** How far `source` has been reviewed (ms). Review items newer than this. */
  async cursor(ctx: ActionCtx, source: string): Promise<number> {
    return await ctx.runQuery(this.component.lib.cursor, { source });
  }

  /** Review items from (from, to] and record what was found. Returns the run's summaries. */
  async review(ctx: ActionCtx, a: { source: string; from: number; to: number; items: ReviewItem[] }) {
    const max = this.opts.batchChars ?? 120_000;
    const batches: ReviewItem[][] = [[]];
    let size = 0;
    for (const it of a.items) {
      if (size + it.text.length > max && batches[batches.length - 1].length) {
        batches.push([]);
        size = 0;
      }
      batches[batches.length - 1].push(it);
      size += it.text.length;
    }
    const out = [];
    let batchFrom = a.from;
    for (const batch of batches) {
      if (!batch.length) continue;
      // Fetched per batch, so a later batch reuses the fingerprints an earlier one filed.
      const known = await ctx.runQuery(this.component.lib.known, { source: a.source });
      const t0 = Date.now();
      const atOf = new Map(batch.map((i) => [i.id, i.at]));
      const r = await generateText({
        model: this.opts.model,
        output: Output.object({ schema: Found }),
        system: `${INSTRUCTIONS}\n\nAbout this agent:\n${this.opts.guide}`,
        prompt: [
          known.length
            ? `Known findings (fingerprint, kind, status, times seen: title):\n${known.map((k) => `- ${k.fingerprint} (${k.kind}, ${k.status}, ${k.seen}): ${k.title}`).join("\n")}`
            : "No known findings yet.",
          ...batch.map((i) => `=== item ${i.id} ===\n${i.text}`),
        ].join("\n\n"),
      });
      const found = r.output;
      const batchTo = Math.max(...batch.map((i) => i.at));
      const saved = await ctx.runMutation(this.component.lib.record, {
        source: a.source,
        from: batchFrom,
        to: batches.length === 1 ? a.to : batchTo,
        items: batch.length,
        model: this.opts.modelName,
        ms: Date.now() - t0,
        inputTokens: r.usage.inputTokens,
        outputTokens: r.usage.outputTokens,
        summary: found.summary,
        findings: found.findings.map((f) => ({
          ...f,
          examples: f.examples.filter((e) => atOf.has(e.itemId)).map((e) => ({ ...e, at: atOf.get(e.itemId)! })),
        })),
      });
      batchFrom = batchTo;
      out.push({ ...saved, summary: found.summary, findings: found.findings.length });
    }
    return out;
  }

  findings(ctx: ActionCtx, a: { source: string; status?: "open" | "fixing" | "fixed" | "regressed" | "wontfix"; limit?: number }) {
    return ctx.runQuery(this.component.lib.findings, a);
  }

  setStatus(ctx: ActionCtx, a: { source: string; fingerprint: string; status: "open" | "fixing" | "fixed" | "regressed" | "wontfix"; note?: string }) {
    return ctx.runMutation(this.component.lib.setStatus, a);
  }
}
