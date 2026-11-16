// Speech: the coach's replies and countdown cues, through the Convex AI Gateway.

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { experimental_generateSpeech as generateSpeech, experimental_transcribe as transcribe, generateText } from "ai";
import { v } from "convex/values";
import { getServiceToken } from "convex/server";
import { internal } from "./_generated/api";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { CUES, VOICES } from "./voices";
import { isBudgetLimit, meterCost, SPEECH_NANOS_PER_CHAR } from "./budget";

const DEFAULT_VOICE = VOICES[0].id;

/**
 * Speak `text` with ElevenLabs through the Convex AI Gateway (billed to the team, no key),
 * store the clip, and return its URL. Null on failure: the app uses the iPhone voice instead.
 */
export async function speakText(ctx: ActionCtx, text: string, voiceId: string | null, userId: Id<"users">): Promise<string | null> {
  const model = TTS_MODEL();
  // A line without a recording is read by the phone's own voice, so a failed call is tried
  // again: they fail in bursts (a routine records all its lines at once). Over the user's spend
  // cap it isn't: that won't change in a second.
  for (let attempt = 0; ; attempt++) {
    try {
      // Charged to the user like a model call; over their cap this throws and they get the device voice.
      const { audio } = await meterCost(
        ctx,
        { userId, model, action: "speech", what: text, costNanos: text.length * SPEECH_NANOS_PER_CHAR },
        () => generateSpeech({ model: convexGateway.speechModel(model), text, voice: voiceId ?? DEFAULT_VOICE }),
      );
      const id = await ctx.storage.store(new Blob([audio.uint8Array as BlobPart], { type: audio.mediaType ?? "audio/mpeg" }));
      return await ctx.storage.getUrl(id);
    } catch (e) {
      console.error(`Text to speech failed (attempt ${attempt + 1}): "${text.slice(0, 40)}"`, e);
      if (isBudgetLimit(e) || attempt >= 2) return null;
      await new Promise((r) => setTimeout(r, 500 * 3 ** attempt));
    }
  }
}

export const TTS_MODEL = () => process.env.COACH_TTS_MODEL ?? "elevenlabs/eleven-flash-v2.5";

/**
 * The gateway's speech response for `text`, unread, so its bytes can be passed on as they come
 * (http.ts, /speech). Charged to the user like speakText. Throws on a failed call.
 */
const ELEVENLABS_GATEWAY = (process.env.ELEVENLABS_GATEWAY_URL ?? "https://tangible-impala-717.convex.site").replace(/\/+$/, "");

