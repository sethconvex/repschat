// The coach's conversation on the event-log engine (@convex-dev/agent/log). Each user has one
// thread: an append-only log with one inbox. Everything that reaches the conversation (words
// said or typed, a timer ending, the phone's answer, a stop) is an inbox item, and the engine's
// `advance` is the only function that writes the log. See PRESSURE-TEST.md for what this port
// found.
//
// Each tool's Convex kind says what calling it does:
// - query: a lookup, run inside the transaction that saved the model's answer.
// - mutation: a write, run in that same transaction, so exactly once.
// - a handle tool (startStopwatch, sayIf, lookAtCamera, readHeartRate): a mutation that starts
//   something that ends later and returns a handle at once, so the conversation goes on. Whatever
//   ends it calls `postHandleOutcome` (convex/inbox/handles.ts), which saves the outcome in the
//   thread and queues a `handleDone` event that handlers.ts answers with a model call. The
//   engine's own `start` tools make the turn wait for `addToolOutput`, and a stopwatch runs for
//   minutes while the coach keeps talking, so they aren't used.
//
// A countdown is a plain mutation: timerFlow.ts owns its cues and its end, and tells the thread
// when the end is near so the follow-up can start early. The turn rules in handlers.ts decide
// what each input does (convex/inbox/rules.ts runs them on the app's tables).
//
// QUIET tools: an answer with words that calls only such tools, and each succeeds, ends the turn
// with no model call after it (`stopWhen` below). The coach already said what happened.

import { Agent, tool, type ToolDef } from "@convex-dev/agent/log";
import { Workpool } from "@convex-dev/workpool";
import { zodToConvex } from "convex-helpers/server/zod4";
import { v } from "convex/values";
import type { z } from "zod";
import { components, internal } from "../_generated/api";
import type { DataModel } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import { INSTRUCTIONS } from "../coachPrompt";
import { readTools, waitTools, writeTools } from "../toolSpecs";
import { OWN_CLOCK } from "./handles";
import { callKey, coachModel, inflight } from "./model";
import { coachOn, coachOnStep, type CallInputs } from "./rules";

/** The agent's `model`: a call whose reply options named no model (model.ts, coachModel, gives it the fast one). */
const NO_MODEL = "default";

/** How often a model call saves its streamed text. The speaker reads only saved text (speech.ts). */
export const STREAM_MS = Number(process.env.COACH_STREAM_MS ?? 100);

type Spec = { description: string; inputSchema: z.ZodObject<any> };

/**
 * The tool's input as a Convex validator, and its description with each field's description
 * added: the engine declares tools to the model from Convex validators (toJsonSchema in
 * @convex-dev/agent/log), which carry no descriptions.
 */
function fromSpec(s: Spec) {
  const notes = Object.entries(s.inputSchema.shape as Record<string, z.ZodType>)
    .map(([name, f]) => [name, (f as any).description ?? (f as any).unwrap?.()?.description] as const)
    .filter(([, d]) => d)
    .map(([name, d]) => `- ${name}: ${d}`);
  return {
    inputSchema: zodToConvex(s.inputSchema) as any,
    description: notes.length ? `${s.description}\n\nFields:\n${notes.join("\n")}` : s.description,
  };
}

/**
 * Every tool's function gets the model's input plus the thread and the call's id (`vCall`). Only
 * those fields: the engine's info has more (`userId`, and `message` since build 9d46b514), and a
 * function's args validator rejects a field it doesn't declare.
 */
const withCall = (input: unknown, info: { toolCallId: string; threadId: string }) => ({ input, toolCallId: info.toolCallId, threadId: info.threadId });

const write = (name: keyof typeof writeTools, extra: Partial<Parameters<typeof tool>[0]> = {}): ToolDef =>
  tool({ ...fromSpec(writeTools[name]), mutation: (internal.inbox.tools as any)[name], argsFor: withCall, ...(extra as any) });
const read = (name: keyof typeof readTools): ToolDef =>
  tool({ ...fromSpec(readTools[name]), query: (internal.inbox.tools as any)[name], argsFor: withCall });

/**
 * An answer with words that calls only these needs no model call after their tools. One with no
 * words gets that call, since the user heard nothing.
 */
