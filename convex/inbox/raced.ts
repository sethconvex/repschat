// A race between models, as one language model (from the engine's example, race.ts): `doStream`
// starts every model and `pick` on the same prompt at once, and returns the stream of the model
// `pick` names. The others are cancelled. Nothing reaches the engine before `doStream` returns, so
// the engine saves only the chosen model's answer and runs only its tool calls.
//
// coachModel (model.ts) returns this for the model id "race" (rules.ts, RACE). `pick` is Jev
// (router.ts, pickReply), which can also return an opener line that hear.ts saved for the words
// ("Nice."): it goes in front of the chosen model's text, as one stream.

import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";

type Prompt = Parameters<LanguageModelV4["doStream"]>[0]["prompt"];
export type Pick = { name: string; say?: string };

export function raced(o: {
  models: Record<string, LanguageModelV4>;
  /** A name from `models`, and an opener line to say first. Gets the prompt every model was sent. */
  pick: (prompt: Prompt) => Promise<Pick>;
  /** The name used when `pick` throws, names no model, or takes longer than `timeoutMs`. */
  fallback: string;
  timeoutMs: number;
  /**
   * Models sent the prompt only once `pick` names them, instead of at once: model.ts lists the
   * strong one for a draft, which a pause in the user's speech starts early, so its request isn't
   * paid for on the drafts Jev gives the fast model.
   */
  waitFor?: string[];
}): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "race",
    modelId: Object.keys(o.models).join("|"),
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("raced models stream");
    },
    doStream: async (options) => {
      // No model gets an abort signal. The engine (build bf2cc1a1) never aborts one: it stops a
      // call by cancelling the stream returned here, and `ended` passes that cancel on to the
      // chosen model's stream. The losers' streams are cancelled after the pick. A gateway's
      // abort handler can throw once its stream has closed, and a throw in an abort listener
      // fails the whole action; a failed cancel is a rejected promise, caught here.
      const start = (model: LanguageModelV4) => {
        const started = Promise.resolve(model.doStream({ ...options, abortSignal: undefined }));
        // A loser's rejection after its cancel has no one waiting for it.
        started.catch(() => {});
        return started;
      };
      const runs = Object.entries(o.models)
        .filter(([name]) => !o.waitFor?.includes(name))
        .map(([name, model]) => ({ name, started: start(model) }));
      let pick: Pick;
      try {
        pick = await within(o.pick(options.prompt), o.timeoutMs);
      } catch {
        pick = { name: o.fallback };
      }
      if (!(pick.name in o.models)) pick = { name: o.fallback };
      for (const r of runs) {
        if (r.name === pick.name) continue;
        r.started.then((s) => s.stream.cancel()).catch(() => {});
      }
      const chosen = await (runs.find((r) => r.name === pick.name)?.started ?? start(o.models[pick.name]));
      return { ...chosen, stream: ended(pick.say ? chosen.stream.pipeThrough(opener(pick.say)) : chosen.stream) };
    },
  };
}

/** Puts `say` in front of the stream's first text, or as its own text before a tool call that comes first. */
function opener(say: string) {
  let done = false;
  return new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
    transform(part, c) {
      if (!done && part.type === "text-delta") {
        done = true;
        return c.enqueue({ ...part, delta: `${say} ${part.delta}` });
      }
      if (!done && (part.type === "tool-input-start" || part.type === "tool-call" || part.type === "finish")) {
        done = true;
        c.enqueue({ type: "text-start", id: "opener" });
        c.enqueue({ type: "text-delta", id: "opener", delta: say });
        c.enqueue({ type: "text-end", id: "opener" });
      }
      c.enqueue(part);
    },
  });
}

/** `stream`, read through; a cancel of it cancels `stream` and catches the rejection. */
function ended<T>(stream: ReadableStream<T>): ReadableStream<T> {
  const reader = stream.getReader();
  return new ReadableStream<T>({
    async pull(c) {
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel: (reason) => reader.cancel(reason).catch(() => {}),
  });
}

/** `p`, or a rejection after `ms`. */
function within<R>(p: Promise<R>, ms: number): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pick timed out")), ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