export async function speechResponse(ctx: ActionCtx, text: string, voiceId: string | null, userId: Id<"users">): Promise<Response> {
  const model = TTS_MODEL();
  const host = process.env.CONVEX_INTERNAL_AI_GATEWAY_HOST || "https://ai-gateway.convex.dev";
  // Sent while the budget reserves it, not after: the reservation is a round trip. Over the cap
  // that's one sentence's speech at most, thrown away.
  const call = (async () => {
    const token = await getServiceToken("ai-gateway");
    // COACH_TTS_VIA=elevenlabs: the Convex ElevenLabs gateway (@convex-marketplace/elevenlabs),
    // whose stream endpoint passes ElevenLabs' bytes on as they're made, where the AI gateway
    // sends each clip whole.
    const res =
      process.env.COACH_TTS_VIA === "elevenlabs"
        ? await fetch(`${ELEVENLABS_GATEWAY}/v1/text-to-speech/${voiceId ?? DEFAULT_VOICE}/stream?output_format=mp3_44100_64`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ text, model_id: model.replace(/^elevenlabs\//, "").replace(/[-.]/g, "_") }),
          })
        : await fetch(`${host}/v1/audio/speech`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ model, input: text, voice: voiceId ?? DEFAULT_VOICE, response_format: "mp3" }),
          });
    if (!res.ok || !res.body) throw new Error(`speech ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res;
  })();
  call.catch(() => {});
  // Speech has a fixed price, so the budget is reserved and settled at once, while the request
  // above is in flight, and finished before the response is handed back. Settling after would
  // be a promise left running when the HTTP action ends: when the phone hangs up early (a dropped
  // draft, a cut-off line) it never runs, the reservation stays pending, and enough of those fill
  // the user's concurrent-call limit and refuse every turn. Over the cap meterCost throws, and
  // the response is dropped.
  try {
    await meterCost(ctx, { userId, model, action: "speech", what: text, costNanos: text.length * SPEECH_NANOS_PER_CHAR }, async () => null);
  } catch (e) {
    call.then((r) => r.body?.cancel()).catch(() => {});
    throw e;
  }
  return await call;
}

/**
 * Speak a finished turn's reply and post it to the transcript. Called by the final generation
 * (fast path) and by the turn's `deliver` step if that didn't happen. `saveReply` keeps only
 * the first copy, and refuses one that's out of date because something new was said.
 */
export async function speakReply(ctx: ActionCtx, a: { turnId: Id<"turns">; speak?: boolean }) {
  const t = await ctx.runQuery(internal.turns.forDelivery, { turnId: a.turnId });
  if (t.replied) return;
  const { text, actions, shows } = await ctx.runQuery(internal.turns.outcome, { threadId: t.threadId, promptMessageId: t.promptMessageId, joinedIds: t.joinedIds });
  const spoken = text || "Done.";
  const voice = await ctx.runQuery(internal.users.voiceOf, { userId: t.userId });
  const t1 = Date.now();
  // Recorded ahead while the writes ran (convex/turnSpeech.ts)? Wait for it rather than record twice.
  let ahead = await ctx.runQuery(internal.turnSpeech.forReply, { turnId: a.turnId, text: spoken });
  while (!t.streamed && ahead?.status === "recording" && Date.now() - t1 < 8000) {
    await new Promise((r) => setTimeout(r, 100));
    ahead = await ctx.runQuery(internal.turnSpeech.forReply, { turnId: a.turnId, text: spoken });
  }
  // A streamed reply was recorded a sentence at a time as it was written.
  const audioUrl = a.speak === false || t.streamed ? null : (ahead?.audioUrl ?? (await speakText(ctx, spoken, voice, t.userId)));
  const ttsMs = Date.now() - t1;
  const saved = await ctx.runMutation(internal.training.saveReply, {
    turnId: a.turnId,
    replyTo: t.replyTo,
    text: spoken,
    actions,
    ...(shows.length ? { shows } : {}),
    ...(audioUrl ? { audioUrl } : {}),
  });
  // Posted by the recording made ahead while this was running: nothing to report.
  if (!saved && (await ctx.runQuery(internal.turns.delivered, { turnId: a.turnId }))) return;
  await ctx.runMutation(internal.xray.record, {
    userId: t.userId,
    key: a.turnId,
    kind: "speech",
    label: !saved
      ? "Speech discarded: you said more while it was being made"
      : t.streamed
        ? "Reply finished (said as it streamed)"
        : audioUrl
        ? "Speech (ElevenLabs via AI Gateway)"
        : a.speak === false
          ? "Speech skipped"
          : "Speech failed, phone voice",
    ms: ttsMs,
    detail: JSON.stringify({ text: spoken, voiceId: voice, model: process.env.COACH_TTS_MODEL ?? "elevenlabs/eleven-multilingual-v2", audioUrl }),
  });
}

export const deliver = internalAction({
  args: { turnId: v.id("turns"), speak: v.optional(v.boolean()), localTime: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await speakReply(ctx, args);
    return null;
  },
});

/** Check that a model name works through the gateway: `npx convex run coach:modelCheck '{"model":"..."}'`. */
export const modelCheck = internalAction({
  args: { model: v.string() },
  returns: v.string(),
  handler: async (_ctx, { model }): Promise<string> => {
    const started = Date.now();
    const { text }: { text: string } = await generateText({ model: convexGateway(model), prompt: "Say OK." });
    return `${text.trim()} in ${Date.now() - started}ms`;
  },
});

/** Try a gateway speech model: `npx convex run coach:ttsCheck '{"model":"...","voice":"..."}'`. */
export const ttsCheck = internalAction({
  args: { model: v.string(), voice: v.optional(v.string()), text: v.optional(v.string()), pcm: v.optional(v.boolean()) },
  returns: v.string(),
  handler: async (ctx, { model, voice, text, pcm }): Promise<string> => {
    const started = Date.now();
    try {
      const { audio } = await generateSpeech({
        model: convexGateway.speechModel(model),
        text: text ?? "Nice work. Rest for ninety seconds, then we'll hit the next set.",
        ...(voice ? { voice } : {}),
        ...(pcm ? { outputFormat: "pcm" } : {}),
      });
      // Raw 24kHz 16-bit mono PCM (Gemini) gets a WAV header so a browser can play it.
      const bytes = pcm ? wav(audio.uint8Array) : audio.uint8Array;
      const blob = new Blob([bytes as BlobPart], { type: pcm ? "audio/wav" : (audio.mediaType ?? "audio/mpeg") });
      const id = await ctx.storage.store(blob);
      return `ok ${Date.now() - started}ms ${audio.mediaType} ${await ctx.storage.getUrl(id)}`;
    } catch (e) {
      return `failed ${Date.now() - started}ms: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`;
    }
  },
});


// ---------- countdown clips ----------
// Text to speech is unreliable on single words: one voice's "One." came out as "on her son."
// Each clip is transcribed before it's trusted, and a clip that doesn't say its words is made
// again (with different punctuation, which changes the read).

const DIGITS: Record<string, string> = { "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten" };
const words = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9' ]/g, " ").split(/\s+/).filter(Boolean).map((w) => DIGITS[w] ?? w).join(" ");

async function saysIt(ctx: ActionCtx, url: string, text: string) {
  try {
    const audio = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const r = await transcribe({ model: convexGateway.transcriptionModel("openai/whisper-1"), audio });
    // "Alright" and "all right" are the same sound.
    const same = (s: string) => words(s).replace(/\ball right\b/g, "alright");
    return same(r.text) === same(text);
  } catch (e) {
    console.warn("cue check failed", e);
    return null; // couldn't check: don't count it against the clip
  }
}

async function makeCue(ctx: ActionCtx, voiceId: string, text: string): Promise<string | null> {
  const base = text.replace(/[.!?]+$/, "");
  let last: { storageId: Id<"_storage">; url: string } | null = null;
  // Flash reads single words the same way every time; multilingual v2 (the reply voice) made
  // things up for one-word inputs ("Vlog on.", "When am I to serve...") about one time in five.
  const tries: Array<[string, string]> = [
    ["elevenlabs/eleven-flash-v2.5", text],
    ["elevenlabs/eleven-flash-v2.5", `${base}!`],
    ["elevenlabs/eleven-turbo-v2.5", text],
    ["elevenlabs/eleven-turbo-v2.5", `${base}!`],
  ];
  for (const [model, read] of tries) {
    const { audio } = await generateSpeech({ model: convexGateway.speechModel(model), text: read, voice: voiceId });
    const storageId = await ctx.storage.store(new Blob([audio.uint8Array as BlobPart], { type: audio.mediaType ?? "audio/mpeg" }));
    const url = (await ctx.storage.getUrl(storageId))!;
    // Only a clip the check heard correctly counts. If the check itself failed, try again;
    // passing it unheard is how a bad clip gets cached as good.
    const ok = await saysIt(ctx, url, text);
    if (ok === true) {
      if (last) await ctx.storage.delete(last.storageId);
      await ctx.runMutation(internal.voices.saveCue, { voiceId, text, storageId, verified: true });
      return url;
    }
    if (last) await ctx.storage.delete(last.storageId);
    last = { storageId, url };
  }
  console.warn(`No clean clip of "${text}" in voice ${voiceId}; using the last try.`);
  await ctx.runMutation(internal.voices.saveCue, { voiceId, text, storageId: last!.storageId, verified: false });
  return last!.url;
}

/** One short line in a voice, from the checked cache or made and checked now. */
export async function cueClip(ctx: ActionCtx, voiceId: string | null, text: string): Promise<string | null> {
  const voice = voiceId ?? DEFAULT_VOICE;
  const cached: { url: string; verified: boolean | null } | null = await ctx.runQuery(internal.voices.cachedCue, { voiceId: voice, text });
  if (cached) return cached.url;
  return await makeCue(ctx, voice, text);
}

/** Countdown clips in the user's voice, as { text, url }. Made once per voice, checked, cached. */
export const cueClips = action({
  args: {},
  returns: v.array(v.object({ text: v.string(), url: v.string() })),
  handler: async (ctx): Promise<Array<{ text: string; url: string }>> => {
    const userId = await ctx.runQuery(internal.training.currentUserId, {});
    const c = await ctx.runQuery(internal.training.coachContext, { userId });
    return await cuesFor(ctx, c.voiceId ?? DEFAULT_VOICE);
  },
});

async function cuesFor(ctx: ActionCtx, voiceId: string, retryFailed = false): Promise<Array<{ text: string; url: string }>> {
  const urls: Array<string | null> = await Promise.all(
    CUES.map(async (text): Promise<string | null> => {
      const cached: { url: string; verified: boolean | null } | null = await ctx.runQuery(internal.voices.cachedCue, { voiceId, text });
      if (cached && (cached.verified === true || (cached.verified === false && !retryFailed))) return cached.url;
      // Clips cached before checking existed: check them once.
      if (cached && cached.verified === null && (await saysIt(ctx, cached.url, text)) === true) {
        const row = await ctx.runQuery(internal.voices.cueRow, { voiceId, text });
        if (row) await ctx.runMutation(internal.voices.saveCue, { voiceId, text, storageId: row, verified: true });
        return cached.url;
      }
      return await makeCue(ctx, voiceId, text);
    }),
  );
  return CUES.flatMap((text, i) => (urls[i] ? [{ text, url: urls[i]! }] : []));
}

/** From the CLI: check (and remake) one voice's countdown clips. */
export const checkCues = internalAction({
  args: { voiceId: v.string() },
  returns: v.array(v.object({ text: v.string(), url: v.string() })),
  handler: async (ctx, { voiceId }) => await cuesFor(ctx, voiceId, true),
});

/** What the gateway offers, filtered: `npx convex run coach:gatewayModels '{"match":"tts"}'`. */
export const gatewayModels = internalAction({
  args: { match: v.optional(v.string()) },
  returns: v.any(),
  handler: async (_ctx, { match }) => {
    const { getServiceToken } = await import("convex/server");
    const token = await (getServiceToken as any)("ai-gateway");
    const r = await fetch("https://ai-gateway.convex.dev/v1/models", { headers: { Authorization: `Bearer ${token}` } });
    const body = await r.json();
    const ids: any[] = (body.data ?? body.models ?? body) as any[];
    if (match?.startsWith("=")) return ids.filter((m: any) => m.id === match.slice(1));
    return ids
      .map((m: any) => (typeof m === "string" ? m : `${m.id}${m.type ? ` [${m.type}]` : ""}`))
      .filter((id: string) => !match || new RegExp(match, "i").test(id));
  },
});

function wav(pcm: Uint8Array, rate = 24000) {
  const h = new DataView(new ArrayBuffer(44));
  const str = (o: number, t: string) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); str(8, "WAVE"); str(12, "fmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, rate, true);
  h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); str(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(h.buffer), 0);
  out.set(pcm, 44);
  return out;
}

/** Try a gateway transcription model on a clip: `npx convex run coach:sttCheck '{"model":"...","url":"..."}'`. */
export const sttCheck = internalAction({
  args: { model: v.string(), url: v.optional(v.string()), b64: v.optional(v.string()) },
  returns: v.string(),
  handler: async (_ctx, { model, url, b64 }): Promise<string> => {
    const audio = b64 ? Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) : new Uint8Array(await (await fetch(url!)).arrayBuffer());
    const started = Date.now();
    try {
      const r = await transcribe({ model: convexGateway.transcriptionModel(model), audio });
      return `ok ${Date.now() - started}ms ${JSON.stringify(r.text)}`;
    } catch (e) {
      return `failed ${Date.now() - started}ms: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`;
    }
  },
});
