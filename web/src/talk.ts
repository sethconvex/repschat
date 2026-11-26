// Sending what the user said, and hearing the coach, on the event-log engine
// (convex/inbox/public.ts):
//
// - Words go to `inbox.public.send` under a clientMsgId, so a retried or double-tapped send
//   adds them once. The engine starts the model call that answers them as soon as the thread is
//   free; words said while it works wait in its inbox and are answered together.
// - The speaker plays every model call's text in order, sentence by sentence: it asks
//   /speech for sentence i of model call n before it exists, and the server answers once that
//   sentence is in the text the engine saved (convex/inbox/speech.ts).
// - When the user talks over the coach (listen.ts calls stopSpeech), the speaker sends
//   `inbox.public.interrupt` with how many characters of the answer they heard. The engine cuts
//   the answer there and stops the call, so what they didn't hear isn't in the next prompt.
//
// - At a pause the words so far go to `inbox.public.sendPartial`: the coach drafts a reply to
//   them, and commits it if the final words are the same in letters and digits
//   (convex/inbox/handlers.ts). Such final words are sent under the partial's id, the one the
//   draft has and hear.ts saved Jev's pick under (router.ts, pickReply).

import { useAuthToken } from "@convex-dev/auth/react";
import { useAction, useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import { onCutIn, speakFetched, speechGeneration, unlockAudio } from "./audio";
import type { Drafts, Heard, Judged } from "./listen";

// The deployment's HTTP actions (/talk, /speech). A built page is served by the same deployment
// (static hosting, at reps.chat or its .convex.site), so it asks its own origin: no CORS
// preflight and no connection to a second host. The Vite dev server isn't, so it asks the site
// named by VITE_CONVEX_URL.
const SITE = import.meta.env.DEV ? (import.meta.env.VITE_CONVEX_URL as string).replace(/\.convex\.cloud\/?$/, ".convex.site") : location.origin;

function localTime() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const iso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  return `${iso}${sign}${pad(off / 60)}:${pad(off % 60)} (${d.toLocaleDateString("en-US", { weekday: "long" })})`;
}

/** For the X-ray, in performance.now() time: `spoke` their voice stopped (or they pressed send), `reply` the first sentence started playing. */
export type Timing = { spoke: number; words: number; typed: boolean; opener?: number; reply?: number; shown?: boolean };

/** About how long a character takes to say, for how much of a cut-off sentence they heard. */
const MS_PER_CHAR = 65;

/**
 * `latestN`: the newest model call number the page has seen, so the speaker starts after it
 * (what's already on screen isn't read out again). `speak`: play replies at all.
 */
/** sessionStorage key for the X-ray timings of words sent from this tab (useTalk). */
const TIMINGS_KEY = "coach.timings";

