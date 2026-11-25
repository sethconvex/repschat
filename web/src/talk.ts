// Sending what the user said, and hearing the reply, as fast as the iPhone app does
// (ios/Coach/Voice.swift, CoachSession):
//
// - At a short pause the words go to agent:talk as a draft: the server starts the turn but holds
//   its writes and speech (conversation.ts). agent:heardAll asks Jev whether they're done and
//   picks an opener ("Got it.", "Let me check."), kept for that turn so the reply knows it was said.
// - When the utterance ends with the same words, the draft is committed, the opener plays at once
//   from the cue clips already loaded in the coach's voice, and the reply's sentences are fetched
//   from /speech as each is written (`audio: "phone"`), each playing as its bytes arrive.
// - Different words drop the draft and send these instead.

import { useAuthToken } from "@convex-dev/auth/react";
import { useAction, useMutation } from "convex/react";
import { useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import { playCue, speakFetched, speechGeneration, unlockAudio } from "./audio";
import { sameWords } from "./echo";
import type { Judged, StartArgs } from "./listen";

const SITE = (import.meta.env.VITE_CONVEX_URL as string).replace(/\.convex\.cloud\/?$/, ".convex.site");

type Msg = { _id: string; role: string; text: string; clientId?: string; replyTo?: string; ack?: boolean };

const newId = () => crypto.randomUUID();

function localTime() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const iso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  return `${iso}${sign}${pad(off / 60)}:${pad(off % 60)} (${d.toLocaleDateString("en-US", { weekday: "long" })})`;
}

/**
 * For the X-ray: when each step of a turn happened on this page, in performance.now() time.
 * `spoke`: their voice stopped (or they pressed send). `words`: the transcript was in.
 * `opener`: the opener clip started. `reply`: the reply's first sentence started playing.
 * `shown`: the page may show their words. Spoken words wait until the coach starts to answer out
 * loud (or WORDS_MS passes), so the reply seems to follow them sooner (App.tsx).
 */
export type Timing = { spoke: number; words: number; typed: boolean; opener?: number; reply?: number; shown?: boolean };
// The reply's first sound comes about 2s after they stop talking, whichever model answers, so
// the steps before it are spread out to feel continuous: their words show WORDS_MS after the
// transcript arrives, and the opener plays OPENER_MS after.
const WORDS_MS = 300;
const OPENER_MS = 600;

