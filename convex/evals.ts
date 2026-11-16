// Regression evals for the coach. The cases are past turns: the exact first request the coach
// sent (prompt, conversation, app state), kept by the X-ray. Each setup answers them again with
// the same tools, which are offered but never run, so nothing is written. Jev grades each answer
// and the reviewer component keeps the run, so a later run with the same label lists the cases
// that broke.
//
//   npx convex run evals:run '{"models":["anthropic/claude-haiku-5.5","anthropic/claude-sonnet-5.5"],"n":40}'
//   npx convex run evals:runs '{}'

import { generateText } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { Evaluator } from "./agentReviewClient";
import { replayTools } from "./agent";
import { INSTRUCTIONS } from "./coachPrompt";

const SUITE = "coach-first-step";
const JUDGE = process.env.COACH_EVAL_JUDGE ?? "typesafe/jev-1.13";
// Jev routes well but grades long transcripts loosely (it passed a refusal to log squats), so the
// regression is graded by a strong model that says why; Jev stays available as a cheap judge.
const GRADER = process.env.COACH_EVAL_GRADER ?? "anthropic/claude-opus-5.5";
const evaluators = {
  jev: new Evaluator(components.agentReview, { judge: convexGateway.evaluationModel(JUDGE), judgeName: JUDGE }),
  llm: new Evaluator(components.agentReview, { llmJudge: convexGateway(GRADER), judgeName: GRADER }),
};

// What a good first reply does. Each is graded on its own; a case passes when all are yes.
const QUESTIONS = {
  rightAction:
    "The answer is a voice workout coach's reply to the last user message, given the conversation and the app state in that message. Did it take the right action: the right tool with the right values (exercise, reps, weight, duration), or no tool when none was needed, or a short question when the request was truly unclear?",
  truthful: "Is everything the answer says true according to the conversation and the app state? Claims about past sets, records or totals must match the state.",
  expected:
    "If the case gives an expectation, does the answer meet it? If there is no expectation, answer yes.",
  speakable:
    "If the answer only calls lookup tools (findExercises, getHistory and the like) and says nothing, it is a first step and its words come after the lookup: answer yes. Otherwise: the answer is spoken aloud mid-workout. Is it short and plain enough for that: one to three short sentences, or a little longer only when the user asked for a plan or an explanation?",
} as const;

type Case = { id: string; at: number; system: string; messages: Array<{ role: "user" | "assistant"; content: string }>; expect?: string };

/** A model trace's first request as a case, or null if it isn't one. */
function caseOf(t: Doc<"traces">): Case | null {
  if (t.kind !== "model") return null;
  let d: any;
  try {
    d = JSON.parse(t.detail);
  } catch {
    return null;
  }
  if (d.step !== 0 || d.reused || !d.request?.messages?.length) return null;
  const messages = (d.request.messages as Array<{ role: string; text: string }>)
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim())
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.text }));
  if (messages.at(-1)?.role !== "user") return null;
  return { id: t._id, at: t.at, system: d.request.system, messages };
}

/** The pinned cases (pin), then the newest first requests the X-ray kept in full, oldest first. */
export const cases = internalQuery({
  args: { n: v.number() },
  returns: v.array(v.any()),
  handler: async (ctx, { n }): Promise<Case[]> => {
    const pinned: Case[] = [];
    for (const p of await ctx.db.query("evalPins").collect()) {
      const t = await ctx.db.get(p.traceId);
      const c = t && caseOf(t);
      if (!c) continue;
      const fix = (s: string) => (p.replace ?? []).reduce((acc, r) => acc.split(r.from).join(r.to), s);
      pinned.push({ ...c, messages: c.messages.map((m) => ({ ...m, content: fix(m.content) })), expect: p.expect });
    }
    const out: Case[] = [];
    let scanned = 0;
    for await (const t of ctx.db.query("traces").order("desc")) {
      if (out.length >= n || ++scanned > 20_000) break;
      const c = caseOf(t);
      if (c && !pinned.some((p) => p.id === c.id)) out.push(c);
    }
    return [...pinned, ...out.reverse()];
  },
});

/**
 * Keep a turn as a regression case: every run replays it and checks `expect`. `replace` turns
 * text in the old request into how today's app state writes it.
 *   npx convex run evals:pin '{"traceId":"...","expect":"...","replace":[{"from":"(60m)","to":"(1 hr)"}]}'
 */
