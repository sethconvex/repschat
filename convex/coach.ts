// Speech: the coach's replies and countdown cues, through the Convex AI Gateway.

import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { experimental_generateSpeech as generateSpeech, generateText } from "ai";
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


/** Countdown clips in the user's voice, as { text, url }. Made once per voice, then cached. */
export const cueClips = action({
  args: {},
  returns: v.array(v.object({ text: v.string(), url: v.string() })),
  handler: async (ctx): Promise<Array<{ text: string; url: string }>> => {
    const userId = await ctx.runQuery(internal.training.currentUserId, {});
    const c = await ctx.runQuery(internal.training.coachContext, { userId });
    const voiceId = c.voiceId ?? DEFAULT_VOICE;
    const out: Array<{ text: string; url: string }> = [];
    for (const text of CUES) {
      let url = await ctx.runQuery(internal.voices.cachedCue, { voiceId, text });
      if (!url) {
        const { audio } = await generateSpeech({
          model: convexGateway.speechModel("elevenlabs/eleven-multilingual-v2"),
          text,
          voice: voiceId,
        });
        const storageId = await ctx.storage.store(
          new Blob([audio.uint8Array as BlobPart], { type: audio.mediaType ?? "audio/mpeg" }),
        );
        await ctx.runMutation(internal.voices.saveCue, { voiceId, text, storageId });
        url = await ctx.storage.getUrl(storageId);
      }
      if (url) out.push({ text, url });
    }
    return out;
  },
});