const QUIET = new Set(["logSet", "repeatLastSet", "editSet", "removeSet", "startTimer", "startStopwatch", "stopStopwatch", "extendTimer", "switchSides", "keepGoing", "cancelTimers", "logBodyWeight", "remember", "display", "camera"]);

/**
 * The old engine's `reply: false` rule as the agent's `stopWhen`: the latest answer has words,
 * and every tool it called is QUIET and didn't fail. The engine asks this once all of the
 * answer's tool calls have results. A write tool that fails returns "Failed: ..." (inbox/tools.ts,
 * `write`), which the old rule counted as a result like any other, so it ends the turn here too.
 * A throw was an error result, which the old rule didn't count; the engine hands `stopWhen` only
 * the result's value, with no sign it was an error, so `threw` reads it from the value: of the
 * QUIET tools only startTimer throws, when a routine times its own steps (handles.ts, OWN_CLOCK).
 */
const threw = (toolName: string, output: unknown) => toolName === "startTimer" && typeof output === "string" && output.includes(OWN_CLOCK);
export function quietStop({ steps }: { steps: Array<{ text: string; toolCalls: Array<{ toolName: string; toolCallId: string }>; toolResults: Array<{ toolCallId: string; output: unknown }> }> }) {
  const last = steps.at(-1);
  if (!last || last.text.trim() === "" || last.toolCalls.length === 0) return false;
  return last.toolCalls.every((c) => {
    const result = last.toolResults.find((r) => r.toolCallId === c.toolCallId);
    return QUIET.has(c.toolName) && !!result && !threw(c.toolName, result.output);
  });
}

/**
 * A handle tool (see the top of this file): its mutation returns the handle, and the model is
 * told what the old engine's `handle` option told it, in the same words (handleNote and
 * handleStartedText in the engine's core.ts): the result comes later, and the status tool checks
 * on it. `kind` is askPhone's, which serves two tools.
 */
function handleTool(spec: ReturnType<typeof fromSpec>, fn: any, handle: { status: string; starts: string }, kind?: "lookAtCamera" | "readHeartRate"): ToolDef {
  return tool({
    ...spec,
    effect: `Starts ${handle.starts}; the result is posted to this conversation when it finishes. Call ${handle.status} with the handle to check on it. Don't call this again to get the result.`,
    mutation: fn,
    argsFor: (input, info) => ({ ...withCall(input, info), ...(kind ? { kind } : {}) }),
  });
}

export const TOOLS: Record<string, ToolDef> = {
  ...Object.fromEntries((Object.keys(readTools) as (keyof typeof readTools)[]).map((n) => [n, read(n)])),
  ...Object.fromEntries(
    (Object.keys(writeTools) as (keyof typeof writeTools)[])
      .filter((n) => !["startTimer", "startStopwatch", "sayIf"].includes(n))
      .map((n) => [n, write(n, ["camera", "display", "cancelTimers"].includes(n) ? { idempotent: true } : {})]),
  ),
  // A plain write: timerFlow.ts says its end into the thread (see the top of this file).
  startTimer: tool({ ...fromSpec(writeTools.startTimer), mutation: internal.inbox.handles.startTimer, argsFor: withCall }),
  startStopwatch: handleTool(fromSpec(writeTools.startStopwatch), internal.inbox.handles.startStopwatch, { status: "stopwatchStatus", starts: "a stopwatch" }),
  sayIf: handleTool(fromSpec(writeTools.sayIf), internal.inbox.handles.sayIf, { status: "sayIfStatus", starts: "a check of those calls' results" }),
  lookAtCamera: handleTool(fromSpec(waitTools.lookAtCamera), internal.inbox.handles.askPhone, { status: "phoneRequestStatus", starts: "a request to the user's phone" }, "lookAtCamera"),
  readHeartRate: handleTool(fromSpec(waitTools.readHeartRate), internal.inbox.handles.askPhone, { status: "phoneRequestStatus", starts: "a request to the user's phone" }, "readHeartRate"),
  timerStatus: tool({
    description: "A countdown's state: how long is left, or what it logged when it ended.",
    inputSchema: { timerId: v.string() },
    query: internal.inbox.handles.timerStatus,
  }),
  stopwatchStatus: tool({
    description: "A stopwatch's state: how long it has run, or what it logged when it stopped.",
    inputSchema: { stopwatchId: v.string() },
    query: internal.inbox.handles.stopwatchStatus,
  }),
  sayIfStatus: tool({
    description: "Which sayIf case the app said, if any yet.",
    inputSchema: { sayIfId: v.string() },
    query: internal.inbox.handles.sayIfStatus,
  }),
  phoneRequestStatus: tool({
    description: "A request to the user's phone: waiting, answered with what it said, or timed out.",
    inputSchema: { requestId: v.string() },
    query: internal.inbox.handles.phoneRequestStatus,
  }),
};

