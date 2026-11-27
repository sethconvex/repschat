// One request for a spoken turn (POST /talk, routed in http.ts). The page posts the words it
// heard at a pause (web/src/listen.ts, `transcribe`): the audio as a WAV body, or the words of
// its realtime transcription as `text=` in the `x-talk` header. This action transcribes them, starts the reply's draft
// in this same action (`coach.streamText` with `draft`), asks Jev about them, and streams one response back:
// first the words and Jev's verdict, then the reply's audio sentence by sentence.
//
// The old path took four hops more for the reply's first sound: `hear` scheduled `draftAs`
// (about 55 ms), the words went back to the page and the page asked /speech, /speech waited for
// the sentence to be saved and for its query to run again (about 110 ms after the model sent
// it), and only then asked for the audio. Here the first sentence's text comes from the draft's
// own `fullStream` in this process and goes to text to speech the moment it ends.
//
// The response is a stream of records: one byte for the kind, four (big-endian) for the
// length, then the payload. Kind 1 is JSON: `heard` (the words; `hear`'s result), `sentence`
// (sentence `i` of the reply begins: its text and where it starts in the answer), `sentenceEnd`,
// `end` (no more sentences come here). Kind 2 is audio of the current sentence (MP3 bytes).
//
// /talk speaks the draft's own call only. If the reply goes on after tool calls, those later
// calls are spoken by /speech as before (web/src/talk.ts). The draft is claimed before it starts
// (inbox/speech.ts, `claim`), so /speech answers `x-talk` for its call instead of speaking it too.
//
// The page commits the draft by sending the final words under the same clientId with `drafted`
// (inbox/public.ts, sendFor); it plays this stream's audio only once it has sent them, and
// cancels the stream when it drops the draft or the user talks over it. A cancelled stream ends
// this action, and with it the draft's model call if it's still running: a dropped draft is
// gone anyway, and a cut-off reply was stopped by `interrupt`.

import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { HEARING_NANOS_PER_SEC, isBudgetLimit, meterCost } from "./budget";
import { speechResponse } from "./coach";
import type { RouteInputs } from "./conversation";
import { judged, LIVE_MODEL, STT_MODEL, transcribeWithCost } from "./hear";
import { coach } from "./inbox/coach";
import { settleOrphans } from "./inbox/model";
import { sentenceEnd } from "./inbox/speech";

const JSON_RECORD = 1;
const AUDIO_RECORD = 2;