export const pin = internalMutation({
  args: { traceId: v.id("traces"), expect: v.string(), replace: v.optional(v.array(v.object({ from: v.string(), to: v.string() }))) },
  returns: v.null(),
  handler: async (ctx, a) => {
    const t = await ctx.db.get(a.traceId);
    if (!t || !caseOf(t)) throw new Error("not a model trace with a first request");
    const old = await ctx.db.query("evalPins").withIndex("by_trace", (q) => q.eq("traceId", a.traceId)).first();
    if (old) await ctx.db.patch(old._id, { ...a, at: Date.now() });
    else await ctx.db.insert("evalPins", { ...a, at: Date.now() });
    return null;
  },
});

/** What a judge sees: the last stretch of the conversation (the last message holds the state). */
function stateOf(c: Case) {
  return {
    conversation: c.messages.slice(-9).map((m) => `${m.role === "user" ? "user" : "coach"}: ${m.content.slice(0, 6000)}`),
    ...(c.expect ? { expectation: c.expect } : {}),
  };
}

// The prompt the coach sends today, so a run measures today's setup on past situations.
const PROMPT_VERSION = (() => {
  let h = 0;
  for (let i = 0; i < INSTRUCTIONS.length; i++) h = (h * 31 + INSTRUCTIONS.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
})();

/** A past request in today's form: today's prompt, and state inside <app_state> tags. */
function current(c: Case): Case {
  const OLD = "\n[From the app, not the user. Current state:]\n";
  return {
    ...c,
    system: INSTRUCTIONS,
    messages: c.messages.map((m) => {
      if (m.role !== "user" || !m.content.includes(OLD)) return m;
      const [said, state] = m.content.split(OLD);
      return { ...m, content: `${said}\n<app_state>\n${state.trim()}\n</app_state>` };
    }),
  };
}

async function answer(model: string, c: Case) {
  const t0 = Date.now();
  const r = await generateText({
    model: convexGateway.messages(model),
    system: c.system,
    messages: c.messages,
    tools: replayTools as any,
    maxOutputTokens: 1024,
    providerOptions: { anthropic: { effort: "low", ...(model.includes("haiku") || (model.includes("sonnet-5.5") && process.env.COACH_STRONG_THINKING !== "on") ? { thinking: { type: "disabled" } } : {}) } },
  });
  const calls = r.toolCalls.map((t: any) => `→ ${t.toolName}(${JSON.stringify(t.input)})`);
  return { output: [r.text.trim() ? `says: "${r.text.trim()}"` : "says nothing", ...calls].join("\n"), ms: Date.now() - t0 };
}

export const run = internalAction({
  args: { models: v.array(v.string()), n: v.optional(v.number()), note: v.optional(v.string()), judge: v.optional(v.union(v.literal("jev"), v.literal("llm"))) },
  returns: v.any(),
  handler: async (ctx, { models, n, note, judge }) => {
    const evaluator = evaluators[judge ?? "llm"];
    const all: Case[] = (await ctx.runQuery(internal.evals.cases, { n: n ?? 40 })).map(current);
    const out: Record<string, unknown> = { cases: all.length };
    for (const model of models) {
      const graded: Array<{ id: string; state: Record<string, unknown>; output: string; ms: number }> = [];
      const queue = [...all];
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          for (let c = queue.shift(); c; c = queue.shift()) {
            try {
              const a = await answer(model, c);
              graded.push({ id: c.id, state: stateOf(c), ...a });
            } catch (e) {
              console.warn(`eval: ${model} failed on ${c.id}: ${e instanceof Error ? e.message : e}`);
            }
          }
        }),
      );
      const ms = graded.map((g) => g.ms).sort((a, b) => a - b);
      const r = await evaluator.grade(ctx, { suite: judge === "jev" ? `${SUITE}:jev` : SUITE, label: `${model} prompt:${PROMPT_VERSION}`, cases: graded, questions: QUESTIONS, ...(note ? { note } : {}) });
      out[model] = { ...r, answered: graded.length, medianMs: ms[Math.floor(ms.length / 2)] };
    }
    return out;
  },
});

export const runs = internalQuery({
  args: { label: v.optional(v.string()) },
  returns: v.array(v.any()),
  handler: async (ctx, { label }) => await ctx.runQuery(components.agentReview.lib.evalRuns, { suite: SUITE, ...(label ? { label } : {}) }),
});

/** Where two runs disagree: the cases one passed and the other failed, with both answers. */
export const diff = internalQuery({
  args: { a: v.string(), b: v.string() },
  returns: v.any(),
  handler: async (ctx, { a, b }) => {
    const ra = await ctx.runQuery(components.agentReview.lib.evalResults, { runId: a as any });
    const rb = new Map((await ctx.runQuery(components.agentReview.lib.evalResults, { runId: b as any })).map((r: any) => [r.caseId, r]));
    const out = [];
    for (const x of ra) {
      const y: any = rb.get(x.caseId);
      if (!y || x.pass === y.pass) continue;
      const t = await ctx.db.get(x.caseId as any);
      const said = t ? (JSON.parse((t as any).detail).request.messages.at(-1).text as string).split("<app_state>")[0].trim() : "?";
      out.push({ said: said.slice(0, 200), [`a ${x.pass ? "pass" : "fail"}`]: { output: x.output, answers: x.answers, reasons: x.reasons }, [`b ${y.pass ? "pass" : "fail"}`]: { output: y.output, answers: y.answers, reasons: y.reasons } });
    }
    return out;
  },
});

