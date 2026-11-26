// Sound in the browser. Everything goes through one AudioContext, which the first click or key
// press unlocks (browsers block sound until then). Countdown cues play at once; spoken replies
// wait their turn and never talk over a cue.

let ctx: AudioContext | null = null;
const clips = new Map<string, AudioBuffer>(); // cue text → decoded clip
const decoded = new Map<string, Promise<AudioBuffer | null>>(); // url → clip
let busyUntil = 0; // context time when the current sound ends
const listeners = new Set<(playing: boolean) => void>();
let playing = 0;
const audible: string[] = []; // words being played right now, to tell the coach's echo from the user
const speech = new Set<AudioScheduledSourceNode>(); // spoken replies playing, so they can be cut off
let generation = 0; // bumped by stopSpeech(); queued replies from before it are dropped

export function audio(): AudioContext {
  if (!ctx) ctx = new AudioContext();
  return ctx;
}

// Spoken replies go through one gain node, so the coach can drop its voice the moment the user
// starts talking over it (duckSpeech) and stop or carry on once we know what they said.
let speechOut: GainNode | null = null;
function speechNode() {
  const c = audio();
  if (!speechOut) {
    speechOut = c.createGain();
    speechOut.connect(c.destination);
  }
  return speechOut;
}
export function duckSpeech(on: boolean) {
  const g = speechNode().gain;
  const t = audio().currentTime;
  g.cancelScheduledValues(t);
  g.setTargetAtTime(on ? 0.25 : 1, t, 0.05);
}

/** Call from a user gesture. */
export function unlockAudio() {
  const c = audio();
  if (c.state === "suspended") c.resume();
}
export const audioLocked = () => !ctx || ctx.state !== "running";

/** What the speakers are saying right now (spoken replies and countdown words). */
export const nowSaying = () => {
  const now = Date.now();
  while (recent.length && recent[0].until < now) recent.shift();
  return [...audible, ...recent.map((r) => r.text)].join(" ");
};
// Recognition lags the speaker by a second or so, so the coach's words count as echo a bit longer.
const recent: Array<{ text: string; until: number }> = [];
function finishedSaying(text: string) {
  audible.splice(audible.indexOf(text), 1);
  recent.push({ text, until: Date.now() + 2500 });
}
const streaming = new Set<HTMLAudioElement>(); // fetched replies playing as they download
export const isSpeaking = () => speech.size > 0 || streaming.size > 0 || (typeof speechSynthesis !== "undefined" && speechSynthesis.speaking);
/** Changes when the user cuts in (stopSpeech): a reply fetched before then is dropped. */
export const speechGeneration = () => generation;

// Told inside stopSpeech when the user cut in, before it returns (talk.ts): the speaker reports
// how much they heard there and then, so its `interrupt` goes out before the words that cut in.
// Reported after (once the reply's playback promise settled), it reached the server after those
// words and stopped the reply to them instead.
const cutIns = new Set<() => void>();
export function onCutIn(f: () => void) {
  cutIns.add(f);
  return () => void cutIns.delete(f);
}

/**
 * Stop the reply that's playing and drop any queued behind it. Cues keep going. `cutIn`: the user
 * talked over it (listen.ts), so the speaker tells the server what they heard (`onCutIn`).
 */
export function stopSpeech(opts: { cutIn?: boolean } = {}) {
  if (opts.cutIn) cutIns.forEach((f) => f());
  generation++;
  speech.forEach((src) => {
    try {
      src.stop();
    } catch {}
  });
  streaming.forEach((el) => {
    el.pause();
    el.dispatchEvent(new Event("ended"));
  });
  if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
  duckSpeech(false);
}

/** Tells the mic when sound is playing. */
export function onPlaying(f: (playing: boolean) => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}
/** Count a sound as playing from when it starts (it may be scheduled ahead) until it ends. */
function track(src: AudioScheduledSourceNode, when = 0, text = "") {
  let began = false;
  const begin = () => {
    began = true;
    if (text) audible.push(text);
    if (playing++ === 0) listeners.forEach((f) => f(true));
  };
  const delay = Math.max(0, (when - audio().currentTime) * 1000);
  const timer = delay > 5 ? setTimeout(begin, delay) : (begin(), null);
  src.addEventListener("ended", () => {
    if (timer) clearTimeout(timer);
    if (began && text) finishedSaying(text);
    if (began && --playing === 0) listeners.forEach((f) => f(false));
  });
}

