// Picks the model for a turn. The first model call goes to the fast model, and at the same time
// Jev (the gateway's decision model, ~100ms) reads what the user said, the last few lines and a
// short form of the app state (askJev), and judges whether the turn needs careful reasoning. If it does, the fast model's request is cancelled before it has sent
// anything back, and the same request goes to the strong model. The rest of the turn's calls use
// whichever model was picked. Nothing the fast model started is ever saved or spoken: its stream
// is dropped before the agent, the meter or the speech see a single part.
//
// A turn routes only when COACH_STRONG_MODEL is set and the user has no model of their own.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { envSettings, thinkingOff } from "./settings";
import { experimental_decide as decide, type LanguageModelMiddleware } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { fakeModelsOn, fakeVerdict, messagesModel } from "./fakeModels";
import { INTERJECTIONS } from "./voices";

export const STRONG_MODEL = envSettings().strong;
const JEV = process.env.COACH_JEV_MODEL ?? "typesafe/jev-1.13";
// "strong": send the first call to the strong model too, and cancel whichever Jev doesn't pick.
// Hard turns skip Jev's wait; every turn pays for a strong-model request it may throw away.
const RACE_STRONG = process.env.COACH_ROUTE_RACE === "strong";

export type Turn = { role: "user" | "assistant"; text: string };

// The two ways the app's state has been attached to a user turn: inside <app_state> tags (now),
// and, in older turns, everything after this line.
const OLD_STATE = "\n[From the app, not the user. Current state:]\n";

/** A user turn's own words, and the app state attached to it (empty when there is none). */
export function splitState(text: string): { said: string; state: string } {
  const states: string[] = [];
  let said = text.replace(/<app_state>([\s\S]*?)<\/app_state>/g, (_m, s: string) => {
    states.push(s.trim());
    return "";
  });
  const i = said.indexOf(OLD_STATE);
  if (i >= 0) {
    states.push(said.slice(i + OLD_STATE.length).trim());
    said = said.slice(0, i);
  }
  return { said: said.trim(), state: states.join("\n") };
}

/**
 * The parts of the app state that change what a reply must do: the workout and its sets (the
 * last few of each exercise), what this reply already logged, a running routine, timers, heart
 * rate, the camera, and what the app said aloud. Settings, saved routines and older history are
 * left out; a lookup tool reads them when a reply needs them.
 */
export function compactState(state: string): string[] {
  const out: string[] = [];
  const keep = /^(Workout in progress|Logged by your own tool calls|Routine "|Heart rate:|Stopwatches running|Countdowns running|Camera asked for|Since they spoke|Never said aloud|Goals:)/;
  for (const raw of state.split("\n")) {
    const line = raw.trim();
    if (!keep.test(line) || /^Goals: none/.test(line)) continue;
    if (line.startsWith("Workout in progress")) {
      // Each exercise's sets, cut to the last three, so repeats and totals stay visible.
      out.push(
        line.replace(/\(([^()]*)\)/g, (m, sets: string) => {
          const all = sets.split(", ");
          return all.length > 3 ? `(… ${all.slice(-3).join(", ")})` : m;
        }).slice(0, 900),
      );
    } else out.push(line.slice(0, 400));
  }
  return out;
}

/** What Jev reads: the last few lines of the conversation, what the user just said, and (when the setup asks) the app state. */
export function jevInput(turns: Turn[], withState: boolean) {
  const lines: string[] = [];
  let state = "";
  for (const t of turns) {
    if (t.role === "user") {
      const s = splitState(t.text);
      if (s.state) state = s.state;
      // Tool results ride at the start of the next user turn; they are the app's, not the user's.
      const own = s.said.split("\n").filter((l) => !l.startsWith("← ")).join(" ").trim();
      if (own) lines.push(`user: ${own.slice(0, 400)}`);
    } else {
      // The spoken words and tool calls come last; earlier text is the model's thinking.
      const text = t.text.replace(/\s+/g, " ").trim();
      if (text) lines.push(`coach: ${text.length > 300 ? `…${text.slice(-300)}` : text}`);
    }
  }
  const last = turns.at(-1);
  const userJustSaid = last?.role === "user" ? (lines.pop() ?? "").replace(/^user: /, "") : "";
  return { recent: lines.slice(-6), userJustSaid, ...(withState ? { appState: compactState(state) } : {}) };
}

/** The model's prompt as Jev reads it, rendered like the X-ray's request (convex/xray.ts). */
function turnsOf(prompt: any[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of prompt) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const text = (Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }])
      .map((p: any) => {
        switch (p.type) {
          case "text":
            return String(p.text);
          case "reasoning":
            return `(thinking) ${p.text ?? ""}`;
          case "tool-call":
            return `→ ${p.toolName}(${typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {})})`;
          case "tool-result": {
            const o = p.output;
            return `← ${o?.type === "text" || o?.type === "error-text" ? o.value : JSON.stringify(o?.value ?? o ?? "")}`;
          }
          default:
            return "";
        }
      })
      .filter(Boolean)
      .join("\n");
    // The provider joins consecutive turns of one side (tool results, the user's words, the state).
    const prev = turns.at(-1);
    if (prev && prev.role === role) prev.text += `\n${text}`;
    else turns.push({ role, text });
  }
  return turns;
}

