// For the next engine build's three-way race (PRESSURE-TEST.md, "Latency breakdown"): for each
// line of a conversation, sends Jev (router.ts, askJev), Haiku and Sonnet the same prompt at the
// same moment and records when each answers. Neither model's output is used: the line then goes
// through the coach as usual (inbox/public.ts, sendAs), so the next line's prompt has a real
// history and app state.
//
//   CONVEX_DEPLOYMENT=dev:rugged-shrimp-979 npx convex run inbox/race:run '{}'
//
// The prompt is the system prompt, the thread's text lines and the user's words with the app
// state, and every coach tool, without the engine's cache marks, so a first token here can be a
// little slower than in a turn.

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { streamText, tool, type ModelMessage } from "ai";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalQuery } from "../_generated/server";
import { speechResponse } from "../coach";
import { INSTRUCTIONS, currentState } from "../coachPrompt";
import { askJev, type Turn } from "../router";
import { thinkingOff } from "../settings";
import { readTools, waitTools, writeTools } from "../toolSpecs";
import { coachContextFor } from "../training";
import { coach } from "./coach";
import { localTimeOf } from "./rules";

const HAIKU = "anthropic/claude-haiku-5.5";
const SONNET = "anthropic/claude-sonnet-5.5";
const THRESHOLD = 0.65;

// The 10 typical turns of the baseline (PRESSURE-TEST.md, "The baseline the port has to beat").
const LINES = [
  ["leg day", ["Hey coach, I'm doing legs today", "Did ten squats at one thirty five", "Same again", "Start a ninety second rest", "How much time is left", "What should I do next"]],
  ["hurt", ["I hurt my left shoulder last month, remember that", "What can I do instead of overhead press", "I weigh one eighty two"]],
  ["plank", ["Start a one minute plank"]],
] as const;

/** The thread's last text lines and the user's app state, as the coach's next call would get them. */
export const promptFor = internalQuery({
  args: { userId: v.id("users"), threadId: v.string() },
  returns: v.object({ lines: v.array(v.object({ role: v.union(v.literal("user"), v.literal("assistant")), text: v.string() })), state: v.string() }),
  handler: async (ctx, { userId, threadId }): Promise<{ lines: Turn[]; state: string }> => {
    const [page, c, user] = await Promise.all([coach.messages(ctx, { threadId, page: { numItems: 20 } }), coachContextFor(ctx, userId), ctx.db.get(userId)]);
    const lines = page.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role as "user" | "assistant", text: (m.parts as any[]).map((p) => (p.type === "text" ? p.text : "")).join("").trim() }))
      .filter((l) => l.text);
    return { lines, state: currentState(c, localTimeOf(user)) };
  },
});

const TOOLS = Object.fromEntries(
  Object.entries({ ...writeTools, ...waitTools, ...readTools }).map(([name, s]) => [name, tool({ description: s.description, inputSchema: s.inputSchema })]),
);

type ModelTimes = { firstPartMs: number | null; firstTextMs: number | null; firstSentenceMs: number | null; firstSentence: string | null; toolFirst: boolean };