export function useTalk(messages: Msg[] | undefined, opts: { speak: boolean }) {
  const talk = useAction(api.agent.talk);
  const heardAll = useAction(api.agent.heardAll);
  const commitDraft = useMutation(api.conversation.commitDraft);
  const dropDraftM = useMutation(api.conversation.dropDraft);
  const token = useAuthToken();
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const speakRef = useRef(opts.speak);
  speakRef.current = opts.speak;

  /** `sent`: the held turn went to the server (agent:talk with draft: true). */
  type Draft = { text: string; clientId: string; sent: boolean; sound?: string; judged?: Promise<unknown> };
  const draft = useRef<Draft | null>(null);
  const [timings, setTimings] = useState<Record<string, Timing>>({});
  const mark = (clientId: string, step: Partial<Timing>) =>
    setTimings((all) => (all[clientId] || step.spoke !== undefined ? { ...all, [clientId]: { ...all[clientId], ...step } as Timing } : all));
  /** The turn waiting on its reply: drafts wait until it's answered (words said then join it). */
  const pending = useRef<{ clientId: string; at: number } | null>(null);
  /** Turns whose reply this page fetches itself; App.tsx doesn't play those messages again. */
  const fetching = useRef(new Set<string>());

  const busy = () => {
    const p = pending.current;
    if (!p) return false;
    if (Date.now() - p.at > 60_000) return (pending.current = null), false;
    const mine = messagesRef.current?.find((m) => m.role === "user" && m.clientId === p.clientId);
    const answered = mine && messagesRef.current?.some((m) => m.replyTo === mine._id && !m.ack);
    if (answered) pending.current = null;
    return !answered;
  };

  const args = (text: string, clientId: string) => ({
    text,
    clientId,
    speak: speakRef.current,
    localTime: localTime(),
    ...(speakRef.current ? { audio: "phone" as const } : {}),
  });

  /** Fetch the reply's sentences in order, each request sent as the one before starts arriving. */
  function hearReply(clientId: string) {
    if (!speakRef.current) return;
    fetching.current.add(clientId);
    const gen = speechGeneration();
    void (async () => {
      for (let i = 0; i < 100; i++) {
        if (gen !== speechGeneration()) return; // they cut in: the rest isn't wanted
        const sentAt = performance.now();
        const res = fetch(`${SITE}/speech?c=${encodeURIComponent(clientId)}&i=${i}&web=1`, {
          headers: { Authorization: `Bearer ${tokenRef.current ?? ""}` },
        }).catch(() => null);
        const r = await res;
        console.info(`[speech] sentence ${i}: ${r?.status} after ${Math.round(performance.now() - sentAt)}ms${r?.headers.get("x-audio") ? ` (stored: ${decodeURIComponent(r.headers.get("x-path") ?? "")})` : ""}`);
        if (!r || !r.ok || (r.status === 204 && r.headers.get("x-end"))) return;
        void speakFetched(Promise.resolve(r), i === 0 ? () => mark(clientId, { reply: performance.now(), shown: true }) : undefined);
      }
    })();
  }

  /**
   * The words so far, at a short pause. Returns Jev's probability they're done.
   *
   * Jev is asked first, and the held turn starts only after it answers, so a pause that ends
   * with more words never starts a turn. If the utterance ended while Jev was answering, no held
   * turn is needed: send() sends the words under this draft's clientId at once, and the opener
   * Jev picks for that clientId is still kept for it (turns.ts, takeFirstOpener).
   */
  async function startDraft(text: string, pre?: Judged): Promise<number | null> {
    if (busy()) {
      if (pre?.started) void dropDraftM({ clientId: pre.clientId }).catch(() => {});
      return null;
    }
    dropDraft();
    // Judged by the transcription call already (listen.ts), or asked now. With `started`, that
    // call also started the held reply: its sentences are fetched now, and it isn't sent again.
    const d: Draft = { text, clientId: pre?.clientId ?? newId(), sent: false };
    if (pre?.started) {
      d.sent = true;
      hearReply(d.clientId);
    }
    draft.current = d;
    const asked = performance.now();
    const judged = (pre ? Promise.resolve(pre) : heardAll({ text, clientId: d.clientId })).then(
      (j) => {
        console.info(`[draft] "${text}" p=${j.p.toFixed(2)} opener=${j.sound ?? "none"} ${pre ? "with the words" : `in ${Math.round(performance.now() - asked)}ms`}`);
        if (j.sound) d.sound = j.sound;
        return j.p;
      },
      () => null,
    );
    d.judged = judged;
    const p = await judged;
    // Still talking (or paused): hold the turn on the server so it's ready when they finish.
    if (draft.current === d && !d.sent) {
      d.sent = true;
      // Its first sentence is fetched now: /speech waits for it, so it plays the moment it exists.
      hearReply(d.clientId);
      talk({ ...args(text, d.clientId), draft: true }).catch((e) => {
        console.warn("draft", e);
        if (draft.current === d) draft.current = null;
      });
    }
    return p;
  }

  function dropDraft() {
    const d = draft.current;
    if (!d) return;
    draft.current = null;
    if (!d.sent) return;
    fetching.current.delete(d.clientId);
    void dropDraftM({ clientId: d.clientId }).catch(() => {});
  }

  /** The utterance (or typed words) is done: commit the draft holding these words, or send them. */
  async function send(text: string, spokeAt?: number) {
    const words = text.trim();
    if (!words) return;
    const heardAt = performance.now();
    const timing = { spoke: spokeAt ?? heardAt, words: heardAt, typed: spokeAt === undefined, shown: spokeAt === undefined || !speakRef.current };
    const showLater = (clientId: string) => setTimeout(() => mark(clientId, { shown: true }), WORDS_MS);
    unlockAudio();
    const d = draft.current;
    const same = !!d && sameWords(d.text, words);
    // Different words: the draft wasn't what they meant.
    if (d && !same) dropDraft();
    draft.current = null;
    if (d && same) {
      // The opener in the coach's voice as soon as Jev has picked it (now, or when it answers).
      // heardAll only returns one the turn kept before its first model call (turns.ts,
      // takeFirstOpener), and that call takes far longer than the opener, so it plays first.
      const gen = speechGeneration();
      mark(d.clientId, timing);
      void Promise.resolve(d.judged).then(async () => {
        const wait = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, heardAt + ms - performance.now())));
        setTimeout(() => mark(d.clientId, { shown: true }), Math.max(0, heardAt + WORDS_MS - performance.now()));
        if (!d.sound || !speakRef.current || gen !== speechGeneration()) return;
        await wait(OPENER_MS);
        if (gen !== speechGeneration()) return;
        mark(d.clientId, { opener: performance.now(), shown: true });
        void playCue(d.sound);
      });
      pending.current = { clientId: d.clientId, at: Date.now() };
      if (d.sent) {
        const r = await commitDraft({ clientId: d.clientId }).catch(() => null);
        if (r === "committed") return;
        // "skipped": a turn was running when the draft arrived, so it never started.
        fetching.current.delete(d.clientId);
        void dropDraftM({ clientId: d.clientId }).catch(() => {});
      } else {
        // Never held on the server: send the words under the clientId Jev's opener was kept for.
        hearReply(d.clientId);
        await talk(args(words, d.clientId));
        return;
      }
    }
    const clientId = newId();
    mark(clientId, timing);
    showLater(clientId);
    pending.current = { clientId, at: Date.now() };
    hearReply(clientId);
    await talk(args(words, clientId));
  }

  /** A streamed coach reply this page is already hearing through /speech (non-streamed replies have no parts). */
  const isFetched = (m: { replyTo?: string; parts?: unknown[] }) => {
    if (!m.replyTo || !m.parts) return false;
    const mine = messagesRef.current?.find((x) => x._id === m.replyTo);
    return !!mine?.clientId && fetching.current.has(mine.clientId);
  };

  // The talk arguments for a held reply the transcription call starts (convex/hear.ts), or none
  // while an earlier reply is still due: words said then join that turn instead.
  const startArgs = (): StartArgs | null => (busy() ? null : { speak: speakRef.current, localTime: localTime(), ...(speakRef.current ? { audio: "phone" as const } : {}) });
  const dropStarted = (clientId: string) => {
    fetching.current.delete(clientId);
    void dropDraftM({ clientId }).catch(() => {});
  };

  return { send, drafts: { onDraft: startDraft, onDraftStale: dropDraft, startArgs, dropStarted }, isFetched, timings };
}
