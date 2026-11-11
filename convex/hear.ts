// Speech to text for the web app. The page records each utterance itself (web/src/listen.ts)
// and sends it here as a WAV; this transcribes it through the Convex AI Gateway. Fish Audio's
// Transcribe-1 was the fastest model that got every word right on a noisy test clip
// (0.43-0.50s over three tries); Deepgram Nova-3 was close. COACH_STT_MODEL switches it.
// Charged to the user at the gateway's reported cost.

import { getServiceToken } from "convex/server";
import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { HEARING_NANOS_PER_SEC, isBudgetLimit, meterCost } from "./budget";

const STT_MODEL = process.env.COACH_STT_MODEL ?? "fish-audio/transcribe-1";

/**
 * The gateway's transcription endpoint, called directly: its response carries the real cost
 * (`usage.cost`, in dollars), which the AI SDK's transcribe() drops.
 */
async function transcribeWithCost(audio: ArrayBuffer): Promise<{ text: string; costNanos?: number }> {
  const token = await (getServiceToken as any)("ai-gateway");
  const bytes = new Uint8Array(audio);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const host = process.env.CONVEX_INTERNAL_AI_GATEWAY_HOST || "https://ai-gateway.convex.dev";
  const r = await fetch(`${host}/v1/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: STT_MODEL, input_audio: { data: btoa(bin), format: "wav" } }),
  });
  const body = (await r.json()) as { text?: string; usage?: { cost?: number }; error?: { message?: string } };
  if (!r.ok) throw new Error(`transcription failed (${r.status}): ${body.error?.message ?? ""}`);
  const cost = body.usage?.cost;
  return { text: body.text ?? "", ...(typeof cost === "number" ? { costNanos: Math.round(cost * 1e9) } : {}) };
}

export const hear = action({
  args: { audio: v.bytes() },
  returns: v.object({ text: v.string(), ms: v.number(), limited: v.boolean() }),
  handler: async (ctx, { audio }): Promise<{ text: string; ms: number; limited: boolean }> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internal.users.currentId, {});
    if (!userId) throw new ConvexError("Not signed in");
    if (audio.byteLength > 2_000_000) throw new ConvexError("Too long");
    const started = Date.now();
    // 16kHz 16-bit mono WAV: 32,000 bytes a second after the 44-byte header.
    const seconds = Math.max(1, (audio.byteLength - 44) / 32_000);
    try {
      const r = await meterCost(
        ctx,
        { userId, model: STT_MODEL, action: "hearing", what: `${seconds.toFixed(1)}s of speech`, costNanos: Math.ceil(seconds * HEARING_NANOS_PER_SEC) },
        () => transcribeWithCost(audio),
        (r) => r.costNanos,
      );
      return { text: r.text.trim(), ms: Date.now() - started, limited: false };
    } catch (e) {
      if (isBudgetLimit(e)) return { text: "", ms: Date.now() - started, limited: true };
      throw e;
    }
  },
});
