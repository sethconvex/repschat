// Throwaway: does a streamed request that's cancelled before its first token still write the
// prompt cache? Run: npx convex run cacheProbe:run '{"cancelAfterMs":150}'
import { streamText } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";

const MODEL = process.env.COACH_STRONG_MODEL ?? "anthropic/claude-sonnet-5.5";

function prefix(nonce: string) {
  // ~4k tokens, unique per run so it can't already be cached.
  const lines = Array.from(
    { length: 220 },
    (_, i) => `Rule ${i} (${nonce}): when the user mentions exercise number ${i}, reply with its name and a short cue about form, tempo and breathing.`,
  );
  return `You are a test assistant. Run ${nonce}.\n` + lines.join("\n");
}

async function call(system: string, cancelAfterMs?: number) {
  const ctl = new AbortController();
  const t0 = Date.now();
  let firstToken: number | null = null;
  const timer = cancelAfterMs === undefined ? null : setTimeout(() => ctl.abort(), cancelAfterMs);
  try {
    const r = streamText({
      model: convexGateway.messages(MODEL),
      instructions: { role: "system", content: system, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
      messages: [{ role: "user", content: "Say OK." }],
      maxOutputTokens: 5,
      abortSignal: ctl.signal,
      maxRetries: 0,
    });
    for await (const p of r.fullStream as AsyncIterable<any>) {
      if (p.type === "text-delta" && firstToken === null) firstToken = Date.now() - t0;
      if (p.type === "error") throw p.error;
      if (p.type === "abort") throw new Error("aborted");
    }
    const u: any = await r.usage;
    return {
      ms: Date.now() - t0,
      firstToken,
      cancelled: false,
      input: u?.inputTokens,
      read: u?.inputTokenDetails?.cacheReadTokens ?? u?.cachedInputTokens,
      write: u?.inputTokenDetails?.cacheWriteTokens,
      uncached: u?.inputTokenDetails?.noCacheTokens,
    };
  } catch (e) {
    return { ms: Date.now() - t0, firstToken, cancelled: true, error: String(e).slice(0, 120) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const run = internalAction({
  args: { cancelAfterMs: v.optional(v.number()), waitMs: v.optional(v.number()) },
  returns: v.any(),
  handler: async (_ctx, { cancelAfterMs, waitMs }) => {
    const nonce = Math.random().toString(36).slice(2);
    const system = prefix(nonce);
    const first = await call(system, cancelAfterMs);
    await new Promise((r) => setTimeout(r, waitMs ?? 3000));
    const second = await call(system);
    return { model: MODEL, cancelAfterMs: cancelAfterMs ?? null, first, second };
  },
});

/** Time to first byte and to the end of one sentence's speech, through speechResponse. */
export const speech = internalAction({
  args: { userId: v.id("users"), text: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, { userId, text }) => {
    const { speechResponse } = await import("./coach");
    const t0 = Date.now();
    const res = await speechResponse(ctx, text ?? "No need to apologize, let's switch to something easier.", null, userId);
    const reader = res.body!.getReader();
    let first: number | null = null;
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (first === null) first = Date.now() - t0;
      bytes += value.length;
    }
    return { via: process.env.COACH_TTS_VIA ?? "ai-gateway", status: res.status, type: res.headers.get("content-type"), firstByteMs: first, totalMs: Date.now() - t0, bytes };
  },
});

/** Draft turns end to end: start one, then commit or drop it after `afterMs` (or before it's saved). */
export const draft = internalAction({
  args: { userId: v.id("users"), text: v.string(), then: v.union(v.literal("commit"), v.literal("drop")), afterMs: v.number(), first: v.optional(v.boolean()) },
  returns: v.any(),
  handler: async (ctx, { userId, text, then, afterMs, first }): Promise<unknown> => {
    const { internal } = await import("./_generated/api");
    const clientId = `probe-${Math.random().toString(36).slice(2)}`;
    const act = (): Promise<unknown> => (then === "commit" ? ctx.runMutation(internal.conversation.commitDraftAs, { userId, clientId }) : ctx.runMutation(internal.conversation.dropDraftAs, { userId, clientId }));
    let early: unknown = null;
    if (first) early = await act();
    const said: { messageId: string | null; turnId: any } = await ctx.runMutation(internal.conversation.sayAndBegin, { userId, text, clientId, draft: true, stream: true });
    // sayAndBegin claimed the model call for a caller that runs it; let the scheduled one have it.
    if (said.turnId) await ctx.runMutation(internal.turns.releaseGeneration, { turnId: said.turnId });
    await new Promise((r) => setTimeout(r, afterMs));
    const late = first ? null : await act();
    await new Promise((r) => setTimeout(r, 9000));
    const lines: string[] = await ctx.runQuery(internal.conversation.recentLines, { userId });
    return { clientId, said: !!said.messageId, early, late, lines: lines.slice(-3) };
  },
});

/** Jev's "finished speaking?" on sample phrases. */
export const finished = internalAction({
  args: { phrases: v.array(v.string()) },
  returns: v.any(),
  handler: async (_ctx, { phrases }): Promise<unknown> => {
    const { askFinished } = await import("./router");
    const recent = ["coach: Nice set. Rest ninety seconds, then go again."];
    return await Promise.all(phrases.map(async (phrase) => ({ phrase, ...(await askFinished(recent, phrase)) })));
  },
});

/** Store a test picture (base64 JPEG), as the phone's upload would. */
export const storePicture = internalAction({
  args: { b64: v.string() },
  returns: v.string(),
  handler: async (ctx, { b64 }): Promise<string> => await ctx.storage.store(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/jpeg" })),
});

export const deletePicture = internalAction({
  args: { id: v.id("_storage") },
  returns: v.null(),
  handler: async (ctx, { id }) => (await ctx.storage.delete(id), null),
});

/** /speech's wait for the first sentence (turnSpeech.claimFor), timed from the sentence being saved. */
export const claimTiming = internalAction({
  args: { userId: v.id("users"), text: v.string() },
  returns: v.any(),
  handler: async (ctx, { userId, text }): Promise<unknown> => {
    const { internal } = await import("./_generated/api");
    const clientId = `probe-${Math.random().toString(36).slice(2)}`;
    const asked = Date.now();
    const said: { turnId: any } = await ctx.runMutation(internal.conversation.sayAndBegin, { userId, text, clientId, stream: true, audioByPhone: true });
    // sayAndBegin saved the model call for its caller to run; let the scheduled one have it.
    if (said.turnId) await ctx.runMutation(internal.turns.releaseGeneration, { turnId: said.turnId });
    let polls = 0;
    for (;;) {
      polls++;
      const p: any = await ctx.runQuery(internal.turnSpeech.partFor, { userId, clientId, index: 0, waitedMs: Date.now() - asked });
      if (p.kind === "saved") {
        const sawAt = Date.now();
        const c: any = await ctx.runMutation(internal.turnSpeech.claimPart, { messageId: p.messageId, index: 0, userId });
        const claimMs = Date.now() - sawAt;
        // Nothing records it here: mark it done without audio so the turn doesn't wait on it.
        await ctx.runMutation(internal.turnSpeech.partRecorded, { messageId: p.messageId, index: 0 });
        return { polls, open: p.open, savedToSpeechStartMs: c?.savedAt ? sawAt - c.savedAt : null, claimMsOffThePath: claimMs, kind: c?.kind };
      }
      if (p.kind === "none" || Date.now() - asked > 20_000) return { polls, gaveUp: p.kind };
      await new Promise((r) => setTimeout(r, 10));
    }
  },
});

/** A draft with Jev's interjection, picked before (`soundFirst`) or after its turn starts. */
export const opener = internalAction({
  args: { userId: v.id("users"), text: v.string(), soundFirst: v.boolean() },
  returns: v.any(),
  handler: async (ctx, { userId, text, soundFirst }): Promise<unknown> => {
    const { internal } = await import("./_generated/api");
    const clientId = `probe-${Math.random().toString(36).slice(2)}`;
    const judge = () => ctx.runAction(internal.agent.heardAllAs, { userId, text, clientId });
    const begin = async () => {
      const said: { turnId: any } = await ctx.runMutation(internal.conversation.sayAndBegin, { userId, text, clientId, draft: true, stream: true });
      if (said.turnId) await ctx.runMutation(internal.turns.releaseGeneration, { turnId: said.turnId });
    };
    let j: any;
    if (soundFirst) {
      j = await judge();
      await begin();
    } else {
      await begin();
      j = await judge();
    }
    await ctx.runMutation(internal.conversation.commitDraftAs, { userId, clientId });
    await new Promise((r) => setTimeout(r, 9000));
    const lines: string[] = await ctx.runQuery(internal.conversation.recentLines, { userId });
    return { phoneSays: j.sound, lines: lines.slice(-3) };
  },
});

/** Which thinking settings Sonnet accepts through the gateway, and how long each takes. */
export const thinkOpts = internalAction({
  args: { model: v.optional(v.string()) },
  returns: v.any(),
  handler: async (_ctx, { model }) => {
    const tries: Record<string, any> = {
      lowEffort: { effort: "low" },
      disabled: { thinking: { type: "disabled" } },
      disabledLow: { effort: "low", thinking: { type: "disabled" } },
      budget1024: { thinking: { type: "enabled", budgetTokens: 1024 } },
      adaptiveLow: { effort: "low", thinking: { type: "adaptive" } },
      zdrDisabled: { thinking: { type: "disabled" } },
      betweenTools: { thinking: { type: "adaptive" }, __between: true },
      betweenToolsLow: { effort: "low", thinking: { type: "adaptive" }, __between: true },
    };
    const out: Record<string, unknown> = {};
    const realFetch = globalThis.fetch;
    for (const [name, opts] of Object.entries(tries)) {
      const { __between, ...anthropic } = opts;
      globalThis.fetch = !__between ? realFetch : (async (url: any, init: any) => {
        if (typeof init?.body === "string" && init.body.includes('"thinking"')) {
          const b = JSON.parse(init.body);
          const t = (o: any) => { if (o && typeof o === "object") for (const k of Object.keys(o)) { if (k === "thinking") o[k] = { type: "between_tools" }; else t(o[k]); } };
          t(b);
          out[name + "Body"] = JSON.stringify(b).slice(0, 300);
          init = { ...init, body: JSON.stringify(b) };
        }
        return realFetch(url, init);
      }) as any;
      const t0 = Date.now();
      try {
        const { generateText } = await import("ai");
        const r = await generateText({
          model: convexGateway.messages(model ?? "anthropic/claude-sonnet-5.5", name === "zdrDisabled" ? { zdr: true } : undefined),
          messages: [{ role: "user", content: "Today's history shows 78 push-ups in 6 sets but this workout shows one set of 10. How many push-ups did I do today? One sentence." }],
          providerOptions: { anthropic },
          maxRetries: 0,
        });
        out[name] = { ms: Date.now() - t0, reasoningTokens: r.usage.outputTokenDetails?.reasoningTokens, text: r.text.slice(0, 80) };
      } catch (e) {
        out[name] = { ms: Date.now() - t0, error: String(e).slice(0, 160) };
      }
    }
    globalThis.fetch = realFetch;
    return out;
  },
});