/**
 * The AudioContext time at which a sound must start so it is heard at `perfMs` (in
 * performance.now() terms). getOutputTimestamp says which context time is reaching the
 * speaker right now, so this already allows for the output's latency (Bluetooth included).
 */
function contextTimeFor(perfMs: number) {
  const c = audio();
  const ts = c.getOutputTimestamp?.();
  if (ts?.contextTime !== undefined && ts.performanceTime) {
    return ts.contextTime + (perfMs - ts.performanceTime) / 1000;
  }
  const latency = c.outputLatency || c.baseLatency || 0;
  return c.currentTime + (perfMs - performance.now()) / 1000 - latency;
}

/** Play a countdown clip (or the start tone, for null) so it's heard at `perfMs`. Returns a cancel. */
export function scheduleCue(text: string | null, perfMs: number): (() => void) | null {
  if (audioLocked()) return null;
  const c = audio();
  const when = contextTimeFor(perfMs);
  if (when < c.currentTime - 0.05) return null; // too late to be in sync
  const at = Math.max(c.currentTime, when);
  if (text === null) return toneAt(at);
  const b = clips.get(text);
  if (!b) return null;
  const src = c.createBufferSource();
  src.buffer = b;
  src.connect(c.destination);
  src.start(at);
  busyUntil = Math.max(busyUntil, at + b.duration);
  track(src, at, text);
  return () => {
    try {
      src.stop();
    } catch {}
  };
}

function load(url: string): Promise<AudioBuffer | null> {
  let p = decoded.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => r.arrayBuffer())
      .then((b) => audio().decodeAudioData(b))
      .catch((e) => {
        console.warn("audio load failed", e);
        decoded.delete(url);
        return null;
      });
    decoded.set(url, p);
  }
  return p;
}

export async function loadCueClips(list: Array<{ text: string; url: string }>) {
  await Promise.all(
    list.map(async ({ text, url }) => {
      const b = await load(url);
      if (b) clips.set(text, b);
    }),
  );
}

function play(buf: AudioBuffer, at = 0, text = "", isSpeech = false) {
  const c = audio();
  const src = c.createBufferSource();
  src.buffer = buf;
  src.connect(isSpeech ? speechNode() : c.destination);
  const when = Math.max(c.currentTime, at);
  src.start(when);
  busyUntil = Math.max(busyUntil, when + buf.duration);
  track(src, when, text);
  if (isSpeech) speech.add(src);
  return new Promise<void>((r) =>
    src.addEventListener("ended", () => {
      speech.delete(src);
      r();
    }),
  );
}

/** A countdown word ("Five."), right now. Falls back to the browser's voice. */
export function playCue(text: string) {
  const b = clips.get(text);
  if (b) return play(b, 0, text);
  return browserSay(text);
}

/**
 * A soft tick when they turn the mic on. Browsers keep a page silent until it makes a sound in
 * response to a tap: a tab whose first sound comes later, from a reply, can be muted. Played from
 * the mic button's click, this is that first sound, and it tells them the mic is listening.
 */
export function playMicTone() {
  unlockAudio();
  const c = audio();
  const t = c.currentTime + 0.01;
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = "sine";
  o.frequency.setValueAtTime(880, t);
  o.frequency.exponentialRampToValueAtTime(1320, t + 0.08);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
  o.connect(g).connect(c.destination);
  o.start(t);
  o.stop(t + 0.13);
}

/** Two short rising beeps: the timer started. */
export function playStartTone() {
  toneAt(audio().currentTime + 0.02);
}

function toneAt(t: number) {
  const c = audio();
  const nodes: OscillatorNode[] = [];
  for (const [i, f] of [660, 990].entries()) {
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = f;
    o.type = "sine";
    const s = t + i * 0.16;
    g.gain.setValueAtTime(0, s);
    g.gain.linearRampToValueAtTime(0.6, s + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, s + 0.14);
    o.connect(g).connect(c.destination);
    o.start(s);
    o.stop(s + 0.15);
    track(o, s);
    nodes.push(o);
  }
  busyUntil = Math.max(busyUntil, t + 0.32);
  return () =>
    nodes.forEach((o) => {
      try {
        o.stop();
      } catch {}
    });
}

let queue: Promise<void> = Promise.resolve();

