/// <reference types="vite/client" />
// convex-test over the whole coach backend, with the engine's components registered and the
// gateway swapped for a scripted model (convex/inbox/model.ts, `testing.model`).
//
// `settle` and `pumpUntil` are the engine's own helpers (src/vercel/log/agent.test.ts in the
// engine): fake time moves in small steps while functions run, so a tool sleeping in fake time
// finishes before a timeout set after it.

import type { LanguageModelV4, LanguageModelV4Content, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import agentLog from "@convex-dev/agent/log/test";
import workpool from "@convex-dev/workpool/test";
import workflow from "@convex-dev/workflow/test";
import aiBudget from "@convex-dev/ai-budget/test";
import { promptViolations } from "@convex-dev/agent/log";
import { convexTest } from "convex-test";
import { afterEach, vi } from "vitest";
import schema from "../convex/schema";
import { testing } from "../convex/inbox/model";
import { testing as classifier } from "../convex/inbox/classify";

// The fast classifier calls a model of its own; tests that want it script it (classifier.answer).
// Otherwise it would take the coach's scripted answers.
classifier.off = true;
import type { Id } from "../convex/_generated/dataModel";

const modules = import.meta.glob(["../convex/**/*.*s", "!../convex/**/*.test.*"]);

export type Step = LanguageModelV4Content[] | Error | { delay?: number; perWordMs?: number; answer: LanguageModelV4Content[] };

const USAGE = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toParts(content: LanguageModelV4Content[]): LanguageModelV4StreamPart[] {
  const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
  content.forEach((c, i) => {
    if (c.type === "text") {
      parts.push({ type: "text-start", id: `t${i}` });
      c.text.split(" ").forEach((w, j) => parts.push({ type: "text-delta", id: `t${i}`, delta: (j ? " " : "") + w }));
      parts.push({ type: "text-end", id: `t${i}` });
    } else parts.push(c as LanguageModelV4StreamPart);
  });
  const calls = content.some((c) => c.type === "tool-call");
  parts.push({ type: "finish", finishReason: { unified: calls ? "tool-calls" : "stop", raw: undefined }, usage: USAGE });
  return parts;
}

/**
 * A model that answers from a script, one step per call, and keeps each call's prompt. A race
 * (inbox/rules.ts, replyOptions) sends the same prompt to two models at the same moment: those
 * streams share one step and count as one call, and `models` lists both ("fast|strong").
 */
export function scripted() {
  const state = { steps: [] as Step[], calls: 0, prompts: [] as any[][], tools: [] as any[][], violations: [] as string[], models: [] as string[], at: [] as number[], options: [] as Array<{ model: string; providerOptions: unknown }> };
  let group: { key: string; at: number; step: Step | undefined; index: number; models: string[] } | null = null;
  const make = (modelId: string): LanguageModelV4 => ({
    specificationVersion: "v4",
    provider: "mock",
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("the coach streams");
    },
    doStream: async (options) => {
      state.options.push({ model: modelId, providerOptions: options.providerOptions });
      const key = JSON.stringify(options.prompt);
      let step: Step | undefined;
      if (group && group.key === key && Date.now() - group.at < 50 && !group.models.includes(modelId)) {
        group.models.push(modelId);
        state.models[group.index] = group.models.join("|");
        step = group.step;
      } else {
        state.prompts.push(options.prompt as any[]);
        state.tools.push((options.tools ?? []) as any[]);
        state.models.push(modelId);
        state.at.push(Date.now());
        for (const m of promptViolations(options.prompt as any[])) state.violations.push(`prompt ${state.prompts.length - 1}: ${m}`);
        step = state.steps[state.calls++];
        group = { key, at: Date.now(), step, index: state.models.length - 1, models: [modelId] };
      }
      if (!step) throw new Error(`script ran out at call ${state.calls - 1}`);
      if (step instanceof Error) throw step;
      const { delay = 0, perWordMs = 0, answer } = Array.isArray(step) ? { answer: step } : step;
      if (delay) await sleep(delay);
      const parts = toParts(answer);
      let i = 0;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(c) {
            if (i >= parts.length) return c.close();
            if (perWordMs && parts[i].type === "text-delta") await sleep(perWordMs);
            c.enqueue(parts[i++]);
          },
        }),
      };
    },
  });
  testing.model = make;
  return {
    state,
    set(steps: Step[]) {
      state.steps = steps;
      state.calls = 0;
      state.prompts = [];
      state.tools = [];
      state.models = [];
      state.at = [];
      group = null;
    },
    push(...steps: Step[]) {
      state.steps.push(...steps);
    },
    get calls() {
      return state.calls;
    },
    /** What model call i was sent, one line per part, without the app state. */
    sent(i: number): string[] {
      const p = state.prompts[i];
      if (!p) throw new Error(`no model call ${i}`);
      return p.flatMap((m: any) =>
        typeof m.content === "string"
          ? [`${m.role}: ${m.content.slice(0, 80)}`]
          : m.content.map((x: any) =>
              x.type === "text"
                ? `${m.role}: ${x.text.startsWith("<app_state>") ? "<app_state>" : x.text.slice(0, 120)}`
                : x.type === "tool-call"
                  ? `call ${x.toolName} ${x.toolCallId}`
                  : x.type === "tool-result"
                    ? `result ${x.toolCallId}: ${JSON.stringify(x.output?.value ?? x.output).slice(0, 120)}`
                    : x.type,
            ),
      );
    },
  };
}

export const say = (text: string): LanguageModelV4Content => ({ type: "text", text });
export const call = (toolCallId: string, toolName: string, input: unknown): LanguageModelV4Content => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

let last: ReturnType<typeof convexTest> | null = null;
// A test's scheduled work (a countdown's end, its reply) runs in fake time after the test ends
// and would call the next test's scripted model (`testing.model` is one global). Finish it while
// fake timers are still on: vitest.config.ts runs hooks in the order they're registered, and
// this one is registered when a test file imports the harness, before the file's own afterEach.
afterEach(async () => {
  const t = last;
  last = null;
  if (!t || !vi.isFakeTimers()) return;
  try {
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
  } catch {
    // Its script ran out, or a step failed: it's finished either way.
  }
});

export function setup() {
  // The coach's other model calls (timerFlow's form cues, the planner) use the real gateway.
  // Tests never reach the network: those calls fail fast, as a gateway outage would.
  vi.stubGlobal("fetch", async (url: any) => {
    throw new Error(`no network in tests: ${String(url).slice(0, 60)}`);
  });
  const t = convexTest(schema, modules);
  last = t;
  agentLog.register(t as any, "agentLog");
  workpool.register(t as any, "agentLogPool");
  workflow.register(t as any, "workflow");
  aiBudget.register(t as any, "aiBudget");
  return t;
}
export type T = ReturnType<typeof setup>;

export async function newUser(t: T): Promise<Id<"users">> {
  return await t.run(async (ctx) => await ctx.db.insert("users", {}));
}

export async function settle(t: T) {
  for (let i = 0; i < 10_000; i++) {
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(25), 100_000);
    if (vi.getTimerCount() === 0) return;
    await vi.advanceTimersToNextTimerAsync();
  }
  throw new Error("settle: timers kept firing");
}

export async function pumpUntil(done: () => Promise<boolean>, what: string, maxMs = 120_000) {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 20) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(20);
  }
  throw new Error(`pumpUntil: ${what} didn't happen within ${maxMs} ms`);
}