type Question = { type: "boolean"; instructions: string; criteria?: { true: string; false: string } };
/** What Jev is asked: whether it reads the app state, and its questions (any one that says yes sends the turn on). */
type Setup = { withState: boolean; questions: Record<string, Question> };

export const SETUPS: Record<string, Setup> = {
  // The first version: a question about difficulty, asked of the conversation alone.
  baseline: {
    withState: false,
    questions: {
      hard: {
        type: "boolean",
        instructions:
          "A voice workout coach answers this. A fast model handles logging sets, timers, simple edits and 'what's next'. Does answering well need careful reasoning: planning a workout, weighing injuries or history, comparing data over time, or changing several things at once?",
      },
    },
  },
  // With the app state, Jev can see when a plain-sounding request doesn't fit the session, and
  // the criteria name the plain turns too, so greetings and cut-off speech stay on the fast model.
  reason: {
    withState: true,
    questions: {
      reason: {
        type: "boolean",
        instructions: "A voice workout coach answers what the user just said. A fast model handles plain turns well. Does answering well need careful reasoning?",
        criteria: {
          true: "Planning or changing a workout, weighing an injury, pain or history, comparing data over time, a set that doesn't fit the session's focus or plan, judging a live reading such as heart rate against a target, or several changes at once.",
          false: "Logging a set that fits the session, a timer, what's next on the plan, a greeting or small talk, an off-topic question, or speech that was cut off.",
        },
      },
    },
  },
  // The fast model's real misses (2026-11-16 eval) were turns that only make sense with the
  // conversation: garbled or cut-off speech, a follow-up or correction, a long request. Those are
  // hard; the fast model keeps only requests that stand on their own.
  context: {
    withState: true,
    questions: {
      reason: {
        type: "boolean",
        instructions:
          "A voice workout coach answers what the user just said. A fast model handles clear requests that stand on their own. Does answering well need careful reading of the conversation, or careful reasoning?",
        criteria: {
          true: "Garbled, mis-heard or cut-off speech; a follow-up, correction or complaint about the coach's last answer; a request for something long (a story, a plan, an explanation); a question about what the app can do or what a picture shows; planning or changing a workout; an injury, pain or history; comparing data over time; a set that doesn't fit the session; judging a live reading; several changes at once.",
          false: "A clear, complete request that makes sense on its own: logging a set that fits the session, starting, extending or stopping a timer, what's next on a running routine, a greeting or thanks.",
        },
      },
      // Jev scored "give me three exercises" 0.2 on `reason` (2026-11-23): one item in its long
      // list. Haiku then skipped the plan and started a timer for the first exercise.
      plan: {
        type: "boolean",
        instructions: "Is the user asking the coach to choose exercises for them: a workout, a plan, a routine, or some number of exercises or stretches?",
        criteria: {
          true: "They want the coach to pick what they'll do, even when they give the count or the time each.",
          false: "They named the exercise themselves, or asked about something else.",
        },
      },
    },
  },
};

export const SETUP = envSettings().jevSetup;
// Jev's probability that the turn needs the strong model, at or above which it answers. Chosen on
// half the eval cases (evals:routedScore). With "context" (2026-11-16, 80 turns) it sends about
// half to the strong model and gets 73 right actions, against 62 for Haiku and 71 for Sonnet alone.
export const THRESHOLD = envSettings().jevThreshold;

export type Verdict = { p: number; answers: Record<string, number>; ms: number };

/** Asks Jev whether this turn needs the strong model. The live router and the eval both call this. */
export async function askJev(turns: Turn[], opts: { setup?: string; abortSignal?: AbortSignal } = {}): Promise<Verdict> {
  // Latency runs on fake models (fakeModels.ts): a fixed verdict after a fixed wait.
  if (fakeModelsOn()) return await fakeVerdict();
  const setup = SETUPS[opts.setup ?? SETUP] ?? SETUPS.reason;
  const t0 = Date.now();
  const r = await decide({
    model: convexGateway.evaluationModel(JEV),
    state: jevInput(turns, setup.withState),
    questions: setup.questions,
    maxRetries: 0,
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
  });
  const answers = Object.fromEntries(Object.entries(r.answers).map(([k, a]) => [k, (a as { probability: number }).probability]));
  return { p: Math.max(...Object.values(answers)), answers, ms: Date.now() - t0 };
}

