// The microphone. The page records the mic itself (with the browser's echo cancellation), finds
// where each utterance starts and ends from its loudness, and streams it to ElevenLabs' realtime
// transcription as it's spoken (live.ts) when the deployment has a key; otherwise, or when that
// fails, it sends the utterance as a WAV to `hear.hear`, which transcribes it through the AI Gateway. The browser's own recognizer is
// not used: its quality and speed vary by browser and it gave poor results.
//
// At a short pause (DRAFT_MS) the words so far are transcribed and handed to `onDraft`, which
// starts the turn held on the server and asks Jev whether they're done (App.tsx). If Jev is sure,
// the utterance ends right there, so the reply starts about half a second sooner than waiting
// out END_MS; and when the pause does run out, those words are already transcribed.
//
// The mic stays open while the coach talks, so the user can cut in. The moment they start
// talking, the coach's voice drops (duckSpeech). Through a speaker the mic can still hear the
// coach, so words the coach is saying (or just said) are dropped from the front of the
// transcript (userPart); the coach stops only when what's left is the user.

import { useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "../../convex/_generated/api";
import { audio, duckSpeech, isSpeaking, nowSaying, stopSpeech } from "./audio";

import { isCutIn, userPart } from "./echo";
import { LivePool, type LiveUtterance } from "./live";

export const canListen =
  typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== "undefined";

// ---------- finding utterances ----------
// Frames of 20ms. Speech starts when the level stays well above the room's noise floor for
// 60ms, and ends after 0.8s below it. 0.4s before the start is kept, so the first word isn't cut.
const FRAME_MS = 20;
const START_FRAMES = 3;
const END_MS = 800;
// A pause this long sends a draft (see the top). Jev's probability that they're done at or above
// DONE_P ends the utterance at once. Measured on 2026-11-26 (convex/jevProbe.ts, `finished`):
// words that stop partway score 0.04-0.13 ("I want to", "Start a timer for"), and up to 0.32 for a
// sentence that may go on ("So yesterday I did squats"); finished ones score 0.46-0.97, with
// greetings lowest ("Hi." 0.54, "Good morning." 0.46-0.80). At 0.8 those waited out END_MS.
const DRAFT_MS = 200;
const DONE_P = 0.45;
const PREROLL_MS = 400;
const MIN_VOICED_MS = 240;
const MAX_MS = 25_000;
const OUT_RATE = 16000;

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor("mic-tap", Tap);
`;
let workletLoaded: Promise<void> | null = null;

function rms(f: Float32Array) {
  let s = 0;
  for (let i = 0; i < f.length; i++) s += f[i] * f[i];
  return Math.sqrt(s / f.length);
}

/** 16kHz 16-bit mono WAV, which every transcription model takes. */
function toWav(chunks: Float32Array[], rate: number): ArrayBuffer {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = rate / OUT_RATE;
  const n = Math.floor(total / ratio);
  const buf = new ArrayBuffer(44 + n * 2);
  const h = new DataView(buf);
  const str = (o: number, t: string) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  h.setUint32(4, 36 + n * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  h.setUint32(16, 16, true);
  h.setUint16(20, 1, true);
  h.setUint16(22, 1, true);
  h.setUint32(24, OUT_RATE, true);
  h.setUint32(28, OUT_RATE * 2, true);
  h.setUint16(32, 2, true);
  h.setUint16(34, 16, true);
  str(36, "data");
  h.setUint32(40, n * 2, true);
  const all = new Float32Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  for (let i = 0; i < n; i++) {
    // Average the samples that fall in this output sample: a cheap low-pass before dropping rate.
    const a = Math.floor(i * ratio);
    const b = Math.max(a + 1, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += all[j];
    const v = Math.max(-1, Math.min(1, s / (b - a)));
    h.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return buf;
}

/** Jev's verdict on a draft, made by the transcription call itself (convex/hear.ts, `judge`). */
/** `started`: the transcription call also started the held reply under `clientId` (`Drafts.startArgs`). */
export type Judged = { clientId: string; p: number; sound: string | null; strong: boolean; started: boolean };

export type Drafts = {
  /** The words so far, at a short pause: Jev's probability they're done, or null for no draft. */
  onDraft: (text: string, judged?: Judged) => Promise<number | null>;
  /** They kept talking after a draft: it wasn't what they meant. */
  onDraftStale: () => void;
  /** The talk arguments for the transcription call to start a held reply with, or null for none (a reply is still due). */
  startArgs: () => StartArgs | null;
  /** Drop a held reply the transcription call started whose words went unused. */
  dropStarted: (clientId: string) => void;
  /**
   * The words at a pause, sent to /talk (talk.ts, `talkTurn`) instead of `hear`: it transcribes
   * them, starts the held reply and streams its audio in the same request. Null: use `hear`.
   */
  talk?: (input: { audio: ArrayBuffer } | { text: string; seconds: number }, clientId: string) => Promise<Heard> | null;
};
/** What a transcription call answers (convex/hear.ts, `hear`; convex/talk.ts sends the same). */
export type Heard = { text: string; ms: number; limited: boolean; judged?: { p: number; sound: string | null; strong: boolean }; started?: boolean };
export type StartArgs = { speak?: boolean; localTime?: string; audio?: "phone" };

/** `endedAt`: performance.now() when their voice stopped (the last loud frame), for the X-ray's timing. */
export function useListener(onFinal: (text: string, endedAt: number) => void, drafts?: Drafts) {
  const [on, setOn] = useState(false); // the user wants the mic open
  const [hearing, setHearing] = useState(""); // shown while they talk and while it's transcribed
  const [error, setError] = useState<string | null>(null);
  const hear = useAction(api.hear.hear);
  const liveToken = useAction(api.hear.liveToken);
  const final = useRef(onFinal);
  final.current = onFinal;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const stopRef = useRef<(() => void) | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve()); // transcripts are sent in the order spoken
  const inFlight = useRef(0);

  async function begin() {
    try {
      const c = audio();
      if (c.state === "suspended") await c.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      workletLoaded ??= c.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
      await workletLoaded;
      const src = c.createMediaStreamSource(stream);
      const tap = new AudioWorkletNode(c, "mic-tap");
      src.connect(tap);

      const rate = c.sampleRate;
      // Realtime transcription when the deployment has it (live.ts); each utterance takes a
      // connection opened ahead, and its words come from there instead of an upload.
      const pool = new LivePool(() => liveToken({}), rate);
      let live: LiveUtterance | null = null;
      const frameLen = Math.round((rate * FRAME_MS) / 1000);
      let frame = new Float32Array(frameLen);
      let fill = 0;
      let floor = 0.005;
      const preroll: Float32Array[] = [];
      let speech: Float32Array[] | null = null;
      let above = 0;
      let silentMs = 0;
      let voicedMs = 0;
      let ducked = false;
      let lastVoiceAt = 0; // performance.now() of the last loud frame

      // The draft for the current pause, with its transcript. Talking again clears it, so one
      // that's still here when the pause runs out holds exactly these words.
      // `stale`: they talked again after it. A draft whose utterance ended meanwhile still goes
      // to Jev: the transcript usually takes longer than END_MS, and Jev's opener is still wanted.
      let draft: { text: Promise<string>; stale: boolean } | null = null;
      // `judge`: also ask Jev about these words, under this draft's clientId (convex/hear.ts).
      // `stream`: the utterance's realtime connection: its words so far, sent as text. Without
      // one, or when it fails or is late, the audio is uploaded and transcribed (convex/hear.ts).
      const transcribe = (chunks: Float32Array[], quietMs: number, judge?: { clientId: string; start?: StartArgs }, stream?: LiveUtterance | null) => {
        const endedAt = performance.now();
        const seconds = chunks.reduce((n, x) => n + x.length, 0) / rate;
        // A pause that starts the held reply goes to /talk, which also speaks it (talk.ts).
        const viaTalk = (input: { audio: ArrayBuffer } | { text: string; seconds: number }): Promise<Heard> | null =>
          judge?.start ? (draftsRef.current?.talk?.(input, judge.clientId)?.catch((e) => {
            // /talk failed before the words came back: the old path still works.
            console.warn("[talk] failed, using hear:", e?.message ?? e);
            return hear({ ...input, judge });
          }) ?? null) : null;
        const upload = () => {
          const audio = toWav(chunks, rate);
          return viaTalk({ audio }) ?? hear({ audio, ...(judge ? { judge } : {}) });
        };
        const sent: Promise<Heard> = stream
          ? stream.commit().then(
              (text) => {
                console.info(`[live] words ${Math.round(performance.now() - endedAt + quietMs)}ms after speech ended: ${text}`);
                return viaTalk({ text, seconds }) ?? hear({ text, seconds, ...(judge ? { judge } : {}) });
              },
              (e) => {
                console.warn("[live] no words, uploading instead:", e?.message ?? e);
                return upload();
              },
            )
          : upload();
        return sent.then(
          (r) => {
            // How long after they stopped talking the words arrived (the model's share in brackets).
            console.info(`[hear] ${Math.round(performance.now() - endedAt + quietMs)}ms after speech ended (model ${r.ms}ms): ${r.text}`);
            return { text: r.text, started: !!r.started, judged: r.judged && judge ? { clientId: judge.clientId, ...r.judged, started: !!r.started } : undefined };
          },
          (e) => {
            console.warn("transcription failed", e);
            return { text: "", started: false, judged: undefined };
          },
        );
      };
      const sendDraft = () => {
        console.info(`[draft] pause after ${voicedMs}ms of speech`);
        // While the coach is talking the transcript may hold its echo, which Jev mustn't judge:
        // then the words are filtered first and Jev asked after (talk.ts, startDraft).
        const start = nowSaying() ? null : (draftsRef.current?.startArgs() ?? null);
        const judge = nowSaying() ? undefined : { clientId: crypto.randomUUID(), ...(start ? { start } : {}) };
        const heard = transcribe([...speech!], DRAFT_MS, judge, live);
        const mine = { text: heard.then((h) => h.text), stale: false };
        draft = mine;
        void heard.then(async ({ text, judged, started }) => {
          const echo = nowSaying();
          const words = echo ? userPart(text, echo) : text;
          // The held reply was started on these exact words: drop it if they aren't what's used.
          const unused = !words || mine.stale || !draftsRef.current || !!echo;
          if (started && unused && judge) draftsRef.current?.dropStarted(judge.clientId);
          if (!words || mine.stale || !draftsRef.current) return;
          const p = await draftsRef.current.onDraft(words, echo ? undefined : judged);
          // Still the same pause, and Jev is sure they're done: end it now.
          if (p !== null && p >= DONE_P && draft === mine && speech) {
            console.info(`[draft] done at p=${p.toFixed(2)}, ${silentMs}ms into the pause`);
            finish();
          }
        });
      };

      const finish = () => {
        const chunks = speech;
        const voiced = voicedMs;
        const wasDucked = ducked;
        const reuse = draft?.text ?? null;
        const endedAt = lastVoiceAt || performance.now();
        const stream = live;
        live = null;
        draft = null;
        speech = null;
        silentMs = 0;
        voicedMs = 0;
        ducked = false;
        if (!chunks || voiced < MIN_VOICED_MS) {
          stream?.close();
          if (wasDucked) duckSpeech(false);
          if (!inFlight.current) setHearing("");
          return;
        }
        inFlight.current++;
        const pending = reuse ?? transcribe(chunks, END_MS, undefined, stream).then((h) => h.text);
        void pending.finally(() => stream?.close());
        queue.current = queue.current.then(async () => {
          const heard = await pending;
          inFlight.current--;
          if (!inFlight.current && !speech) setHearing("");
          const echo = nowSaying();
          const text = echo ? userPart(heard, echo) : heard;
          if (text && (isCutIn(text) || !echo)) {
            if (isSpeaking()) stopSpeech({ cutIn: true });
            final.current(text, endedAt);
          } else if (wasDucked) duckSpeech(false); // only the coach's own echo: carry on
        });
      };

      const onFrame = (f: Float32Array) => {
        const level = rms(f);
        if (!speech) {
          preroll.push(f);
          while (preroll.length * FRAME_MS > PREROLL_MS) preroll.shift();
          if (level > Math.max(floor * 3.5, 0.012)) above++;
          else {
            above = 0;
            floor = Math.max(0.002, floor * 0.95 + level * 0.05);
          }
          if (above >= START_FRAMES) {
            speech = [...preroll];
            preroll.length = 0;
            live = pool.take();
            for (const p of speech) live?.push(p);
            voicedMs = above * FRAME_MS;
            lastVoiceAt = performance.now();
            above = 0;
            if (isSpeaking()) {
              duckSpeech(true);
              ducked = true;
            }
          }
          return;
        }
        speech.push(f);
        live?.push(f);
        if (level > Math.max(floor * 2, 0.008)) {
          voicedMs += FRAME_MS;
          // The dots show once it's clearly speech, and not while the coach talks (it's usually
          // the coach's own voice, which comes and goes): a cough or an echo doesn't flash them.
          if (voicedMs >= MIN_VOICED_MS && voicedMs - FRAME_MS < MIN_VOICED_MS && !isSpeaking()) setHearing("…");
          silentMs = 0;
          lastVoiceAt = performance.now();
          // Talking again after a draft: it wasn't what they meant.
          if (draft) {
            draft.stale = true;
            draft = null;
            draftsRef.current?.onDraftStale();
          }
        } else silentMs += FRAME_MS;
        if (silentMs === DRAFT_MS && !draft && voicedMs >= MIN_VOICED_MS && draftsRef.current) sendDraft();
        if (silentMs >= END_MS || speech.length * FRAME_MS >= MAX_MS) finish();
      };

      tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
        const d = e.data;
        let i = 0;
        while (i < d.length) {
          const take = Math.min(frameLen - fill, d.length - i);
          frame.set(d.subarray(i, i + take), fill);
          fill += take;
          i += take;
          if (fill === frameLen) {
            onFrame(frame);
            frame = new Float32Array(frameLen);
            fill = 0;
          }
        }
      };

      stopRef.current = () => {
        pool.stop();
        live?.close();
        live = null;
        tap.port.onmessage = null;
        src.disconnect();
        tap.disconnect();
        stream.getTracks().forEach((t) => t.stop());
        if (ducked) duckSpeech(false);
        setHearing("");
      };
    } catch (e) {
      console.warn("mic", e);
      setError("The browser blocked the microphone. Allow it in the address bar, or type instead.");
      setOn(false);
    }
  }

  function end() {
    stopRef.current?.();
    stopRef.current = null;
  }

  useEffect(() => () => end(), []);

  return {
    on,
    hearing,
    error,
    toggle() {
      setError(null);
      const next = !on;
      setOn(next);
      if (next) void begin();
      else end();
    },
  };
}
