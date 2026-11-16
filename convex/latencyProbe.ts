// How long the AI gateway takes, apart from everything else in a turn: time to the first token
// and to the end, for a few short calls in one action (the first may pay for a new connection),
// and the same for speech. Run: npx convex run latencyProbe:run
import { streamText, generateSpeech } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { VOICES } from "./voices";

export const run = internalAction({
  args: { model: v.optional(v.string()), n: v.optional(v.number()), thinkingOff: v.optional(v.boolean()), warm: v.optional(v.boolean()), speechFirst: v.optional(v.boolean()) },
  handler: async (_ctx, { model, n, thinkingOff, warm, speechFirst }) => {
    const id = model ?? "anthropic/claude-haiku-5.5";
    const out: string[] = [];
    if (warm) {
      const t0 = Date.now();
      await fetch("https://ai-gateway.convex.dev/", { method: "HEAD" }).catch(() => null);
      out.push(`warm-up request: ${Date.now() - t0}ms`);
    }
    if (speechFirst) {
      const t0 = Date.now();
      await generateSpeech({ model: convexGateway.speechModel("elevenlabs/eleven-flash-v2.5"), text: "Rest ninety seconds, then go again.", voice: VOICES[0].id });
      out.push(`speech before any model call: ${Date.now() - t0}ms`);
    }
    for (let i = 0; i < (n ?? 3); i++) {
      const t0 = Date.now();
      let first: number | null = null;
      const r = streamText({
        model: convexGateway.messages(id),
        prompt: "In one short sentence, tell me to rest ninety seconds.",
        maxOutputTokens: 40,
        providerOptions: { anthropic: { effort: "low", ...(thinkingOff ? { thinking: { type: "disabled" } } : {}) } },
      });
      let text = "";
      for await (const d of r.textStream) {
        if (first === null) first = Date.now() - t0;
        text += d;
      }
      out.push(`${id} call ${i + 1}: first token ${first}ms, done ${Date.now() - t0}ms: "${text.trim().slice(0, 60)}"`);
    }
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      await generateSpeech({ model: convexGateway.speechModel("elevenlabs/eleven-flash-v2.5"), text: "Rest ninety seconds, then go again.", voice: VOICES[0].id });
      out.push(`speech call ${i + 1} (36 chars, flash v2.5): ${Date.now() - t0}ms`);
    }
    return out;
  },
});

// Whether the gateway's speech endpoint streams: time to the first audio bytes vs the whole clip,
// per output format. Run: npx convex run latencyProbe:speechStream
export const speechStream = internalAction({
  args: { formats: v.optional(v.array(v.string())), text: v.optional(v.string()) },
  handler: async (_ctx, { formats, text }) => {
    const { getServiceToken } = await import("convex/server");
    const out: string[] = [];
    for (const fmt of formats ?? ["mp3", "mp3", "pcm", "opus"]) {
      const t0 = Date.now();
      const token = await getServiceToken("ai-gateway");
      const res = await fetch("https://ai-gateway.convex.dev/v1/audio/speech", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "elevenlabs/eleven-flash-v2.5", input: text ?? "No need to apologize. Let's switch to something your shoulders can handle.", voice: VOICES[0].id, response_format: fmt }),
      });
      const headersAt = Date.now() - t0;
      if (!res.ok || !res.body) {
        out.push(`${fmt}: ${res.status} ${await res.text()}`);
        continue;
      }
      const reader = res.body.getReader();
      let first: number | null = null;
      let bytes = 0;
      let chunks = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (first === null) first = Date.now() - t0;
        bytes += value.length;
        chunks++;
      }
      out.push(`${fmt}: headers ${headersAt}ms, first bytes ${first}ms, done ${Date.now() - t0}ms, ${bytes} bytes in ${chunks} chunks, ${res.headers.get("content-type")} len=${res.headers.get("content-length")} te=${res.headers.get("transfer-encoding")}`);
    }
    return out;
  },
});

// Where a recorded sentence's time goes: speech, storing the clip, its URL. Run a few in a row.
export const speechParts = internalAction({
  args: { n: v.optional(v.number()) },
  handler: async (ctx, { n }) => {
    const out: string[] = [];
    for (let i = 0; i < (n ?? 3); i++) {
      const t0 = Date.now();
      const { audio } = await generateSpeech({ model: convexGateway.speechModel("elevenlabs/eleven-flash-v2.5"), text: `No need to apologize, number ${i}.`, voice: VOICES[0].id });
      const t1 = Date.now();
      const id = await ctx.storage.store(new Blob([audio.uint8Array as BlobPart], { type: "audio/mpeg" }));
      const t2 = Date.now();
      await ctx.storage.getUrl(id);
      const t3 = Date.now();
      out.push(`speech ${t1 - t0}ms, store ${t2 - t1}ms, url ${t3 - t2}ms`);
      await ctx.storage.delete(id);
    }
    return out;
  },
});
