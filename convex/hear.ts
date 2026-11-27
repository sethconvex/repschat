// Speech to text for the web app. The page records each utterance itself (web/src/listen.ts)
// and sends it here as a WAV; this transcribes it through the Convex AI Gateway. Fish Audio's
// Transcribe-1 was the fastest model that got every word right on a noisy test clip
// (0.43-0.50s over three tries); Deepgram Nova-3 was close. COACH_STT_MODEL switches it.
// Charged to the user at the gateway's reported cost.

import { getServiceToken } from "convex/server";
import { ConvexError, v } from "convex/values";
import { action, type ActionCtx } from "./_generated/server";
import type { RouteInputs } from "./conversation";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { HEARING_NANOS_PER_SEC, isBudgetLimit, meterCost } from "./budget";
import { askFinished, askJev, type Turn } from "./router";
import { expectPick, type EarlyPick } from "./earlyPick";

export const STT_MODEL = process.env.COACH_STT_MODEL ?? "fish-audio/transcribe-1";

/**
 * The gateway's transcription endpoint, called directly: its response carries the real cost
 * (`usage.cost`, in dollars), which the AI SDK's transcribe() drops.
 */
export async function transcribeWithCost(audio: ArrayBuffer): Promise<{ text: string; costNanos?: number }> {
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

// `judge`: the words so far, at a pause (web/src/listen.ts). Jev is asked right after the
// transcript, here, instead of by a second call from the page (agent.heardAll): that saves a
// round trip before the opener plays, and the opener is kept for `clientId` before the page
// sends the words, so the turn always has it (turns.ts, takeFirstOpener).
export type Judged = { p: number; sound: string | null; strong: boolean };
type Heard = { text: string; ms: number; limited: boolean; judged?: Judged; started?: boolean };

/**
 * Jev's two calls on the words, made together: whether they're done and which opener fits
 * (router.ts, askFinished), and whether the strong model should answer (askJev, the same call
 * the turn would make, on the same chat lines and app state). Both are kept for the turn under
 * `clientId` (conversation.setOpener), and the page paces the opener by the model (web/src/talk.ts).
 */
export async function judged(ctx: ActionCtx, userId: Id<"users">, said: string, clientId: string, inputs: Promise<RouteInputs>): Promise<Judged> {
  // Registered before the first await, so the draft that /talk starts next sees it (earlyPick.ts).
  const settle = expectPick(clientId);
  try {
    return await judgedNow(ctx, userId, said, clientId, inputs, settle);
  } finally {
    settle(null);
  }
}

async function judgedNow(
  ctx: ActionCtx,
  userId: Id<"users">,
  said: string,
  clientId: string,
  inputs: Promise<RouteInputs>,
  settle: (pick: EarlyPick | null) => void,
): Promise<Judged> {
  const { settings: S, state, routine, lines, openers } = await inputs;
  const routes = !!S.strong && S.strong !== S.fast;
  const turns: Turn[] = [...lines, { role: "user", text: `${said}\n<app_state>\n${state}\n</app_state>` }];
  const asked = routes && !routine ? askJev(turns, { setup: S.jevSetup, abortSignal: AbortSignal.timeout(1500) }).catch(() => null) : Promise.resolve(null);
  const [done, hard] = await Promise.all([askFinished(lines.map((l) => `${l.role === "user" ? "user" : "coach"}: ${l.text}`), said, openers), asked]);
  // The draft's race gets the pick and the opener together, as pickReply would return them, so
  // the opener plays whichever path picked (earlyPick.ts).
  settle(routes && hard ? { strong: hard.p >= S.jevThreshold, ...(done.sound ? { say: done.sound } : {}) } : null);
  const strong = routes && (routine || (hard !== null && hard.p >= S.jevThreshold));
  const route = routes && (routine || hard) ? { strong, p: routine ? 1 : hard!.p } : undefined;
  const kept: boolean = await ctx.runMutation(internal.conversation.setOpener, { userId, clientId, ...(done.sound ? { text: done.sound } : {}), ...(route ? { route } : {}) });
  return { p: done.p, sound: kept ? done.sound : null, strong };
}
export const hear = action({
  // `judge.start`: also start the reply now, held as a draft under `clientId` (agent.talk with
  // `draft: true`), with these talk arguments. The page commits or drops it like one it sent
  // (web/src/talk.ts); starting it here saves the round trip of the words to the page and back.
  // `text` and `seconds` in place of `audio`: words the page already has from ElevenLabs'
  // realtime transcription (web/src/live.ts, `liveToken` below), and how long they took to say.
  args: {
    audio: v.optional(v.bytes()),
    text: v.optional(v.string()),
    seconds: v.optional(v.number()),
    judge: v.optional(
      v.object({
        clientId: v.string(),
        start: v.optional(v.object({ speak: v.optional(v.boolean()), localTime: v.optional(v.string()), audio: v.optional(v.literal("phone")) })),
      }),
    ),
  },
  returns: v.object({
    text: v.string(),
    ms: v.number(),
    limited: v.boolean(),
    judged: v.optional(v.object({ p: v.number(), sound: v.union(v.string(), v.null()), strong: v.boolean() })),
    started: v.optional(v.boolean()),
  }),
  handler: async (ctx, { audio, text: given, seconds: said, judge }): Promise<Heard> => {
    const userId: Id<"users"> | null = await ctx.runQuery(internal.users.currentId, {});
    if (!userId) throw new ConvexError("Not signed in");
    if (!audio && given === undefined) throw new ConvexError("No audio");
    if (audio && audio.byteLength > 2_000_000) throw new ConvexError("Too long");
    const started = Date.now();
    // What Jev reads, read while the audio is transcribed.
    const inputs: Promise<RouteInputs> | undefined = judge ? ctx.runQuery(internal.conversation.routeInputs, { userId }) : undefined;
    inputs?.catch(() => {});
    // The reply draft's thread and options (the app state), read while the audio is transcribed
    // too, so draftAs sends the model request without reading them first. Null for a new account.
    const setup = judge?.start
      ? Promise.all([
          ctx.runQuery(internal.inbox.public.threadFor, { userId }),
          ctx.runQuery(internal.inbox.public.draftSetup, { userId, clientId: judge.clientId }),
        ]).catch(() => null)
      : undefined;
    // 16kHz 16-bit mono WAV: 32,000 bytes a second after the 44-byte header.
    const seconds = Math.max(1, audio ? (audio.byteLength - 44) / 32_000 : Math.min(30, said ?? 1));
    try {
      // The transcription starts at once and the budget is reserved and settled while it runs, as
      // speech is (coach.ts, speechResponse): metering around the call put two mutations, about
      // 150 ms, between the end of the audio and the words. It's charged at the per-second
      // estimate the reservation uses. Over the cap meterCost throws and the words are dropped.
      const call = audio ? transcribeWithCost(audio) : Promise.resolve({ text: given ?? "" });
      call.catch(() => {});
      await meterCost(
        ctx,
        { userId, model: audio ? STT_MODEL : LIVE_MODEL, action: "hearing", what: `${seconds.toFixed(1)}s of speech`, costNanos: Math.ceil(seconds * HEARING_NANOS_PER_SEC) },
        async () => null,
      );
      const r = await call;
      const text = r.text.trim();
      if (!judge || !text) return { text, ms: Date.now() - started, limited: false };
      // The reply's draft starts alongside Jev (inbox/public.ts, draftAs), before the words go
      // back to the page. The page then sends no partial for them (web/src/talk.ts, onDraft).
      if (judge.start) {
        const read = await setup;
        const ready = read?.[0] ? { threadId: read[0], options: read[1] } : {};
        await ctx.scheduler.runAfter(0, internal.inbox.public.draftAs, { userId, text, clientMsgId: judge.clientId, scheduledAt: Date.now(), ...ready });
      }
      const j = await judged(ctx, userId, text.slice(0, 400), judge.clientId, inputs!).catch(() => null);
      return { text, ms: Date.now() - started, limited: false, ...(j ? { judged: j } : {}), ...(judge.start ? { started: true } : {}) };
    } catch (e) {
      if (isBudgetLimit(e)) return { text: "", ms: Date.now() - started, limited: true };
      throw e;
    }
  },
});

export const LIVE_MODEL = "elevenlabs/scribe_v2_realtime";

/**
 * A single-use token for ElevenLabs' realtime transcription, which the page streams each
 * utterance to as it's spoken (web/src/live.ts), so the words are ready about when they stop
 * talking instead of half a second after. Null without ELEVENLABS_API_KEY: the page then sends
 * each utterance to `hear` as audio. The token is good for one connection, opened within 15
 * minutes and closed after `max_session_duration_seconds`.
 */
export const liveToken = action({
  args: {},
  returns: v.union(v.string(), v.null()),
  handler: async (ctx): Promise<string | null> => {
    const key = process.env.ELEVENLABS_API_KEY;
    if (!key) return null;
    const userId: Id<"users"> | null = await ctx.runQuery(internal.users.currentId, {});
    if (!userId) throw new ConvexError("Not signed in");
    const r = await fetch("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe?max_session_duration_seconds=900", {
      method: "POST",
      headers: { "xi-api-key": key },
    });
    if (!r.ok) {
      console.warn(`ElevenLabs token failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
      return null;
    }
    return ((await r.json()) as { token?: string }).token ?? null;
  },
});