/**
 * Whether the user has finished what they're saying, from the words heard before a short pause
 * and the last few lines (agent.ts, heardAll). The app answers at once when Jev is sure they
 * have, and waits longer when Jev is sure they haven't.
 */
/**
 * What the phone says the instant the user stops talking, while the reply is made: one for each
 * kind of thing they said (Jev's questions below), each a cue clip in the coach's voice
 * (voices.ts, CUES). None for something answered in a word, where the reply comes fast anyway.
 */
/**
 * The openers grouped by when they fit (voices.ts, INTERJECTIONS): Jev picks the kind, and the
 * line is picked at random from that kind. Asked to pick a line, Jev chose the plainest one of
 * the kind nearly every time ("Okay." and "Got it." were 80 of 200 on 2026-11-24).
 */
const KINDS = new Map<string, string[]>();
for (const [line, when] of Object.entries(INTERJECTIONS)) KINDS.set(when, [...(KINDS.get(when) ?? []), line]);
/** Each kind's name, the choice Jev answers with. */
const KIND_NAMES: Record<string, string> = Object.fromEntries(
  [...KINDS.keys()].map((when) => [
    when,
    /do something/.test(when) ? "request" : /question/.test(when) ? "question" : /tired|sore/.test(when) ? "struggle" : /proud|happy/.test(when) ? "win" : /told the coach/.test(when) ? "news" : when,
  ]),
);

/** `avoid`: openers said lately, left out when the kind has others. */
export async function askFinished(recent: string[], said: string, avoid: string[] = []): Promise<{ p: number; ms: number; sound: string | null; answers: Record<string, number> }> {
  const t0 = Date.now();
  // A fresh order every call, so where a kind sits in the list doesn't decide how often it's picked.
  const kinds = [...KINDS.keys()].sort(() => Math.random() - 0.5);
  const r = await decide({
    model: convexGateway.evaluationModel(JEV),
    state: { recent: recent.slice(-6), userJustSaid: said },
    questions: {
      quick: {
        type: "boolean",
        // About what they said, not the reply: asked "can the coach answer in a word or two?",
        // Jev said yes to "Tell me I'm doing a good job", and the reply (two sentences, 3.3s) had no opener.
        instructions: "Is what they just said only a greeting, a goodbye, a thanks, or a bare yes or no answering what the coach just asked?",
      },
      sound: {
        type: "choice",
        instructions:
          "The coach says one short line the instant the user stops talking, before its real reply, so they know they were heard. Which kind of thing did they just say?",
        criteria: Object.fromEntries(kinds.map((k) => [KIND_NAMES[k] ?? k, k])),
      },
      finished: {
        type: "boolean",
        instructions:
          "The user is talking to a voice workout coach, often mid-workout, and has just paused. Speech recognition gives their words so far. Have they finished what they mean to say, so the coach should answer now?",
        criteria: {
          true: "A complete request, question, answer or remark, including a short one that answers what the coach just asked.",
          false: "Words that stop partway: a sentence that breaks off, a request still missing what it's about, or a list that's still going.",
        },
      },
    },
    maxRetries: 0,
  });
  const quick = r.answers.quick.probability;
  const choice = r.answers.sound.choice;
  const kind = kinds.find((k) => (KIND_NAMES[k] ?? k) === choice);
  const lines = kind ? KINDS.get(kind)! : [];
  const fresh = lines.filter((l) => !avoid.includes(l));
  const pool = fresh.length ? fresh : lines;
  const pick = pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
  // Nothing when a one-word answer is plainly coming: the reply itself comes fast.
  const sound = quick >= 0.6 || !pick ? null : pick;
  return { p: r.answers.finished.probability, ms: Date.now() - t0, sound, answers: { quick, [`kind: ${kind ?? choice}`]: r.answers.sound.probabilities?.[choice] ?? 1 } };
}

export type Route = {
  fast: string;
  strong: string;
  strongThinkingOff: boolean;
  setup: string;
  threshold: number;
  /** Set once Jev has answered: the model that answers this turn. */
  chosen?: string;
  /** Jev's probability that the turn needs the strong model, and how long it took, for the X-ray. */
  p?: number;
  jevMs?: number;
  error?: string;
  /** Whether the strong model's request started alongside the fast one's. */
  raced?: boolean;
};

/**
 * The strong model's thinking. Sonnet 5.5 can't disable thinking; @ai-sdk/anthropic sends
 * "disabled" as `between_tools`, which skips thinking before the first response (no thinking
 * before words, and no tool call without words). COACH_STRONG_THINKING=on lets it think first.
 */
