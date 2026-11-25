// Realtime transcription: each utterance streams to ElevenLabs' Scribe as it's spoken, so its
// words are ready about when the user stops talking. The batch path (convex/hear.ts, `hear` with
// audio) waited for the pause and then uploaded and transcribed the whole clip, about half a
// second. listen.ts still finds where utterances start and end; this only replaces how the words
// are made, and listen.ts falls back to the batch path whenever this has nothing (no
// ELEVENLABS_API_KEY on the deployment, a dropped connection, a late answer).
//
// A connection needs a single-use token (hear.liveToken), and opening one takes a few hundred
// milliseconds, so the next one is always opened ahead, while the mic is on and nobody is
// talking. Each utterance uses one connection and closes it.

const URL_BASE = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const RATE = 16000;
// Audio goes out in chunks of this many 16 kHz samples (100 ms).
const CHUNK = 1600;
// How long a commit may take before listen.ts uses the batch path instead.
const COMMIT_MS = 1000;
// A connection opened ahead is replaced after this long, before the server's session limit.
const FRESH_MS = 10 * 60_000;

// Errors that come from the ElevenLabs account rather than the audio (their realtime API's types).
const FATAL = new Set(["auth_error", "quota_exceeded", "unaccepted_terms"]);

type Waiter = { resolve: (text: string) => void; reject: (e: Error) => void; timer: number };

/** One utterance's connection. `push` its audio as it comes, `commit` at a pause for the words so far. */
export class LiveUtterance {
  private pending: number[] = [];
  private segments: string[] = [];
  private waiters: Waiter[] = [];
  private failed: Error | null = null;
  private carry = 0; // fractional input position, so resampling stays even across frames
  constructor(
    private ws: WebSocket,
    private inRate: number,
    private onFatal: () => void = () => {},
  ) {
    ws.onmessage = (e) => {
      let m: any;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.message_type === "committed_transcript") {
        // Each commit's words are for the audio since the previous commit.
        const text = String(m.text ?? "").trim();
        if (text) this.segments.push(text);
        this.waiters.shift()?.resolve(this.text());
      } else if (typeof m.error === "string") {
        // The account's quota or key, not this utterance: every later one would fail the same way.
        if (FATAL.has(m.message_type)) this.onFatal();
        this.fail(new Error(`${m.message_type}: ${m.error}`));
      }
    };
    ws.onclose = () => this.fail(new Error("closed"));
  }

  /** Everything committed so far in this utterance. */
  text() {
    return this.segments.join(" ");
  }

  /** A mic frame at the AudioContext's rate. */
  push(frame: Float32Array) {
    if (this.failed) return;
    // Average the input samples behind each output sample: a cheap low-pass while dropping rate.
    const ratio = this.inRate / RATE;
    let pos = this.carry;
    while (pos + ratio <= frame.length) {
      const a = Math.floor(pos);
      const b = Math.max(a + 1, Math.floor(pos + ratio));
      let s = 0;
      for (let j = a; j < b; j++) s += frame[j];
      this.pending.push(Math.max(-1, Math.min(1, s / (b - a))));
      pos += ratio;
    }
    this.carry = pos - frame.length;
    if (this.pending.length >= CHUNK) this.send(false);
  }

  /** Send what's buffered and ask for the words so far. Rejects if they don't come in time. */
  commit(): Promise<string> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error("commit timed out"));
      }, COMMIT_MS);
      this.waiters.push({ resolve, reject, timer });
      this.send(true);
    });
  }

  close() {
    this.ws.onclose = null;
    this.ws.onmessage = null;
    try {
      this.ws.close();
    } catch {}
    this.fail(new Error("closed"));
  }

  private send(commit: boolean) {
    const n = this.pending.length;
    const bytes = new Uint8Array(n * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < n; i++) {
      const v = this.pending[i];
      view.setInt16(i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    }
    this.pending = [];
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    try {
      this.ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: btoa(bin), commit, sample_rate: RATE }));
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private fail(e: Error) {
    if (this.failed) return;
    this.failed = e;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(e);
    }
  }
}

/**
 * Keeps one connection open ahead while the mic is on. `take` hands it to an utterance and starts
 * opening the next. Gives up for the session when the deployment has no key.
 */
export class LivePool {
  private next: { ws: WebSocket; at: number; ready: Promise<boolean> } | null = null;
  private off = false;
  private unavailable = false;
  private failures = 0;
  constructor(
    private token: () => Promise<string | null>,
    private inRate: number,
  ) {
    void this.open();
  }

  /** A ready connection for an utterance that's starting, or null (use the batch path). */
  take(): LiveUtterance | null {
    const n = this.next;
    this.next = null;
    void this.open();
    if (!n || n.ws.readyState !== WebSocket.OPEN || Date.now() - n.at > FRESH_MS) {
      n?.ws.close();
      return null;
    }
    return new LiveUtterance(n.ws, this.inRate, () => {
      console.warn("[live] ElevenLabs refused the account; uploading audio for the rest of this session");
      this.unavailable = true;
      this.stop();
    });
  }

  stop() {
    this.off = true;
    this.next?.ws.close();
    this.next = null;
  }

  private async open() {
    if (this.off || this.unavailable || this.next) return;
    const token = await this.token().catch(() => null);
    if (this.off) return;
    if (!token) {
      // No key on the deployment (or minting failed): batch path for this session.
      this.unavailable = true;
      return;
    }
    const params = new URLSearchParams({ model_id: "scribe_v2_realtime", token, audio_format: "pcm_16000", commit_strategy: "manual", language_code: "en" });
    const ws = new WebSocket(`${URL_BASE}?${params}`);
    const ready = new Promise<boolean>((resolve) => {
      ws.onmessage = (e) => {
        try {
          const m = JSON.parse(String(e.data));
          if (m.message_type === "session_started") resolve(true);
          if (FATAL.has(m.message_type)) {
            this.unavailable = true;
            resolve(false);
            ws.close();
          }
        } catch {}
      };
      ws.onerror = () => resolve(false);
      ws.onclose = () => {
        resolve(false);
        // Closed while waiting (the server's limit, the network): open another, backing off.
        if (this.next?.ws === ws) {
          this.next = null;
          this.failures++;
          if (this.failures < 5) setTimeout(() => void this.open(), 1000 * this.failures);
        }
      };
    });
    this.next = { ws, at: Date.now(), ready };
    if (await ready) this.failures = 0;
  }
}
