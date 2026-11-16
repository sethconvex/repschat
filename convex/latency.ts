// How long the coach takes to start talking, measured on fixed sample conversations through the
// real turn path (Jev, the models, speech), with every model setting pinned. Each conversation
// runs on a new account, so its history and state are the same every run, and a change in the
// numbers comes from the code.
//
//   npx convex run latency:run '{"label":"9620130"}'     (scripts/latency.sh does this per commit)
//   npx convex run latency:runs '{}'
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import type { Settings } from "./settings";

// Change these only on purpose: runs compare only with earlier runs on the same settings.
export const PINNED: Settings = {
  fast: "anthropic/claude-haiku-5.5",
  fastThinkingOff: true,
  strong: "anthropic/claude-sonnet-5.5",
  strongThinkingOff: true,
  effort: "low",
  jevSetup: "context",
  jevThreshold: 0.65,
};

// Each conversation is said in order on one fresh account. A mix of plain turns (Haiku) and turns
// that read the conversation (Jev sends them to Sonnet), with tool calls and follow-ups to them.
const CONVERSATIONS: Array<{ name: string; facts?: string[]; lines: string[] }> = [
  {
    name: "leg day",
    lines: [
      "Hey coach, I'm doing legs today",
      "Did ten squats at one thirty five",
      "Same again",
      "Start a ninety second rest",
      "How much time is left",
      "What should I do next",
    ],
  },
  {
    name: "hurt and garbled",
    facts: ["Their name is Sam"],
    lines: [
      "I hurt my left shoulder last month, remember that",
      "What can I do instead of overhead press",
      "Can't want you to keep the the plan for my",
      "I weigh one eighty two",
      "Actually wait, I meant one eighty four",
    ],
  },
  {
    name: "small talk",
    lines: ["Good morning", "Thanks", "How do I do a plank", "Start a one minute plank"],
  },
];

export const newAccount = internalMutation({
  args: { name: v.string(), facts: v.optional(v.array(v.string())), settings: v.any() },
  returns: v.id("users"),
  handler: async (ctx, { name, facts, settings }) =>
    await ctx.db.insert("users", {
      email: `latency-${name.replace(/\W+/g, "-")}-${Date.now()}@reps.chat`,
      coachSettings: settings,
      weightUnit: "lb",
      ...(facts ? { facts } : {}),
    }),
});

/** The turn that answers a message, once it has finished. */
export const turnFor = internalQuery({
  args: { userId: v.id("users"), messageId: v.id("messages") },
  returns: v.any(),
  handler: async (ctx, { userId, messageId }) => {
    const running = await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running")).first();
    if (running) return null;
    const done = await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "done")).order("desc").take(5);
    const failed = await ctx.db.query("turns").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "failed")).order("desc").take(5);
    const t = [...done, ...failed].find((t) => t.replyTo === messageId || t.firstMessageId === messageId);
    if (!t) return null;
    const traces = await ctx.db.query("traces").withIndex("by_key", (q) => q.eq("key", t._id)).collect();
    const msg = await ctx.db.get(messageId);
    const after = await ctx.db
      .query("messages")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).gt("at", msg?.at ?? 0))
      .take(10);
    return {
      turnId: t._id,
      startedAt: t._creationTime,
      status: t.status,
      reply: after.filter((m) => m.role === "coach").map((m) => m.text).join(" "),
      traces: traces.map((x) => ({ kind: x.kind, label: x.label, ms: x.ms, at: x.at, detail: x.kind === "model" ? x.detail : undefined })),
    };
  },
});

type TurnResult = {
  conversation: string;
  said: string;
  status: string;
  model: string | null;
  jev: number | null;
  /** From the words being saved to the first sentence's audio being ready. */
  firstAudioMs: number | null;
  /** The last thing the turn did, from the same start. */
  doneMs: number;
  modelCalls: number;
  modelMs: number[];
  thinkingTokens: number;
  silentToolCalls: number;
  reply: string;
};

function measure(conversation: string, said: string, t: any): TurnResult {
  const start = t.startedAt;
  const models = t.traces.filter((x: any) => x.kind === "model" && x.detail && !x.label.startsWith("⚡"));
  let model: string | null = null;
  let jev: number | null = null;
  let thinkingTokens = 0;
  let silentToolCalls = 0;
  for (const m of models) {
    const d = JSON.parse(m.detail);
    if (d.step === 0 && model === null) {
      model = d.model ?? null;
      jev = d.route?.jevProbabilityHard ?? null;
    }
    thinkingTokens += d.usage?.raw?.output_tokens_details?.thinking_tokens ?? 0;
    if (d.response?.toolCalls?.length && !d.response.text?.trim()) silentToolCalls++;
  }
  const first = t.traces.find((x: any) => x.label === "First sentence recorded (streamed)");
  const speech = t.traces.filter((x: any) => x.kind === "speech").map((x: any) => x.at - start);
  return {
    conversation,
    said,
    status: t.status,
    model: model?.split("/").pop() ?? null,
    jev,
    firstAudioMs: first ? first.ms : speech.length ? Math.min(...speech) : null,
    doneMs: Math.max(0, ...t.traces.map((x: any) => x.at - start)),
    modelCalls: models.length,
    modelMs: models.map((m: any) => m.ms),
    thinkingTokens,
    silentToolCalls,
    reply: t.reply.slice(0, 200),
  };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const p90 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.9))] : null;
};