function forStrong(params: any, route: Route) {
  const anthropic = { ...(params.providerOptions?.anthropic ?? {}) };
  delete anthropic.thinking;
  return { ...params, providerOptions: { ...params.providerOptions, anthropic: { ...anthropic, ...(route.strongThinkingOff ? thinkingOff : {}) } } };
}

export function routed(route: Route): LanguageModelMiddleware {
  const fast = convexGateway.messages(route.fast);
  const strong = convexGateway.messages(route.strong);
  return {
    specificationVersion: "v3",
    wrapGenerate: async ({ doGenerate, params }) => {
      // Only streamed turns race; a plain call keeps the fast model unless one was already picked.
      if (route.chosen === route.strong) return (await strong.doGenerate(forStrong(params, route) as any)) as any;
      return await doGenerate();
    },
    wrapStream: async ({ doStream, params }) => {
      if (route.chosen === route.strong) return (await strong.doStream(forStrong(params, route) as any)) as any;
      if (route.chosen) return await doStream();
      const cancel = new AbortController();
      const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, cancel.signal]) : cancel.signal;
      const fastCall = Promise.resolve(fast.doStream({ ...params, abortSignal: signal } as any));
      // An error here is the cancel, or one the fast path will surface if it's kept.
      fastCall.catch(() => {});
      const cancelStrong = new AbortController();
      const strongCall = RACE_STRONG
        ? Promise.resolve(
            strong.doStream(
              forStrong({ ...params, abortSignal: params.abortSignal ? AbortSignal.any([params.abortSignal, cancelStrong.signal]) : cancelStrong.signal }, route) as any,
            ),
          )
        : null;
      strongCall?.catch(() => {});
      route.raced = RACE_STRONG;
      const t0 = Date.now();
      let hard = false;
      try {
        const v = await askJev(turnsOf(params.prompt as any[]), { setup: route.setup, abortSignal: AbortSignal.timeout(1500) });
        route.p = v.p;
        hard = route.p >= route.threshold;
      } catch (e) {
        // No verdict: keep the fast model rather than wait.
        route.error = e instanceof Error ? e.message : String(e);
      }
      route.jevMs = Date.now() - t0;
      route.chosen = hard ? route.strong : route.fast;
      const drop = (call: Promise<any>, c: AbortController) => {
        c.abort();
        call.then((r: any) => r.stream.cancel()).catch(() => {});
      };
      if (!hard) {
        if (strongCall) drop(strongCall, cancelStrong);
        return (await fastCall) as any;
      }
      drop(fastCall, cancel);
      return (await (strongCall ?? strong.doStream(forStrong(params, route) as any))) as any;
    },
  };
}

/**
 * The race's pick (inbox/rules.ts, replyOptions): the engine starts Haiku and Sonnet on the same
 * prompt and calls this beside them, so Jev's ~100 ms is no longer before either model's
 * request. It shows nothing until this returns "fast" or "strong" ("fast" after its timeout).
 * Jev's pick made while the words were transcribed (hear.ts, conversation.setOpener) is used
 * when it was made for these words; otherwise Jev is asked here, on the same lines and state.
 * `say`: that pick's opener, said before the answer.
 */
export const pickReply = internalAction({
  args: { threadId: v.string(), prompt: v.array(v.any()), messageId: v.optional(v.string()), partial: v.boolean() },
  returns: v.object({ model: v.string(), say: v.optional(v.string()) }),
  handler: async (ctx, { threadId, prompt, messageId, partial }): Promise<{ model: string; say?: string }> => {
    const t0 = Date.now();
    const turns = turnsOf(prompt);
    const last = turns.at(-1);
    const p = await ctx.runQuery(internal.conversation.pickInputs, { threadId, messageId });
    if (!p || !last) return { model: "fast" };
    const say = p.opener?.text ? { say: p.opener.text } : {};
    if (p.opener?.route) return { model: p.opener.route.strong ? "strong" : "fast", ...say };
    const withState: Turn[] = [...turns.slice(-7, -1), { role: "user", text: `${last.text}\n<app_state>\n${p.state}\n</app_state>` }];
    const verdict = await askJev(withState, { setup: p.jevSetup });
    const model = verdict.p >= p.threshold ? "strong" : "fast";
    // For the latency runs (inbox/latency.ts): how long the pick held the race.
    console.log(JSON.stringify({ event: "pickReply", threadId, messageId, startedAt: t0, at: Date.now(), ms: Date.now() - t0, jevMs: verdict.ms, p: verdict.p, model, partial }));
    return { model, ...say };
  },
});