/** One model's stream from `t0`: its first part of any kind, its first words, its first full sentence. */
async function timeModel(model: string, system: string, messages: ModelMessage[], t0: number, stop: AbortSignal): Promise<ModelTimes> {
  const out: ModelTimes = { firstPartMs: null, firstTextMs: null, firstSentenceMs: null, firstSentence: null, toolFirst: false };
  try {
    const r = streamText({
      model: convexGateway(model),
      system,
      messages,
      tools: TOOLS,
      maxOutputTokens: 400,
      providerOptions: { anthropic: { effort: "low", ...thinkingOff } } as any,
      abortSignal: stop,
    });
    let text = "";
    for await (const p of r.fullStream) {
      const now = Date.now() - t0;
      if (out.firstPartMs === null && (p.type === "text-delta" || p.type === "tool-input-start" || p.type === "tool-call")) {
        out.firstPartMs = now;
        out.toolFirst = p.type !== "text-delta";
      }
      if (p.type === "text-delta") {
        if (out.firstTextMs === null) out.firstTextMs = now;
        text += p.text;
        const m = text.match(/^(.+?[.!?])(\s|$)/s);
        if (m) {
          out.firstSentenceMs = now;
          out.firstSentence = m[1].trim();
          break;
        }
      }
      if (p.type === "finish") break;
    }
    if (out.firstSentence === null && text.trim()) {
      out.firstSentence = text.trim();
      out.firstSentenceMs = Date.now() - t0;
    }
  } catch (e) {
    if (!stop.aborted) console.warn(`${model} failed`, e);
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const run = internalAction({
  args: {},
  returns: v.any(),
  handler: async (ctx): Promise<any> => {
    const rows: any[] = [];
    for (const [name, lines] of LINES) {
      const { userId, threadId } = await ctx.runMutation(internal.inbox.latency.newAccount, { name: `race ${name}` });
      const voice: string | null = await ctx.runQuery(internal.users.voiceOf, { userId });
      for (const said of lines) {
        const p: { lines: Turn[]; state: string } = await ctx.runQuery(internal.inbox.race.promptFor, { userId, threadId });
        const recent = p.lines.slice(-6);
        const userText = `${said}\n<app_state>\n${p.state}\n</app_state>`;
        const turns: Turn[] = [...recent, { role: "user", text: userText }];
        const messages: ModelMessage[] = [...p.lines.slice(-12).map((l) => ({ role: l.role, content: l.text }) as ModelMessage), { role: "user", content: userText }];
        const stop = new AbortController();
        const t0 = Date.now();
        const [jev, haiku, sonnet] = await Promise.all([
          askJev(turns, { setup: "context", abortSignal: AbortSignal.timeout(1500) }).then(
            (r) => ({ p: r.p as number | null, ms: Date.now() - t0 }),
            () => ({ p: null, ms: Date.now() - t0 }),
          ),
          timeModel(HAIKU, INSTRUCTIONS, messages, t0, stop.signal),
          timeModel(SONNET, INSTRUCTIONS, messages, t0, stop.signal),
        ]);
        stop.abort();
        const strong = jev.p !== null && jev.p >= THRESHOLD;
        const chosen = strong ? sonnet : haiku;
        // The chosen model's first sentence as speech, from the moment it was written.
        let ttsMs: number | null = null;
        if (chosen.firstSentence) {
          const s0 = Date.now();
          try {
            const res = await speechResponse(ctx, chosen.firstSentence, voice, userId as Id<"users">);
            const reader = res.body!.getReader();
            await reader.read();
            ttsMs = Date.now() - s0;
            await reader.cancel();
          } catch (e) {
            console.warn("speech failed", e);
          }
        }
        rows.push({
          said,
          jevMs: jev.ms,
          jevP: jev.p,
          chosen: strong ? "sonnet" : "haiku",
          haikuFirstMs: haiku.firstPartMs,
          haikuToolFirst: haiku.toolFirst,
          haikuSentenceMs: haiku.firstSentenceMs,
          sonnetFirstMs: sonnet.firstPartMs,
          sonnetToolFirst: sonnet.toolFirst,
          sonnetSentenceMs: sonnet.firstSentenceMs,
          jevAfterChosenFirst: chosen.firstPartMs !== null && jev.ms > chosen.firstPartMs,
          ttsMs,
        });
        // The line itself, through the coach, so the next prompt has its answer and state.
        await ctx.runMutation(internal.inbox.public.sendAs, { userId, text: said, clientMsgId: crypto.randomUUID(), localTime: "2026-11-16T08:00:00-08:00" });
        const deadline = Date.now() + 40_000;
        await sleep(1500);
        while (Date.now() < deadline && (await ctx.runQuery(internal.inbox.latency.where, { threadId })).busy) await sleep(300);
        await sleep(1000);
      }
    }
    return rows;
  },
});
