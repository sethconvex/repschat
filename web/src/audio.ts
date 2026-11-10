// Sound in the browser. Everything goes through one AudioContext, which the first click or key
// press unlocks (browsers block sound until then). Countdown cues play at once; spoken replies
// wait their turn and never talk over a cue.

let ctx: AudioContext | null = null;
const clips = new Map<string, AudioBuffer>(); // cue text → decoded clip
const decoded = new Map<string, Promise<AudioBuffer | null>>(); // url → clip
let busyUntil = 0; // context time when the current sound ends
const listeners = new Set<(playing: boolean) => void>();
let playing = 0;

function audio(): AudioContext {
  if (!ctx) ctx = new AudioContext();
  return ctx;
}

/** Call from a user gesture. */
export function unlockAudio() {
  const c = audio();
  if (c.state === "suspended") c.resume();
}
export const audioLocked = () => !ctx || ctx.state !== "running";

/** Mic pauses while the coach talks, so it doesn't hear itself. */
export function onPlaying(f: (playing: boolean) => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}
/** Count a sound as playing from when it starts (it may be scheduled ahead) until it ends. */
function track(src: AudioScheduledSourceNode, when = 0) {
  let began = false;
  const begin = () => {
    began = true;
    if (playing++ === 0) listeners.forEach((f) => f(true));
  };
  const delay = Math.max(0, (when - audio().currentTime) * 1000);
  const timer = delay > 5 ? setTimeout(begin, delay) : (begin(), null);
  src.addEventListener("ended", () => {
    if (timer) clearTimeout(timer);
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
  track(src, at);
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

function play(buf: AudioBuffer, at = 0) {
  const c = audio();
  const src = c.createBufferSource();
  src.buffer = buf;
  src.connect(c.destination);
  const when = Math.max(c.currentTime, at);
  src.start(when);
  busyUntil = Math.max(busyUntil, when + buf.duration);
  track(src, when);
  return new Promise<void>((r) => src.addEventListener("ended", () => r()));
}

/** A countdown word ("Five."), right now. Falls back to the browser's voice. */
export function playCue(text: string) {
  const b = clips.get(text);
  if (b) return play(b);
  return browserSay(text);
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
    g.gain.linearRampToValueAtTime(0.35, s + 0.01);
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
  queue = queue.then(async () => {
    const b = url ? await load(url) : null;
    // Let a cue that's playing finish first.
    const wait = Math.max(0, busyUntil - audio().currentTime);
    if (wait) await new Promise((r) => setTimeout(r, wait * 1000 + 150));
    if (b) await play(b);
    else await browserSay(text);
  });
  return queue;
}

function browserSay(text: string): Promise<void> {
  if (!("speechSynthesis" in window)) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05;
    if (playing++ === 0) listeners.forEach((f) => f(true));
    const done = () => {
      if (--playing === 0) listeners.forEach((f) => f(false));
      resolve();
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  });
}
