// The microphone. The page records the mic itself (with the browser's echo cancellation), finds
// where each utterance starts and ends from its loudness, and sends the utterance as a WAV to
// `hear.hear`, which transcribes it through the AI Gateway. The browser's own recognizer is
// not used: its quality and speed vary by browser and it gave poor results.
//
// The mic stays open while the coach talks, so the user can cut in. The moment they start
// talking, the coach's voice drops (duckSpeech). Through a speaker the mic can still hear the
// coach, so words the coach is saying (or just said) are dropped from the front of the
// transcript (userPart); the coach stops only when what's left is the user.

import { useEffect, useRef, useState } from "react";
import { useAction } from "convex/react";
import { api } from "../../convex/_generated/api";
import { audio, duckSpeech, isSpeaking, nowSaying, stopSpeech } from "./audio";

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
const CUT_IN = new Set(["stop", "wait", "pause", "hold", "hang", "shh", "quiet", "enough", "no"]);

/** What's left of `heard` after dropping the leading words that are the coach's own echo. */
export function userPart(heard: string, echo: string): string {
  const said = new Set(words(echo));
  const parts = heard.trim().split(/\s+/);
  let i = 0;
  while (i < parts.length && words(parts[i]).every((w) => said.has(w))) i++;
  return parts.slice(i).join(" ");
}
/** Enough of the user to stop the coach: two words, or one like "stop" or "wait". */
const isCutIn = (part: string) => {
  const w = words(part);
  return w.length >= 2 || (w.length === 1 && CUT_IN.has(w[0]));
};

export const canListen =
  typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== "undefined";

// ---------- finding utterances ----------
// Frames of 20ms. Speech starts when the level stays well above the room's noise floor for
// 60ms, and ends after 0.8s below it. 0.4s before the start is kept, so the first word isn't cut.
const FRAME_MS = 20;
const START_FRAMES = 3;
const END_MS = 800;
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

export function useListener(onFinal: (text: string) => void) {
  const [on, setOn] = useState(false); // the user wants the mic open
  const [hearing, setHearing] = useState(""); // shown while they talk and while it's transcribed
  const [error, setError] = useState<string | null>(null);
  const hear = useAction(api.hear.hear);
  const final = useRef(onFinal);
  final.current = onFinal;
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

      const finish = () => {
        const chunks = speech;
        const voiced = voicedMs;
        const wasDucked = ducked;
        speech = null;
        silentMs = 0;
        voicedMs = 0;
        ducked = false;
        if (!chunks || voiced < MIN_VOICED_MS) {
          if (wasDucked) duckSpeech(false);
          if (!inFlight.current) setHearing("");
          return;
        }
        inFlight.current++;
        const endedAt = performance.now();
        const pending = hear({ audio: toWav(chunks, rate) }).then(
          (r) => {
            // How long after they stopped talking the words arrived (the model's share in brackets).
            console.info(`[hear] ${Math.round(performance.now() - endedAt + END_MS)}ms after speech ended (model ${r.ms}ms): ${r.text}`);
            return r.text;
          },
          (e) => {
            console.warn("transcription failed", e);
            return "";
          },
        );
        queue.current = queue.current.then(async () => {
          const heard = await pending;
          inFlight.current--;
          if (!inFlight.current && !speech) setHearing("");
          const echo = nowSaying();
          const text = echo ? userPart(heard, echo) : heard;
          if (text && (isCutIn(text) || !echo)) {
            if (isSpeaking()) stopSpeech();
            final.current(text);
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
            voicedMs = above * FRAME_MS;
            above = 0;
            setHearing("…");
            if (isSpeaking()) {
              duckSpeech(true);
              ducked = true;
            }
          }
          return;
        }
        speech.push(f);
        if (level > Math.max(floor * 2, 0.008)) {
          voicedMs += FRAME_MS;
          silentMs = 0;
        } else silentMs += FRAME_MS;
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
