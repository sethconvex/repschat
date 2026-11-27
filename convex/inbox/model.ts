// The model each coach model call uses, built per call by the agent's `prepareStep`. The model
// id "race" (rules.ts, RACE) is Haiku and Sonnet raced with Jev's pick (raced.ts); each of them
// is built as below. The call's system prompt and tools come from the reply's options. This adds:
// - withAppState: the user's state as the last message, read when the call's action started
//   (coach.ts, callModel), at the same time as the engine reads the call's context. The engine's
//   own `appState` option is read inside `advance`, and isn't carried to the call after an
//   answer's tool results; this one is on every call. A retry gets the state as it is then.
// - refused: no request once the budget has refused one of the user's calls today (rules.ts,
//   CallInputs.outOfCredit). The old engine's `beforeModelCall` did this inside `advance`.
// - limits: the output cap. The engine marks the prompt for Anthropic's cache itself.
// - metered: charges the call to the user's AI budget (budget.ts).
// - timed: logs when the request went out and its first token came back, for the latency runs
//   (PRESSURE-TEST.md), and records the call for the X-ray (xray.ts, forCall). A race logs and
//   records each model.

import { messagesModel } from "../fakeModels";
import { wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { metered } from "../budget";
import { replyModelKey, xrayKey } from "../xray";
import { raced } from "./raced";
import { earlyPick } from "../earlyPick";
import { RACE, type CallInputs } from "./rules";

/** Jev's pick for a race (router.ts, pickReply). It waits this long, then the fast model answers. */
const PICK_TIMEOUT_MS = 1_500;

type Call = { pending: Promise<unknown>[]; startedAt: number; inputs?: Promise<CallInputs | null> };
/**
 * Each running model call's cost settlements and inputs (coach.ts, callModel), by `callKey`
 * of the engine's `call` id (`m:<n>`, or a draft's `replies` row id).
 */
export const inflight = new Map<string, Call>();
export const callKey = (threadId: string, call: string) => `${threadId}:${call}`;

/**
 * Entries for model calls that run outside coach.ts's `callModel`: a draft that
 * `coach.send` from an action runs in the caller's action (public.sendFinalAs). `coachModel` makes one,
 * and the caller waits for its cost settlements with `settleOrphans` before it returns, or
 * Convex would cut them off.
 */
const orphans = new Map<string, Call[]>();
export async function settleOrphans(threadId: string) {
  const calls = orphans.get(threadId) ?? [];
  orphans.delete(threadId);
  await Promise.allSettled(calls.flatMap((c) => c.pending));
}

/** Tests swap the gateway for a scripted model (tests/harness.ts). */
export const testing: { model?: (modelId: string) => any } = {};
const gateway = (id: string) => (testing.model ? testing.model(id) : messagesModel(id));

const limits: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    // The engine marks the prompt for Anthropic's cache (build 1c28b377, `cache: "auto"`): the
    // instructions, the last tool and the last saved message before the app state.
    return { ...params, maxOutputTokens: 1024 } as typeof params;
  },
};

/** Adds the app state (rules.ts, appStateText) as the prompt's last message, after the engine's last cache mark. */
function withAppState(inputs: Promise<CallInputs | null>): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      const text = (await inputs)?.state;
      if (!text) return params;
      return { ...params, prompt: [...(params.prompt as any[]), { role: "user", content: [{ type: "text", text }] }] } as typeof params;
    },
  };
}

/** Sends this model the provider options given, in place of the call's: a race's models each have their own. */
const withOptions = (providerOptions: Record<string, any>): LanguageModelMiddleware => ({
  specificationVersion: "v3",
  transformParams: async ({ params }) => ({ ...params, providerOptions }) as typeof params,
});

/**
 * A `finish` part's usage as the X-ray shows it (web/src/Xray.tsx, Model). The provider spec nests
 * the counts (`inputTokens: { total, cacheRead, ... }`); older ones are plain numbers.
 */
function tokens(u: any) {
  if (!u) return null;
  const total = (x: any) => (typeof x === "number" ? x : x?.total);
  return { inputTokens: total(u.inputTokens), outputTokens: total(u.outputTokens), cacheRead: u.inputTokens?.cacheRead ?? u.cachedInputTokens ?? null };
}

/** A model call's name in an X-ray step: a draft runs before it has a call number (n is -1). */
const callName = (n: number) => (n < 0 ? "draft" : `call ${n}`);

/** The prompt as the X-ray shows it (web/src/Xray.tsx, Model): instructions, context messages, tool names. */
function readPrompt(params: any) {
  const textOf = (c: any): string =>
    typeof c === "string"
      ? c
      : (c ?? [])
          .map((p: any) =>
            p.type === "text" || p.type === "reasoning"
              ? p.text
              : p.type === "tool-call"
                ? `→ ${p.toolName}(${JSON.stringify(p.input ?? {})})`
                : p.type === "tool-result"
                  ? `← ${p.toolName}: ${JSON.stringify(p.output?.value ?? p.output ?? null)}`
                  : `(${p.type})`,
          )
          .join("\n");
  const prompt: any[] = params.prompt ?? [];
  return {
    system: prompt.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n"),
    messages: prompt.filter((m) => m.role !== "system").map((m) => ({ role: m.role, text: textOf(m.content) })),
    tools: (params.tools ?? []).map((t: any) => String(t.name)),
  };
}

