// The coach's conversation on the event-log engine (@convex-dev/agent/log). Each user has one
// thread: an append-only log with one inbox. Everything that reaches the conversation (words
// said or typed, a timer ending, the phone's answer, a stop) is an inbox item, and the engine's
// `advance` is the only function that writes the log. See PRESSURE-TEST.md for what this port
// found.
//
// Each tool's Convex kind says what calling it does:
// - query: a lookup, run inside the transaction that saved the model's answer.
// - mutation: a write, run in that same transaction, so exactly once.
// - mutation with `handle`: starts something that ends later (a stopwatch, a request to the
//   phone, a sayIf waiting on results). It returns a handle, and whatever ends it calls
//   `coach.complete` from a mutation (convex/inbox/handles.ts). The engine then starts a model
//   call for the outcome itself.
//
// A countdown is a plain mutation: timerFlow.ts owns its cues and its end, and tells the thread
// when the end is near so the follow-up can start early. The turn rules in handlers.ts decide
// what each input does (convex/inbox/rules.ts runs them on the app's tables).
//
// `reply: false` on a tool: an answer that calls only such tools, and each succeeds, ends the
// turn with no model call after it. The coach already said what happened.

import { threadFor, tool, type LogAgent, type ToolDef } from "@convex-dev/agent/log";
import { Workpool } from "@convex-dev/workpool";
import { zodToConvex } from "convex-helpers/server/zod4";
import { v } from "convex/values";
import type { z } from "zod";
import { components, internal } from "../_generated/api";
import type { DataModel } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import { INSTRUCTIONS } from "../coachPrompt";
import { readTools, waitTools, writeTools } from "../toolSpecs";
import { callKey, coachModel, inflight } from "./model";
import { coachBeforeSend, coachOn, type CallInputs } from "./rules";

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
    args: zodToConvex(s.inputSchema) as any,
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
 * An answer with words that calls only these needs no model call after their tools
 * (`reply: false`). One with no words gets that call, since the user heard nothing.
 */
const QUIET = new Set(["logSet", "repeatLastSet", "editSet", "removeSet", "startTimer", "startStopwatch", "stopStopwatch", "extendTimer", "switchSides", "keepGoing", "cancelTimers", "logBodyWeight", "remember", "display", "camera"]);
const quiet = (name: string) => (QUIET.has(name) ? { reply: false } : {});

export const TOOLS: Record<string, ToolDef> = {
  ...Object.fromEntries((Object.keys(readTools) as (keyof typeof readTools)[]).map((n) => [n, read(n)])),
  ...Object.fromEntries(
    (Object.keys(writeTools) as (keyof typeof writeTools)[])
      .filter((n) => !["startTimer", "startStopwatch", "sayIf"].includes(n))
      .map((n) => [n, write(n, { ...(["camera", "display", "cancelTimers"].includes(n) ? { idempotent: true } : {}), ...quiet(n) })]),
  ),
  // A plain write: timerFlow.ts says its end into the thread (see the top of this file).
  startTimer: tool({ ...fromSpec(writeTools.startTimer), mutation: internal.inbox.handles.startTimer, argsFor: withCall, reply: false }),
  startStopwatch: tool({
    ...fromSpec(writeTools.startStopwatch),
    mutation: internal.inbox.handles.startStopwatch,
    handle: { status: "stopwatchStatus", starts: "a stopwatch" },
    argsFor: withCall,
    reply: false,
  }),
  sayIf: tool({
    ...fromSpec(writeTools.sayIf),
    mutation: internal.inbox.handles.sayIf,
    handle: { status: "sayIfStatus", starts: "a check of those calls' results" },
    argsFor: withCall,
  }),
  lookAtCamera: tool({
    ...fromSpec(waitTools.lookAtCamera),
    mutation: internal.inbox.handles.askPhone,
    handle: { status: "phoneRequestStatus", starts: "a request to the user's phone" },
    argsFor: (input, info) => ({ ...withCall(input, info), kind: "lookAtCamera" }),
  }),
  readHeartRate: tool({
    ...fromSpec(waitTools.readHeartRate),
    mutation: internal.inbox.handles.askPhone,
    handle: { status: "phoneRequestStatus", starts: "a request to the user's phone" },
    argsFor: (input, info) => ({ ...withCall(input, info), kind: "readHeartRate" }),
  }),
  timerStatus: tool({
    description: "A countdown's state: how long is left, or what it logged when it ended.",
    args: { timerId: v.string() },
    query: internal.inbox.handles.timerStatus,
  }),
  stopwatchStatus: tool({
    description: "A stopwatch's state: how long it has run, or what it logged when it stopped.",
    args: { stopwatchId: v.string() },
    query: internal.inbox.handles.stopwatchStatus,
  }),
  sayIfStatus: tool({
    description: "Which sayIf case the app said, if any yet.",
    args: { sayIfId: v.string() },
    query: internal.inbox.handles.sayIfStatus,
  }),
  phoneRequestStatus: tool({
    description: "A request to the user's phone: waiting, answered with what it said, or timed out.",
    args: { requestId: v.string() },
    query: internal.inbox.handles.phoneRequestStatus,
  }),
};

// Annotated because `refs` points back at this module's exports.
export const coach: LogAgent<DataModel> = threadFor<DataModel>()(components.agentLog, {
  // Typed for the generic ActionCtx; coachModel uses this app's.
  model: coachModel as any,
  instructions: INSTRUCTIONS,
  tools: TOOLS,
  // The turn rules (handlers.ts) on the app's tables.
  on: coachOn(() => Object.keys(TOOLS)),
  // The old turn loop ran 100 steps at once across the app (turns.ts, WORKPOOL).
  workpool: new Workpool(components.agentLogPool, { maxParallelism: 100, logLevel: "WARN" }),
  refs: () => internal.inbox.coach,
  // The old loop's limit (turns.ts, MAX_GENERATIONS).
  maxModelCalls: 8,
  beforeModelCall: internal.inbox.public.beforeModelCall,
  // The final words' draft options, in the transaction that sends them (rules.ts).
  beforeSend: coachBeforeSend(() => Object.keys(TOOLS)) as any,
  streamThrottleMs: STREAM_MS,
  // Each streamed chunk's save and how long it took, for the latency breakdown (PRESSURE-TEST.md):
  // the speaker (speech.ts) reads only saved text.
  onSaved: (_ctx, info, s) => {
    console.log(JSON.stringify({ event: "chunkSaved", threadId: info.threadId, n: info.n, draft: info.draft ?? null, idx: s.idx, end: s.end, ms: s.ms, at: Date.now() }));
  },
});

const fns = coach.functions();
export const { onComplete, advance, timeout, complete } = fns;

/**
 * The engine's `callModel`, wrapped so the cost settlements metered() starts (budget.ts) are
 * waited on before the action returns, or Convex would cut them off. The model function
 * (model.ts, coachModel) finds this call's entry under the engine's `call` id: `m:<n>`, or a
 * draft's `replies` row id, which `callModel` gets as `reply`. A call that was cancelled and is
 * still finishing has its own entry, which it removes itself.
 */
export const callModel = internalAction({
  // The engine's own `callModel` args (build 41231597): `direct` carries the prompt and options
  // the advance read, so the call makes no query before the request.
  args: { threadId: v.string(), n: v.number(), attempt: v.number(), reply: v.optional(v.string()), commit: v.optional(v.boolean()), direct: v.optional(v.any()) },
  returns: v.any(),
  handler: async (ctx, args): Promise<any> => {
    // The same id the engine passes the model function as `call`, so two drafts running at once
    // have separate entries.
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