// Annotated because `refs` points back at this module's exports.
export const coach: Agent<DataModel> = new Agent<DataModel>(components.agentLog, {
  // Every call's model is chosen by `prepareStep` (model.ts, coachModel). This id stands for "no
  // model given" there, for a call whose reply options named none: it gets the fast model.
  model: NO_MODEL,
  // The race (rules.ts, RACE), or the one model the reply named, built with the coach's
  // middleware. A model id from the reply options is `settings.model`; the draft options' carried
  // inputs are `runtimeContext`.
  prepareStep: async (step) =>
    ({ model: await coachModel(step.ctx as any, { ...step, model: step.model === NO_MODEL ? undefined : (step.model as string) }) }) as any,
  instructions: INSTRUCTIONS,
  tools: TOOLS,
  stopWhen: quietStop as any,
  // The turn rules (handlers.ts) on the app's tables.
  onInput: coachOn(() => Object.keys(TOOLS)),
  onStepEnd: coachOnStep,
  // The old turn loop ran 100 steps at once across the app (turns.ts, WORKPOOL).
  workpool: new Workpool(components.agentLogPool, { maxParallelism: 100, logLevel: "WARN" }),
  refs: () => internal.inbox.coach,
  // The old loop's limit (turns.ts, MAX_GENERATIONS).
  maxModelCalls: 8,
  streamThrottleMs: STREAM_MS,
  // Each streamed chunk's save and how long it took, for the latency breakdown (PRESSURE-TEST.md):
  // the speaker (speech.ts) reads only saved text.
  onSaved: (_ctx, info, s) => {
    console.log(JSON.stringify({ event: "chunkSaved", threadId: info.threadId, n: info.n, draft: info.draft ?? null, idx: s.idx, end: s.end, ms: s.ms, at: Date.now() }));
  },
});

const fns = coach.functions();
export const { onComplete, advance, timeout, addToolOutput, runTool } = fns;

/**
 * The engine's `callModel`, wrapped so the cost settlements metered() starts (budget.ts) are
 * waited on before the action returns, or Convex would cut them off. The model function
 * (model.ts, coachModel) finds this call's entry under the engine's `call` id: `m:<n>`, or a
 * draft's `replies` row id, which `callModel` gets as `reply`. A call that was cancelled and is
 * still finishing has its own entry, which it removes itself.
 */
export const callModel = internalAction({
  // The engine's own `callModel` args: `direct` carries the prompt and options the advance read,
  // so the call makes no query before the request; `summarize` asks for a summary of the thread.
  args: {
    threadId: v.string(),
    n: v.number(),
    attempt: v.number(),
    reply: v.optional(v.string()),
    commit: v.optional(v.boolean()),
    direct: v.optional(v.any()),
    summarize: v.optional(v.boolean()),
  },
  returns: v.any(),
  handler: async (ctx, args): Promise<any> => {
    // The same id the engine passes `prepareStep` as `call`, so two drafts running at once have
    // separate entries.
    const key = callKey(args.threadId, args.reply ?? `m:${args.n}`);
    // The app state is read now, while the engine reads the call's context (model.ts,
    // withAppState). Both models of a race share it.
    const inputs: Promise<CallInputs | null> = ctx.runQuery(internal.inbox.rules.callInputs, { threadId: args.threadId });
    inputs.catch(() => {});
    const call = { pending: [] as Promise<unknown>[], startedAt: Date.now(), inputs };
    inflight.set(key, call);
    try {
      return await coach.callModel(ctx as any, args);
    } finally {
      await Promise.allSettled(call.pending);
      if (inflight.get(key) === call) inflight.delete(key);
    }
  },
});
