// Speech: the coach's replies and countdown cues, through the Convex AI Gateway.

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { experimental_generateSpeech as generateSpeech, experimental_transcribe as transcribe, generateText } from "ai";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { CUES, VOICES } from "./voices";

const DEFAULT_VOICE = VOICES[0].id;

/**
 * Speak `text` with ElevenLabs through the Convex AI Gateway (billed to the team, no key),
 * store the clip, and return its URL. Null on failure: the app uses the iPhone voice instead.
 */
export async function speakText(ctx: ActionCtx, text: string, voiceId: string | null): Promise<string | null> {
  try {
    const { audio } = await generateSpeech({
      model: convexGateway.speechModel(process.env.COACH_TTS_MODEL ?? "elevenlabs/eleven-multilingual-v2"),
      text,
      voice: voiceId ?? DEFAULT_VOICE,
    });
    const id = await ctx.storage.store(new Blob([audio.uint8Array as BlobPart], { type: audio.mediaType ?? "audio/mpeg" }));
    return await ctx.storage.getUrl(id);
  } catch (e) {
    console.error("Text to speech failed", e);
    return null;
  }
}

/**
 * Speak a finished turn's reply and post it to the transcript. Called by the final generation
 * (fast path) and by the turn's `deliver` step if that didn't happen. `saveReply` keeps only
 * the first copy, and refuses one that's out of date because something new was said.
 */
export async function speakReply(ctx: ActionCtx, a: { turnId: Id<"turns">; speak?: boolean }) {
  const t = await ctx.runQuery(internal.turns.forDelivery, { turnId: a.turnId });
  if (t.replied) return;
  const { text, actions } = await ctx.runQuery(internal.turns.outcome, { threadId: t.threadId, promptMessageId: t.promptMessageId, joinedIds: t.joinedIds });
  const spoken = text || "Done.";
  const voice = await ctx.runQuery(internal.users.voiceOf, { userId: t.userId });
  const t1 = Date.now();
  const audioUrl = a.speak === false ? null : await speakText(ctx, spoken, voice);
  const ttsMs = Date.now() - t1;
  const saved = await ctx.runMutation(internal.training.saveReply, {
    turnId: a.turnId,
    replyTo: t.replyTo,
    text: spoken,
    actions,
    ...(audioUrl ? { audioUrl } : {}),
  });
  await ctx.runMutation(internal.xray.record, {
    userId: t.userId,
    key: a.turnId,
    kind: "speech",
    label: !saved
      ? "Speech discarded: you said more while it was being made"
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
  args: { model: v.string(), voice: v.optional(v.string()), text: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { model, voice, text }): Promise<string> => {
    const started = Date.now();
    try {
      const { audio } = await generateSpeech({
        model: convexGateway.speechModel(model),
        text: text ?? "Nice work. Rest for ninety seconds, then we'll hit the next set.",
        ...(voice ? { voice } : {}),
      });
      const blob = new Blob([audio.uint8Array as BlobPart], { type: audio.mediaType ?? "audio/mpeg" });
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
    return words(r.text) === words(text);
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
    const ok = await saysIt(ctx, url, text);
    if (ok !== false) {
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
      if (cached && cached.verified === null && (await saysIt(ctx, cached.url, text)) !== false) {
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