/**
 * Logs `{ event: "modelTiming", threadId, n, model, requestAt, firstTokenAt }` once the first token
 * streams, and records the call as an X-ray "model" step under the thread (xray.ts, xrayKey) when
 * its stream ends or is cancelled. The record goes in `pending`, which the action waits for
 * (coach.ts, callModel; settleOrphans).
 */
function timed(ctx: ActionCtx, o: { threadId: string; userId: string; n: number; model: string; pending?: Promise<unknown>[] }): LanguageModelMiddleware {
  const { threadId, n, model } = o;
  return {
    specificationVersion: "v3",
    wrapStream: async ({ doStream, params }) => {
      const requestAt = Date.now();
      const r = await doStream();
      let logged = false;
      // Each stream part as [ms after the request, type, text length], logged when the stream
      // ends, to see when text arrives against when the engine saves it (chunks.add).
      const parts: Array<[number, string, number]> = [];
      // The `finish` part's token counts: whether the prompt was read from Anthropic's cache.
      let usage: unknown = null;
      let firstMs: number | null = null;
      const said = { text: "", reasoning: "", toolCalls: [] as Array<{ tool: string; input: unknown }> };
      let recorded = false;
      const record = (cut: boolean) => {
        if (recorded) return;
        recorded = true;
        const p = ctx
          .runMutation(internal.xray.record, {
            userId: o.userId as Id<"users">,
            key: xrayKey(threadId),
            kind: "model",
            label: `${callName(n)} · ${model}${cut ? " · stopped" : ""}`,
            ms: Date.now() - requestAt,
            detail: JSON.stringify({ n, model, requestAt, firstTokenMs: firstMs, usage: tokens(usage), request: readPrompt(params), response: said }),
          })
          .catch((e) => console.warn("xray record", e));
        o.pending?.push(p);
      };
      const stream = r.stream.pipeThrough(
        new TransformStream({
          transform(part: any, c) {
            if (!logged && (part.type === "text-delta" || part.type === "tool-input-start" || part.type === "tool-call" || part.type === "reasoning-delta")) {
              logged = true;
              firstMs = Date.now() - requestAt;
              console.log(JSON.stringify({ event: "modelTiming", threadId, n, model, requestAt, firstTokenAt: Date.now(), first: part.type }));
            }
            if (part.type !== "raw") parts.push([Date.now() - requestAt, part.type, (part.delta ?? part.text ?? "").length]);
            if (part.type === "finish") usage = part.usage ?? null;
            if (part.type === "text-delta") said.text += part.delta ?? "";
            if (part.type === "reasoning-delta") said.reasoning += part.delta ?? "";
            if (part.type === "tool-call") {
              let input: unknown = part.input;
              try {
                input = JSON.parse(part.input);
              } catch {}
              said.toolCalls.push({ tool: part.toolName, input });
            }
            c.enqueue(part);
          },
          flush() {
            console.log(JSON.stringify({ event: "modelParts", threadId, n, model, requestAt, parts, usage }));
            record(false);
          },
        }),
      );
      // A race's loser, a stop or a dropped draft cancels the stream before it ends, and
      // `flush` never runs: the cancel records the call as stopped.
      const reader = stream.getReader();
      const watched = new ReadableStream({
        async pull(c) {
          const next = await reader.read();
          if (next.done) c.close();
          else c.enqueue(next.value);
        },
        cancel(reason) {
          record(true);
          return reader.cancel(reason).catch(() => {});
        },
      });
      return { ...r, stream: watched };
    },
  };
}

/**
 * A model whose request fails with a ConvexError: the engine ends that call with no answer and
 * doesn't retry it, and the thread's status is `failed` (legacy.ts says FAILED_LINE then). A
 * draft that fails so is dropped.
 */
function refused(reason: string): LanguageModelV4 {
  const fail = async (): Promise<never> => {
    throw new ConvexError({ kind: "OutOfCredit", message: reason });
  };
  return { specificationVersion: "v4", provider: "coach", modelId: "refused", supportedUrls: {}, doGenerate: fail, doStream: fail };
}

/**
 * The model for one coach call, from the agent's `prepareStep` (coach.ts): `model` is the id the
 * reply options named, if any; `runtimeContext` is what a draft's options carried (rules.ts,
 * draftOptionsRead).
 */