/** The cases of a run, as the turns the coach's first call sent (the X-ray's rendering of them). */
export const routingCases = internalQuery({
  args: { ids: v.array(v.string()) },
  returns: v.array(v.any()),
  handler: async (ctx, { ids }) => {
    const out = [];
    for (const id of ids) {
      const t: any = await ctx.db.get(id as any);
      if (!t) continue;
      const messages = (JSON.parse(t.detail).request.messages as Array<{ role: string; text: string }>)
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({ role: m.role as "user" | "assistant", text: m.text }));
      out.push({ id, at: t.at, turns: messages });
    }
    return out;
  },
});

/** The half a case falls in: tune Jev's question on "tune", report on "held". Fixed by the case's id. */
function halfOf(id: string): "tune" | "held" {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (h >>> 0) % 2 === 0 ? "tune" : "held";
}

/**
 * How a Jev-routed setup would score: each case takes the strong run's result when Jev sends it
 * there. Jev reads each case through the router's own askJev, so this measures what runs live.
 *   npx convex run evals:routedScore '{"fastRun":"…","strongRun":"…","setup":"baseline","threshold":0.5}'
 */
export const routedScore = internalAction({
  args: {
    fastRun: v.string(),
    strongRun: v.string(),
    setup: v.optional(v.string()),
    threshold: v.optional(v.number()),
    rows: v.optional(v.boolean()),
  },
  returns: v.any(),
  handler: async (ctx, { fastRun, strongRun, setup, threshold, rows }) => {
    const { askJev, jevInput, SETUPS, SETUP, THRESHOLD } = await import("./router");
    const at = threshold ?? THRESHOLD;
    const fast = new Map<string, any>((await ctx.runQuery(components.agentReview.lib.evalResults, { runId: fastRun as any })).map((r: any) => [r.caseId, r]));
    const strong = new Map<string, any>((await ctx.runQuery(components.agentReview.lib.evalResults, { runId: strongRun as any })).map((r: any) => [r.caseId, r]));
    const all: Array<{ id: string; turns: any[] }> = await ctx.runQuery(internal.evals.routingCases, { ids: [...fast.keys()].filter((id) => strong.has(id)) });
    const score = () => ({ total: 0, toStrong: 0, passed: 0, rightAction: 0 });
    const halves = { tune: score(), held: score() };
    const ms: number[] = [];
    const missed: string[] = [];
    const out: any[] = [];
    for (const c of all) {
      const f = fast.get(c.id), st = strong.get(c.id);
      const said = String(c.turns.at(-1)?.text ?? "").split(/<app_state>|\n\[From the app/)[0].trim().slice(0, 80);
      let verdict;
      try {
        verdict = await askJev(c.turns, { setup });
      } catch (e) {
        console.warn(`routedScore: Jev failed on ${c.id}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      ms.push(verdict.ms);
      const toStrong = verdict.p >= at;
      const pick = toStrong ? st : f;
      const h = halves[halfOf(c.id)];
      h.total++;
      if (toStrong) h.toStrong++;
      if (pick.pass) h.passed++;
      if (pick.answers.rightAction >= 0.5) h.rightAction++;
      if (!toStrong && f.answers.rightAction < 0.5 && st.answers.rightAction >= 0.5) missed.push(`${verdict.p.toFixed(2)} ${said}`);
      if (rows)
        out.push({ id: c.id, half: halfOf(c.id), said, input: jevInput(c.turns, (SETUPS[setup ?? SETUP] ?? SETUPS.reason).withState), answers: verdict.answers, ms: verdict.ms, fast: { pass: f.pass, right: f.answers.rightAction >= 0.5 }, strong: { pass: st.pass, right: st.answers.rightAction >= 0.5 } });
    }
    ms.sort((a, b) => a - b);
    return {
      setup: setup ?? SETUP,
      threshold: at,
      ...halves,
      jevMedianMs: ms[Math.floor(ms.length / 2)],
      jevP90Ms: ms[Math.floor(ms.length * 0.9)],
      haikuWrongJevKeptOnHaiku: missed,
      ...(rows ? { rows: out } : {}),
    };
  },
});