/** A spoken reply: its ElevenLabs audio, or the browser's voice. Queued behind other speech. */
export function speak(text: string, url?: string) {
  const gen = generation;
  queue = queue.then(async () => {
    const b = url ? await load(url) : null;
    // Let a cue that's playing finish first.
    const wait = Math.max(0, busyUntil - audio().currentTime);
    if (wait) await new Promise((r) => setTimeout(r, wait * 1000 + 150));
    if (gen !== generation) return; // the user cut in before this started
    if (b) await play(b, 0, text, true);
    else await browserSay(text);
  });
  return queue;
}

function browserSay(text: string): Promise<void> {
  if (!("speechSynthesis" in window)) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05;
    audible.push(text);
    if (playing++ === 0) listeners.forEach((f) => f(true));
    const done = () => {
      finishedSaying(text);
      if (--playing === 0) listeners.forEach((f) => f(false));
      resolve();
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  });
}

// ---------- replies fetched as they're made ----------
// A reply's sentences come from the server's /speech route (convex/http.ts), each streamed from
// the voice model as it's made. Where the browser can (MediaSource with MP3), a sentence starts
// playing with its first bytes instead of after the whole clip has downloaded.
const canStream = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported("audio/mpeg");

/**
 * Queue one fetched sentence. `res` is the /speech response (null: nothing to say). Its x-text
 * header holds the words, for the echo filter and for the browser's voice when there's no audio.
 */
export function speakFetched(res: Promise<Response | null>, onStart?: () => void) {
  const gen = generation;
  queue = queue.then(async () => {
    const r = await res.catch(() => null);
    if (!r) return;
    if (gen !== generation) return void r.body?.cancel().catch(() => {});
    const text = decodeURIComponent(r.headers.get("x-text") ?? "");
    const wait = Math.max(0, busyUntil - audio().currentTime);
    if (wait) await new Promise((ok) => setTimeout(ok, wait * 1000 + 150));
    if (gen !== generation) return void r.body?.cancel().catch(() => {});
    // Recorded already: /speech sends its URL (x-audio) rather than the audio.
    const stored = r.headers.get("x-audio");
    if (stored) {
      const b = await load(stored);
      if (gen !== generation) return;
      onStart?.();
      if (b) await play(b, 0, text, true);
      else if (text) await browserSay(text);
      return;
    }
    if (r.status === 204 || !r.body) {
      onStart?.();
      if (text) await browserSay(text);
      return;
    }
    if (canStream) await playStream(r, text, onStart);
    else {
      const b = await audio().decodeAudioData(await r.arrayBuffer()).catch(() => null);
      onStart?.();
      if (b && gen === generation) await play(b, 0, text, true);
    }
  });
  return queue;
}

async function playStream(r: Response, text: string, onStart?: () => void) {
  const ms = new MediaSource();
  const el = new Audio();
  el.src = URL.createObjectURL(ms);
  // Through the speech gain node, so the voice drops when the user starts talking (duckSpeech).
  audio().createMediaElementSource(el).connect(speechNode());
  await new Promise((ok) => ms.addEventListener("sourceopen", ok, { once: true }));
  const sb = ms.addSourceBuffer("audio/mpeg");
  const append = (b: Uint8Array) =>
    new Promise<void>((ok) => {
      sb.addEventListener("updateend", () => ok(), { once: true });
      sb.appendBuffer(b as Uint8Array<ArrayBuffer>);
    });
  let began = false;
  let stopped = false;
  const ended = new Promise<void>((ok) =>
    el.addEventListener(
      "ended",
      () => {
        stopped = true;
        streaming.delete(el);
        if (began) {
          finishedSaying(text);
          if (--playing === 0) listeners.forEach((f) => f(false));
        }
        URL.revokeObjectURL(el.src);
        ok();
      },
      { once: true },
    ),
  );
  streaming.add(el);
  const reader = r.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stopped) {
        reader.cancel().catch(() => {});
        break;
      }
      if (value?.length) await append(value);
      if (!began && (value?.length || done)) {
        console.info(`[speech] playing as it streams: "${text.slice(0, 40)}"`);
        began = true;
        audible.push(text);
        if (playing++ === 0) listeners.forEach((f) => f(true));
        el.play().then(
          () => onStart?.(),
          () => el.dispatchEvent(new Event("ended")),
        );
      }
      if (done) break;
    }
    if (!stopped && ms.readyState === "open") ms.endOfStream();
  } catch (e) {
    console.warn("streamed speech", e);
    el.dispatchEvent(new Event("ended"));
  }
  await ended;
}