export async function coachModel(
  ctx: ActionCtx,
  info: { threadId: string; userId?: string; n: number; model?: string; call: string; draft?: string; runtimeContext?: any; stepNumber?: number },
): Promise<LanguageModelV4> {
  const { threadId, userId, n, call: callId } = info;
  if (!userId) throw new Error("coach thread without a user");
  let call = inflight.get(callKey(threadId, callId));
  if (!call) {
    call = { pending: [], startedAt: Date.now() };
    orphans.set(threadId, [...(orphans.get(threadId) ?? []), call]);
  }
  // A draft started from an action carries what `callInputs` would read (rules.ts,
  // draftOptionsRead) as `runtimeContext`, and the engine sends its app state (`appState`): its
  // request waits for no query. It is for the turn's first call only (`stepNumber` 0): the later
  // calls query, for the state after the tool results and the race's saved pick.
  const model = info.model;
  const carried: CallInputs | undefined = info.stepNumber ? undefined : info.runtimeContext?.inputs;
  const inputs: Promise<CallInputs | null> = carried ? Promise.resolve(carried) : (call?.inputs ?? ctx.runQuery(internal.inbox.rules.callInputs, { threadId }));
  const one = (id: string, providerOptions?: Record<string, any>) => built(ctx, { threadId, userId, n, id, inputs, call, providerOptions });
  // Which model answered the user's words `clientId`, for the X-ray line under them
  // (xray.ts, replyModels, which keeps the first one recorded). Not awaited by the request.
  const answeredBy = (clientId: string | null | undefined, id: string) => {
    if (!clientId) return;
    const saved = ctx
      .runMutation(internal.xray.record, {
        userId: userId as Id<"users">,
        key: replyModelKey(clientId),
        kind: "note",
        label: id,
        detail: JSON.stringify({ n }),
      })
      .catch(() => {});
    call?.pending.push(saved);
  };
  if (model !== RACE) {
    const read = await inputs;
    const id = model ?? read?.fast;
    if (!id) throw new Error("coach thread without a user");
    if (read?.outOfCredit) return refused("Out of AI credit for today.");
    answeredBy(info.draft ?? read?.clientId, id);
    return one(id) as LanguageModelV4;
  }
  const p = await inputs;
  if (!p) throw new Error("coach thread without a user");
  if (p.outOfCredit) return refused("Out of AI credit for today.");
  // The turn's later calls (after tool results) use the model the race picked for its words.
  if (p.pick) return one(p.pick === "strong" ? p.strong : p.fast, p.pick === "strong" ? p.strongOptions : p.fastOptions) as LanguageModelV4;
  const clientId = p.clientId;
  // A draft's words were just sent to Jev by `judged` in this same action (/talk; earlyPick.ts).
  const early = info.draft ? earlyPick(info.draft) : undefined;
  return raced({
    models: { fast: one(p.fast, p.fastOptions) as any, strong: one(p.strong, p.strongOptions) as any },
    fallback: "fast",
    timeoutMs: PICK_TIMEOUT_MS,
    // A draft (n -1) starts at a pause the user may talk on through, and Jev gives most of them
    // the fast model: the strong model is sent the prompt only once Jev picks it.
    ...(n === -1 ? { waitFor: ["strong"] } : {}),
    pick: async (prompt) => {
      const known = early ? await early : null;
      const r: { model: string; say?: string } = known
        ? { model: known.strong ? "strong" : "fast", ...(known.say ? { say: known.say } : {}) }
        : await ctx.runAction(internal.router.pickReply, { threadId, prompt: prompt as any[], ...(clientId ? { messageId: clientId } : {}), partial: n === -1 });
      const name = r.model === "strong" ? "strong" : "fast";
      if (clientId) await ctx.runMutation(internal.inbox.rules.savePick, { threadId, clientId, pick: name });
      const picked = name === "strong" ? p.strong : p.fast;
      answeredBy(info.draft ?? clientId, picked);
      const note = ctx
        .runMutation(internal.xray.record, {
          userId: userId as Id<"users">,
          key: xrayKey(threadId),
          kind: "note",
          label: `${callName(n)} · Jev picked ${picked}${known ? " early" : ""}${r.say ? ` · opener "${r.say}"` : ""}`,
          detail: JSON.stringify({ n, how: "Jev (router.ts, pickReply) chose which raced model answers.", pick: picked, say: r.say ?? null }),
        })
        .catch(() => {});
      call?.pending.push(note);
      return { name, ...(r.say ? { say: r.say } : {}) };
    },
  });
}

/** One model for a coach call: the gateway's, with the middleware listed at the top of this file. */
function built(
  ctx: ActionCtx,
  o: { threadId: string; userId: string; n: number; id: string; inputs: Promise<CallInputs | null>; call?: Call; providerOptions?: Record<string, any> },
) {
  const { threadId, userId, n, id, inputs, call } = o;
  return wrapLanguageModel({
    model: gateway(id),
    middleware: [
      ...(o.providerOptions ? [withOptions(o.providerOptions)] : []),
      withAppState(inputs),
      limits,
      metered(ctx, { userId: userId as Id<"users">, model: id, action: "coach turn", ...(call ? { pending: call.pending } : {}) }),
      // Last, so its clock starts as the request goes out (after the app state is read).
      timed(ctx, { threadId, userId, n, model: id, pending: call?.pending }),
    ],
  });
}