function summarize(turns: TurnResult[]) {
  const audio = (ts: TurnResult[]) => ts.map((t) => t.firstAudioMs).filter((x): x is number => x !== null);
  const byModel: Record<string, { turns: number; medianFirstAudioMs: number | null }> = {};
  for (const m of new Set(turns.map((t) => t.model ?? "none"))) {
    const ts = turns.filter((t) => (t.model ?? "none") === m);
    byModel[m] = { turns: ts.length, medianFirstAudioMs: median(audio(ts)) };
  }
  return {
    turns: turns.length,
    failed: turns.filter((t) => t.status !== "done").length,
    noAudio: turns.filter((t) => t.firstAudioMs === null).length,
    medianFirstAudioMs: median(audio(turns)),
    p90FirstAudioMs: p90(audio(turns)),
    medianDoneMs: median(turns.map((t) => t.doneMs)),
    modelCalls: turns.reduce((a, t) => a + t.modelCalls, 0),
    thinkingTokens: turns.reduce((a, t) => a + t.thinkingTokens, 0),
    silentToolCalls: turns.reduce((a, t) => a + t.silentToolCalls, 0),
    byModel,
  };
}

export const save = internalMutation({
  args: { label: v.string(), settings: v.any(), summary: v.any(), turns: v.any() },
  returns: v.id("latencyRuns"),
  handler: async (ctx, a) => await ctx.db.insert("latencyRuns", { ...a, at: Date.now() }),
});

export const runs = internalQuery({
  args: { n: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { n }) =>
    (await ctx.db.query("latencyRuns").order("desc").take(n ?? 10)).map((r) => ({ id: r._id, at: new Date(r.at).toISOString(), label: r.label, ...r.summary })),
});

/** The last run on the same settings, to compare with. */
export const previous = internalQuery({
  args: { settings: v.any() },
  returns: v.any(),
  handler: async (ctx, { settings }) => {
    const key = JSON.stringify(settings);
    for (const r of await ctx.db.query("latencyRuns").order("desc").take(50)) if (JSON.stringify(r.settings) === key) return r;
    return null;
  },
});

export const run = internalAction({
  args: { label: v.optional(v.string()), only: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, { label, only }): Promise<any> => {
    const settings = PINNED;
    const before: any = await ctx.runQuery(internal.latency.previous, { settings });
    const turns: TurnResult[] = [];
    for (const c of CONVERSATIONS.filter((c) => !only || c.name === only)) {
      const userId: Id<"users"> = await ctx.runMutation(internal.latency.newAccount, { name: c.name, facts: c.facts, settings });
      for (const said of c.lines) {
        const messageId = await ctx.runMutation(internal.conversation.sayAs, { userId, text: said, stream: true, localTime: "2026-11-16T08:00:00-08:00" });
        let t: any = null;
        const deadline = Date.now() + 60_000;
        while (!t && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 400));
          t = await ctx.runQuery(internal.latency.turnFor, { userId, messageId });
        }
        // Let the turn's last writes and recordings land before the next line.
        await new Promise((r) => setTimeout(r, 1500));
        if (t) t = await ctx.runQuery(internal.latency.turnFor, { userId, messageId });
        turns.push(t ? measure(c.name, said, t) : { conversation: c.name, said, status: "timed out", model: null, jev: null, firstAudioMs: null, doneMs: 60_000, modelCalls: 0, modelMs: [], thinkingTokens: 0, silentToolCalls: 0, reply: "" });
      }
    }
    const summary = summarize(turns);
    await ctx.runMutation(internal.latency.save, { label: label ?? "", settings, summary, turns });
    const was: any = before?.summary;
    return {
      summary,
      ...(was
        ? {
            comparedWith: `${before.label} at ${new Date(before.at).toISOString()}`,
            change: {
              medianFirstAudioMs: (summary.medianFirstAudioMs ?? 0) - (was.medianFirstAudioMs ?? 0),
              p90FirstAudioMs: (summary.p90FirstAudioMs ?? 0) - (was.p90FirstAudioMs ?? 0),
              modelCalls: summary.modelCalls - was.modelCalls,
              silentToolCalls: summary.silentToolCalls - was.silentToolCalls,
            },
          }
        : {}),
      turns: turns.map((t) => `${t.firstAudioMs ?? "—"}ms ${t.model ?? "?"}${t.jev !== null ? ` (Jev ${t.jev.toFixed(2)})` : ""} calls:${t.modelCalls}${t.thinkingTokens ? ` think:${t.thinkingTokens}` : ""}${t.silentToolCalls ? " SILENT" : ""} | ${t.said} → ${t.reply.slice(0, 80)}`),
    };
  },
});