export function useTalk(opts: { speak: boolean; latestN: number | undefined }) {
  const send = useMutation(api.inbox.public.send);
  const sendPartial = useMutation(api.inbox.public.sendPartial);
  const sendFinal = useAction(api.inbox.public.sendFinal);
  /** The words of the last pause and their id, which the final words reuse when they match. */
  const partial = useRef<{ text: string; id: string } | null>(null);
  const interrupt = useMutation(api.inbox.public.interrupt);
  const played = useMutation(api.inbox.public.played);
  const heardAll = useAction(api.agent.heardAll);
  const token = useAuthToken();
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Kept in sessionStorage too, so a reload (or Vite reloading the page after an edit) doesn't
  // wipe the X-ray's latency lines under words sent from this tab.
  const [timings, setTimings] = useState<Record<string, Timing>>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(TIMINGS_KEY) ?? "{}");
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(TIMINGS_KEY, JSON.stringify(timings));
    } catch {
      // Storage full or blocked: the lines last until the next reload, as before.
    }
  }, [timings]);
  // The speaker's loop (below) runs once and reads the latest timings through this.
  const timingsRef = useRef(timings);
  timingsRef.current = timings;
  const mark = (id: string, step: Partial<Timing>) => setTimings((all) => ({ ...all, [id]: { ...all[id], ...step } as Timing }));
  /** The message whose reply the speaker's next sound answers, for the X-ray. */
  const awaiting = useRef<string | null>(null);

  // The model call being read out: where its current sentence starts in the answer, its text, and
  // when it began playing (0: between sentences). Null when no call is being read.
  const reading = useRef<{ start: number; text: string; began: number } | null>(null);
  const startSentence = (start: number, text: string) => void (reading.current = { start, text, began: performance.now() });
  const endSentence = (start: number, text: string) => {
    if (reading.current?.start === start) reading.current = { start: start + text.length, text: "", began: 0 };
  };
  // They talked over the coach (audio.ts, stopSpeech): the call is cut where they stopped hearing
  // it, before their words are sent, so the stop can't land on the reply to those words.
  useEffect(
    () =>
      onCutIn(() => {
        const r = reading.current;
        reading.current = null;
        if (talking.current?.committed()) talking.current.cancel();
        if (!r) return;
        const part = r.began ? Math.min(r.text.length, Math.round((performance.now() - r.began) / MS_PER_CHAR)) : 0;
        void interrupt({ heard: r.start + part }).catch(() => {});
      }),
    [],
  );

  // ---------- /talk: a spoken turn in one request (convex/talk.ts) ----------
  // The stream of the draft /talk is speaking. `commit`: the final words were sent under its id,
  // so its sentences may play. `cancel`: the draft went unused, or they talked over it. `done`:
  // every sentence it got has played or been dropped; the speaker waits on it when /speech
  // answers `x-talk` for the call, so later calls don't play before this one ends.
  const talking = useRef<{ clientId: string; commit: () => void; cancel: () => void; committed: () => boolean; done: Promise<void> } | null>(null);
  function talkTurn(input: { audio: ArrayBuffer } | { text: string; seconds: number }, clientId: string): Promise<Heard> | null {
    if (!tokenRef.current) return null;
    // localStorage coach.talk=off: this tab uses hear + /speech instead, to compare the two.
    try {
      if (localStorage.getItem("coach.talk") === "off") return null;
    } catch {}
    talking.current?.cancel();
    const sentAt = performance.now();
    const abort = new AbortController();
    let cancelled = false;
    // Settles true when the final words commit the draft, false when it's cancelled first.
    let decide!: (yes: boolean) => void;
    const committed = new Promise<boolean>((r) => (decide = r));
    let isCommitted = false;
    const commit = () => {
      isCommitted = true;
      decide(true);
    };
    const cancel = () => {
      cancelled = true;
      abort.abort();
      decide(false);
    };
    const q = new URLSearchParams({ c: clientId, ...("text" in input ? { text: input.text, s: String(input.seconds) } : {}) });
    // The URL stays the same so the browser asks the CORS preflight once (convex/talk.ts).
    const res = fetch(`${SITE}/talk`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenRef.current}`, "content-type": "audio/wav", "x-talk": q.toString() },
      body: "audio" in input ? input.audio : undefined,
      signal: abort.signal,
    });
    let heard!: (h: Heard) => void;
    let failed!: (e: unknown) => void;
    const words = new Promise<Heard>((ok, no) => ((heard = ok), (failed = no)));
    // Sentences play one after another, each once the words are committed, through the same
    // queue as /speech's (audio.ts, speakFetched). `gen` is the speech generation at the first
    // sentence: a later one means they talked over the coach (stopSpeech).
    let playing: Promise<void> = Promise.resolve();
    let gen = -1;
    const play = (text: string, start: number, audio: Promise<Response>) => {
      playing = playing.then(async () => {
        if (!(await committed) || cancelled) return void audio.then((r) => r.body?.cancel()).catch(() => {});
        if (gen < 0) gen = speechGeneration();
        if (gen !== speechGeneration()) return;
        await speakFetched(audio, () => {
          startSentence(start, text);
          const began = performance.now();
          console.info(`[talk] sentence at ${start} playing ${Math.round(began - sentAt)}ms after the request${timingsRef.current[clientId] ? `, ${Math.round(began - timingsRef.current[clientId].words)}ms after the words` : ""}`);
          void played({ chars: start + 1 }).catch(() => {});
          if (awaiting.current === clientId) {
            mark(clientId, { reply: began });
            awaiting.current = null;
          }
        });
        // Cut off: the cut-in handler above already told the server and cancelled this stream.
        if (gen === speechGeneration()) endSentence(start, text);
      });
    };
    // Reads the records (convex/talk.ts): 1 byte kind, 4 bytes length, the payload.
    const done = (async () => {
      const r = await res;
      if (!r.ok || !r.body) throw new Error(`talk ${r.status}`);
      const reader = r.body.getReader();
      let buf = new Uint8Array(0);
      // The sentence whose audio is arriving: its bytes go into `feed` once the first arrives.
      let cur: { text: string; start: number; feed?: ReadableStreamDefaultController<Uint8Array>; got: (r: Response) => void } | null = null;
      const endSentence = () => {
        if (!cur) return;
        if (cur.feed) cur.feed.close();
        // No audio (over the spend cap, or text to speech failed): the browser's voice says it.
        else cur.got(new Response(null, { status: 204, headers: { "x-text": encodeURIComponent(cur.text) } }));
        cur = null;
      };
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        const joined = new Uint8Array(buf.length + value.length);
        joined.set(buf);
        joined.set(value, buf.length);
        buf = joined;
        while (buf.length >= 5) {
          const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1);
          if (buf.length < 5 + len) break;
          const kind = buf[0];
          const payload = buf.slice(5, 5 + len);
          buf = buf.slice(5 + len);
          if (kind === 2) {
            if (!cur) continue;
            if (!cur.feed) {
              const s = cur;
              s.got(new Response(new ReadableStream({ start: (c) => void (s.feed = c) }), { headers: { "content-type": "audio/mpeg", "x-text": encodeURIComponent(s.text) } }));
            }
            cur.feed!.enqueue(payload);
            continue;
          }
          const rec = JSON.parse(new TextDecoder().decode(payload));
          if (rec.t === "heard") heard(rec as Heard);
          else if (rec.t === "sentence") {
            endSentence();
            let got!: (r: Response) => void;
            const audio = new Promise<Response>((ok) => (got = ok));
            cur = { text: rec.text, start: rec.start, got };
            console.info(`[talk] sentence ${rec.i} ready ${Math.round(performance.now() - sentAt)}ms after the request`);
            if (speakRef.current) play(rec.text, rec.start, audio);
            else audio.then((x) => x.body?.cancel()).catch(() => {});
          } else if (rec.t === "sentenceEnd") endSentence();
          else if (rec.t === "error") console.warn("[talk]", rec.message);
        }
      }
      endSentence();
    })();
    done.catch((e) => {
      if (!cancelled) console.warn("[talk] stream failed", e);
      failed(e);
    });
    const ended = done.catch(() => {}).then(() => playing);
    talking.current = { clientId, commit, cancel, committed: () => isCommitted, done: ended };
    return words;
  }

  // ---------- the speaker ----------
  const latest = useRef(opts.latestN);
  latest.current = opts.latestN;
  const speakRef = useRef(opts.speak);
  speakRef.current = opts.speak;
  useEffect(() => {
    if (opts.latestN === undefined) return;
    let alive = true;
    let n = opts.latestN + 1;
    void (async () => {
      while (alive) {
        if (!speakRef.current || !tokenRef.current) {
          // Muted (text only): calls answered meanwhile were read on screen, so turning the sound
          // back on starts after them instead of reading them out.
          if (!speakRef.current && latest.current !== undefined) n = Math.max(n, latest.current + 1);
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        // Sentence by sentence through call n. Each request goes out as the one before starts
        // arriving, so the next sentence's audio is on its way while this one plays.
        let i = 0;
        let cut = false;
        const gen = speechGeneration();
        let pending: Promise<Response | null> | null = null;
        // When the pending request went out, for the console's timing line below.
        let askedAt = 0;
        const ask = (k: number) => {
          askedAt = performance.now();
          return fetch(`${SITE}/speech?n=${n}&i=${k}`, { headers: { Authorization: `Bearer ${tokenRef.current ?? ""}` } }).catch(() => null);
        };
        pending = ask(0);
        for (;;) {
          const r = await pending;
          if (!alive) return;
          // Each sentence's timing, as production's page logs it: how long /speech held the
          // request, its server-timing (saved: the sentence was readable; tts: the audio's
          // headers came back), and when this page got the response.
          const gotAt = performance.now();
          if (r && !r.headers.get("x-wait"))
            console.info(`[speech] call ${n} sentence ${i}: ${r.status} after ${Math.round(gotAt - askedAt)}ms (${r.headers.get("server-timing") ?? "no timing"})${r.headers.get("x-end") ? " end" : ""}`);
          if (!r) {
            await new Promise((ok) => setTimeout(ok, 1000));
            pending = ask(i);
            continue;
          }
          if (r.headers.get("x-wait")) {
            pending = ask(i);
            continue;
          }
          // /talk speaks this call (convex/talk.ts): wait for it to finish before the next call.
          if (r.headers.get("x-talk")) {
            await talking.current?.done;
            break;
          }
          if (r.headers.get("x-end")) break;
          const text = decodeURIComponent(r.headers.get("x-text") ?? "");
          const start = Number(r.headers.get("x-start") ?? 0);
          pending = ask(i + 1);
          await speakFetched(Promise.resolve(r), () => {
            startSentence(start, text);
            const began = performance.now();
            console.info(`[speech] call ${n} sentence ${i} playing ${Math.round(began - gotAt)}ms after its response${awaiting.current && timingsRef.current[awaiting.current] ? `, ${Math.round(began - timingsRef.current[awaiting.current].words)}ms after the words` : ""}`);
            // +1: the first sentence starts at 0, and heard 0 means nothing has played yet.
            void played({ chars: start + 1 }).catch(() => {});
            if (awaiting.current) mark(awaiting.current, { reply: began });
            awaiting.current = null;
          });
          if (gen !== speechGeneration()) {
            // They talked over it; the cut-in handler above already told the server what they heard.
            pending.then((x) => x?.body?.cancel()).catch(() => {});
            cut = true;
            break;
          }
          i++;
        }
        // Call n is read out (or cut off): a cut-in from here on has nothing of it to cut.
        reading.current = null;
        n++;
        if (cut) continue;
      }
    })();
    return () => {
      alive = false;
    };
    // Starts once, when the thread's newest call is known.
  }, [opts.latestN === undefined]);

  // ---------- sending ----------
  async function sendWords(text: string, spokeAt?: number) {
    const words = text.trim();
    if (!words) return;
    unlockAudio();
    // The same words as the partial go under its id, so `on` commits its draft (handlers.ts).
    const letters = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
    const same = partial.current && letters(partial.current.text) === letters(words);
    const clientMsgId = same ? partial.current!.id : crypto.randomUUID();
    // The /talk stream of the draft: these words commit it, so its sentences may play. Other
    // words replace that draft, so its audio is dropped.
    if (talking.current?.clientId === clientMsgId) talking.current.commit();
    else if (talking.current && !talking.current.committed()) talking.current.cancel();
    const said = words;
    partial.current = null;
    const now = performance.now();
    mark(clientMsgId, { spoke: spokeAt ?? now, words: now, typed: spokeAt === undefined, shown: true });
    awaiting.current = clientMsgId;
    // A draft of these words runs: the plain `send` commits it. Otherwise `sendFinal` sends the
    // reply's request from its own action, without the `advance` and workpool hop in front
    // (inbox/public.ts); it settles when the reply's first call ends.
    // `drafted`: the draft of these words runs already, so the server builds no options for one.
    if (same) await send({ text: said, clientMsgId, localTime: localTime(), drafted: true });
    else await sendFinal({ text: said, clientMsgId, localTime: localTime() });
  }

  /** Jev's "are they done?" at a short pause (agent.heardAll). Nothing is sent before they're done. */
  const drafts: Drafts = {
    onDraft: async (text: string, judged?: Judged) => {
      const id = judged?.clientId ?? crypto.randomUUID();
      partial.current = { text: text.trim(), id };
      // The transcription call already started the draft (hear.ts, `judge.start`).
      if (!judged?.started) void sendPartial({ text: text.trim(), clientMsgId: id }).catch(() => {});
      return judged ? judged.p : ((await heardAll({ text }).catch(() => null))?.p ?? null);
    },
    // They kept talking: the draft's audio isn't wanted (its words won't be sent).
    onDraftStale: () => {
      if (talking.current && !talking.current.committed()) talking.current.cancel();
    },
    // Non-null: the transcription call starts the partial words' draft itself (hear.ts).
    startArgs: () => ({}),
    dropStarted: (clientId: string) => {
      if (talking.current?.clientId === clientId) talking.current.cancel();
    },
    talk: talkTurn,
  };

  return { send: sendWords, drafts, timings };
}
