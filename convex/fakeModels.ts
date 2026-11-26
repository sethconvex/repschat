// Fixed stand-ins for every model call on a coach turn, for latency runs that compare builds
// without the gateway's variance. Off unless the deployment sets COACH_FAKE_MODELS=1.
//
// - fakeModel: waits FIRST_TOKEN_MS, then streams REPLY one word every WORD_MS. A call with
//   the classifier's tools (fast.ts / inbox/classify.ts: startingNow, finishedThis, notStarting)
//   answers notStarting at once.
// - fakeVerdict: Jev's answer after JEV_MS, always below the threshold, so the fast model is
//   picked (router.ts, askJev).
//
// The same file is in both builds (main's scratch branch fake-latency-main, and inbox-engine).

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";

export const fakeModelsOn = () => process.env.COACH_FAKE_MODELS === "1";

const FIRST_TOKEN_MS = () => Number(process.env.COACH_FAKE_FIRST_MS ?? 700);
const WORD_MS = () => Number(process.env.COACH_FAKE_WORD_MS ?? 30);
const JEV_MS = () => Number(process.env.COACH_FAKE_JEV_MS ?? 100);
export const REPLY = "Nice work on that set. Keep your core tight and breathe through it.";

const USAGE = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason ?? new Error("aborted"))), { once: true });
  });

const isClassifier = (tools: unknown) => Array.isArray(tools) && tools.some((t: any) => t?.name === "notStarting");

export function fakeModel(modelId: string): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId,
    supportedUrls: {},
    doGenerate: async (options) => {
      if (isClassifier(options.tools)) {
        return {
          content: [{ type: "tool-call", toolCallId: "fake_1", toolName: "notStarting", input: "{}" }],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: USAGE,
          warnings: [],
        } as any;
      }
      await sleep(FIRST_TOKEN_MS(), options.abortSignal);
      return { content: [{ type: "text", text: REPLY }], finishReason: { unified: "stop", raw: undefined }, usage: USAGE, warnings: [] } as any;
    },
    doStream: async (options) => {
      const signal = options.abortSignal;
      await sleep(FIRST_TOKEN_MS(), signal);
      const words = REPLY.split(" ");
      let i = -1;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async pull(c) {
            if (i === -1) {
              c.enqueue({ type: "stream-start", warnings: [] });
              c.enqueue({ type: "text-start", id: "t0" });
            } else if (i < words.length) {
              if (i > 0) await sleep(WORD_MS(), signal);
              c.enqueue({ type: "text-delta", id: "t0", delta: (i ? " " : "") + words[i] });
            } else {
              c.enqueue({ type: "text-end", id: "t0" });
              c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE } as any);
              c.close();
            }
            i++;
          },
        }),
      };
    },
  };
}

/** The gateway's chat model, or the fake one. */
export const messagesModel = (id: string): LanguageModelV4 => (fakeModelsOn() ? fakeModel(id) : (convexGateway.messages(id) as any));
/** The gateway's default model (generateText), or the fake one. */
export const textModel = (id: string): LanguageModelV4 => (fakeModelsOn() ? fakeModel(id) : (convexGateway(id) as any));

/** Jev's verdict, fixed. */
export async function fakeVerdict(): Promise<{ p: number; answers: Record<string, number>; ms: number }> {
  const t0 = Date.now();
  await sleep(JEV_MS());
  return { p: 0.2, answers: { hard: 0.2 }, ms: Date.now() - t0 };
}