export async function talk(ctx: ActionCtx, req: Request): Promise<Response> {
  const asked = Date.now();
  const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
  if (!userId) return new Response("Not signed in", { status: 401 });
  // In a header, not the query string: the browser caches the CORS preflight per URL, so a
  // fixed URL asks it once instead of before every turn (about one round trip each).
  const params = new URLSearchParams(req.headers.get("x-talk") ?? "");
  const clientId = params.get("c");
  const given = params.get("text");
  const said = Number(params.get("s") ?? "1");
  if (!clientId || clientId.length > 64) return new Response("Bad request", { status: 400 });
  const audio = given === null ? await req.arrayBuffer() : null;
  if (audio && (audio.byteLength < 44 || audio.byteLength > 2_000_000)) return new Response("Bad audio", { status: 400 });
  const body = talkStream(ctx, userId, { clientId, asked, ...(audio ? { audio } : { text: given ?? "", seconds: said }) });
  return new Response(body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

/**
 * The records of a spoken turn for `userId` (the file's top comment), from when the request
 * arrived (`asked`). `talk` streams them as the response; speechProbe.ts reads them in process.
 */
export function talkStream(
  ctx: ActionCtx,
  userId: Id<"users">,
  input: { clientId: string; asked: number } & ({ audio: ArrayBuffer } | { text: string; seconds: number }),
): ReadableStream<Uint8Array> {
  const { clientId, asked } = input;
  const audio = "audio" in input ? input.audio : null;
  const given = "text" in input ? input.text : null;
  const said = "seconds" in input ? input.seconds : 1;

  // Read while the audio is transcribed: what Jev reads, the thread, the draft's options (the
  // app state), and whether the coach speaks at all.
  const inputs: Promise<RouteInputs> = ctx.runQuery(internal.conversation.routeInputs, { userId });
  inputs.catch(() => {});
  const setup = Promise.all([
    ctx.runQuery(internal.inbox.public.threadFor, { userId }),
    ctx.runQuery(internal.inbox.public.draftSetup, { userId, clientId }),
  ]).catch(() => null);
  const speaking = ctx.runQuery(internal.users.speechOf, { userId });
  speaking.catch(() => {});
  const seconds = Math.max(1, audio ? (audio.byteLength - 44) / 32_000 : Math.min(30, said || 1));

  let out!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => void (out = c),
    cancel: () => void (cancelled = true),
  });
  const write = (kind: number, payload: Uint8Array) => {
    if (cancelled) return;
    const head = new Uint8Array(5);
    head[0] = kind;
    new DataView(head.buffer).setUint32(1, payload.length);
    try {
      out.enqueue(head);
      out.enqueue(payload);
    } catch {
      cancelled = true;
    }
  };
  const json = (o: unknown) => write(JSON_RECORD, new TextEncoder().encode(JSON.stringify(o)));
  // Each step's time after the request arrived, for the latency comparison with hear + /speech.
  const marks: Record<string, number> = {};
  const mark = (step: string) => void (marks[step] ??= Date.now() - asked);

  void (async () => {
    let threadId: string | null = null;
    // The claim's end: the call it became, or none (inbox/speech.ts, settleClaim).
    let settled: Promise<void> | null = null;
    try {
      const call = audio ? transcribeWithCost(audio) : Promise.resolve({ text: given ?? "" });
      call.catch(() => {});
      await meterCost(
        ctx,
        { userId, model: audio ? STT_MODEL : LIVE_MODEL, action: "hearing", what: `${seconds.toFixed(1)}s of speech`, costNanos: Math.ceil(seconds * HEARING_NANOS_PER_SEC) },
        async () => null,
      );
      const text = (await call).text.trim();
      mark("words");
      // Jev reads the words beside the draft's start, not after it (hear.ts, judged).
      const verdict = text ? judged(ctx, userId, text.slice(0, 400), clientId, inputs).catch(() => null) : null;
      if (!text) {
        json({ t: "heard", text: "", ms: Date.now() - asked, limited: false });
        return;
      }
      const read = await setup;
      threadId = read?.[0] ?? null;
      // A new account has no thread yet: the old path makes one (inbox/public.ts, draftAs), and its
      // reply is spoken by /speech.
      if (!threadId || !read) {
        await ctx.scheduler.runAfter(0, internal.inbox.public.draftAs, { userId, text, clientMsgId: clientId });
        const j = await verdict;
        json({ t: "heard", text, ms: Date.now() - asked, limited: false, started: true, ...(j ? { judged: j } : {}) });
        return;
      }
      const tid = threadId;
      // `makeTurn` makes these words the turn's, for the race's pick (model.ts, savePick).
      const turn = ctx.runMutation(internal.inbox.public.makeTurn, { threadId: tid, clientId });
      // The claim is in before the page hears the words, so before it can commit the draft and
      // the call's text be saved: /speech never makes audio of this call (inbox/speech.ts).
      const claimed = ctx.runMutation(internal.inbox.speech.claim, { threadId: tid, clientId });
      const drafting = coach.streamText(ctx, { threadId: tid, userId }, { ...read[1], prompt: text, draft: { id: clientId } });
      drafting.catch(() => {});
      // The words go back without waiting for the draft's row, as `hear` does: words committed
      // before it find no draft under their id (handlers.ts, `on`) and start a call of their own, which /speech speaks once
      // the claim settles empty. The claim itself is in by now, so /speech can't race it.
      const j = await verdict;
      await claimed;
      json({ t: "heard", text, ms: Date.now() - asked, limited: false, started: true, ...(j ? { judged: j } : {}) });
      mark("heard");
      const d = await drafting;
      mark("draft");
      settled = (async () => {
        // The draft's call number, once the page's words commit it. d.n() is this process's own
        // state, so it's read every 10 ms until then; /speech waits on the claim meanwhile.
        let over = false;
        void d.finished.finally(() => (over = true));
        while (d.n() < 0 && !over && !cancelled) await new Promise((r) => setTimeout(r, 10));
        const n = d.n();
        if (n >= 0) mark("committed");
        await ctx.runMutation(internal.inbox.speech.settleClaim, { clientId, n: n >= 0 ? n : null });
      })();
      settled.catch(() => {});
      await turn.catch(() => {});
      const { voice, textOnly } = await speaking;
      if (!d.started || textOnly) {
        json({ t: "end", sentences: 0 });
        await d.finished;
        return;
      }

      // The draft's sentences as they end in its text, each sent to text to speech at once; the
      // writer below sends their audio in order. A `text-end` part: the text part ended (a tool
      // call or the end follows), so its last sentence is whole without a full stop.
      type Job = { i: number; start: number; text: string; audio: Promise<Response | null> };
      const jobs: Job[] = [];
      let wake = () => {};
      let over = false;
      const reader = (async () => {
        let all = "";
        // Where the next sentence starts in `all`. Each is cut from there, so a first sentence
        // cut at a comma (`sentenceEnd`) stays as it was when more text arrives.
        let at = 0;
        const push = (end: number) => {
          const raw = all.slice(at, at + end);
          const start = at + (raw.length - raw.trimStart().length);
          at += end;
          const said = raw.trim();
          if (!said) return;
          const i = jobs.length;
          if (i === 0) mark("sentence0");
          const tts = speechResponse(ctx, said, voice, userId).then(
            (r) => (i === 0 && mark("tts0"), r),
            (e) => (console.error("talk speech failed", isBudgetLimit(e) ? "over budget" : e), null),
          );
          jobs.push({ i, start, text: said, audio: tts });
          wake();
        };
        for await (const part of d.fullStream) {
          if (cancelled) break;
          // The lead line (`data-lead`) isn't the model's text; the coach sets none.
          if (part.type === "text-delta") {
            all += part.text;
            for (let end; (end = sentenceEnd(all.slice(at), jobs.length === 0)) > 0; ) push(end);
          }
          // The text part ended (a tool call or the end follows): its last sentence is whole.
          if (part.type === "text-end" && all.slice(at).trim()) push(all.length - at);
        }
        if (!cancelled && all.slice(at).trim()) push(all.length - at);
        over = true;
        wake();
      })();
      for (let next = 0; !cancelled; next++) {
        while (jobs.length <= next && !over) await new Promise<void>((r) => (wake = r));
        const job = jobs[next];
        if (!job) break;
        json({ t: "sentence", i: job.i, start: job.start, text: job.text });
        const res = await job.audio;
        if (res?.body) {
          const r = res.body.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            if (job.i === 0) mark("audio0");
            write(AUDIO_RECORD, value);
            if (cancelled) {
              await r.cancel().catch(() => {});
              break;
            }
          }
        }
        json({ t: "sentenceEnd", i: job.i });
      }
      await reader;
      json({ t: "end", sentences: jobs.length, n: d.n() });
      await d.finished;
    } catch (e) {
      if (isBudgetLimit(e)) json({ t: "heard", text: "", ms: Date.now() - asked, limited: true });
      else {
        console.error("talk failed", e);
        json({ t: "error", message: String(e).slice(0, 200) });
      }
    } finally {
      await settled?.catch(() => {});
      if (threadId) await settleOrphans(threadId).catch(() => {});
      // For the latency comparison (PRESSURE-TEST.md): each step's ms after the request arrived.
      console.log(JSON.stringify({ event: "talkTiming", clientId, at: asked, ...marks, cancelled }));
      try {
        out.close();
      } catch {}
    }
  })();

  return body;
}
