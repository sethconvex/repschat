// The microphone, through the browser's speech recognition (Chrome, Edge, Safari). Hands-free
// keeps listening and sends each finished sentence; it pauses while the coach talks.

import { useEffect, useRef, useState } from "react";
import { onPlaying } from "./audio";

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
  const paused = useRef(false);
  const final = useRef(onFinal);
  final.current = onFinal;

  function begin() {
    if (!Ctor || rec.current) return;
    const r = new Ctor();
    r.continuous = true;
    r.interimResults = true;
    r.lang = navigator.language || "en-US";
    r.onresult = (e: any) => {
      if (paused.current) return;
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const text = res[0].transcript.trim();
        if (res.isFinal) {
          if (text) final.current(text);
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
      if (wanted.current && !paused.current) setTimeout(begin, 150);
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

  useEffect(
    () =>
      onPlaying((playing) => {
        paused.current = playing;
        if (playing) end();
        else if (wanted.current) setTimeout(begin, 250);
      }),
    [],
  );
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
