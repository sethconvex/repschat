// The microphone, through the browser's speech recognition (Chrome, Edge, Safari). Hands-free
// keeps listening and sends each finished sentence, including while the coach talks: the user
// can cut in. Through a speaker the mic also hears the coach, so words the coach is saying (or
// just said) are dropped from the front of what was heard, and the coach stops only when what's
// left is the user (see userPart).

import { useEffect, useRef, useState } from "react";
import { isSpeaking, nowSaying, stopSpeech } from "./audio";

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

type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: any) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: any) => void) | null;
};

const Ctor: (new () => Recognition) | undefined =
  (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
export const canListen = !!Ctor;

export function useListener(onFinal: (text: string) => void) {
  const [on, setOn] = useState(false); // the user wants the mic open
  const [hearing, setHearing] = useState(""); // words so far
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const wanted = useRef(false);
  const final = useRef(onFinal);
  final.current = onFinal;

  function begin() {
    if (!Ctor || rec.current) return;
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language || "en-US";
    r.onresult = (e: any) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const echo = nowSaying();
        const text = echo ? userPart(res[0].transcript, echo) : res[0].transcript.trim();
        if (text && isSpeaking() && isCutIn(text)) stopSpeech();
        if (res.isFinal) {
          if (text && (isCutIn(text) || !echo)) final.current(text);
          interim = "";
        } else interim += text + " ";
      }
      setHearing(interim.trim());
    };
    r.onerror = (e: any) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        setError("The browser blocked the microphone. Allow it in the address bar, or type instead.");
        wanted.current = false;
        setOn(false);
      }
    };
    // Recognition stops on its own after silence; start it again while the mic is wanted.
    r.onend = () => {
      rec.current = null;
      setHearing("");
      if (wanted.current) setTimeout(begin, 150);
    };
    rec.current = r;
    try {
      r.start();
    } catch {
      rec.current = null;
    }
  }

  function end() {
    const r = rec.current;
    rec.current = null;
    r?.abort();
    setHearing("");
  }

  useEffect(() => () => end(), []);

  return {
    on,
    hearing,
    error,
    toggle() {
      setError(null);
      wanted.current = !wanted.current;
      setOn(wanted.current);
      if (wanted.current) begin();
      else end();
    },
  };
}
