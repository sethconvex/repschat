// The signed-out homepage. One job: get a visitor into a workout. The main button makes a demo
// account (auth.signInDemo) and drops them straight into the coach; sign-in is a modal for
// people who already have an account.

import { useEffect, useRef, useState } from "react";
import { useMutation } from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import { EMAIL_LINK, SignIn } from "./SignIn";
import { playStartTone, unlockAudio } from "./audio";

/** The iPhone app's public TestFlight link (the "Friends" group, ios/AppStore/testflight.py). */
const TESTFLIGHT = "https://testflight.apple.com/join/QGE7HEEX";

export function Landing() {
  const [signingIn, setSigningIn] = useState(!!EMAIL_LINK);
  const demo = useMutation(api.auth.signInDemo);
  const { setSession } = useAuthActions();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    unlockAudio(); // the click counts as the gesture, so the coach can talk right away
    try {
      sessionStorage.setItem("listenOnArrival", "1"); // and the app opens with the mic on
    } catch {}
    setStarting(true);
    setError(null);
    try {
      await setSession((await demo({})).tokens);
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "Couldn't start. Try again.");
      setStarting(false);
    }
  };

  const Cta = ({ big, note }: { big?: boolean; note?: boolean }) => (
    <div className="cta">
      <button className={`primary ${big ? "xl" : ""}`} onClick={start} disabled={starting}>
        {starting ? "Starting…" : "Start a free workout"}
      </button>
      <a className="iphone" href={TESTFLIGHT}>
        <Apple /> Get the iPhone app (TestFlight beta)
      </a>
      {note && <span className="fine">No signup. Runs in your browser.</span>}
      {error && <p className="error">{error}</p>}
    </div>
  );

  return (
    <div className="landing">
      <nav>
        <div className="wrap">
          <b className="logo">
            <Dot /> Coach
          </b>
          <span className="grow" />
          <a className="ghost navlink" href={TESTFLIGHT}>
            iPhone app
          </a>
          <button className="ghost" onClick={() => setSigningIn(true)}>
            Sign in
          </button>
          <button className="primary" onClick={start} disabled={starting}>
            Try it free
          </button>
        </div>
      </nav>

      <header className="hero">
        <div className="wrap">
          <div className="pitch">
            <div className="eyebrow">
              <Dot /> A voice coach for your workouts
            </div>
            <h1>
              A coach that <span>listens.</span>
            </h1>
            <p className="lede">
              Talk to it like a trainer standing next to you. Ask how long to hold, say your shoulder hurts, change your
              mind mid-set. Coach <b>hears you and changes the plan</b>, and keeps the clock and the log while you train.
            </p>
            <Cta big />
            <div className="trust">
              <span>No signup</span>
              <span>Hands-free</span>
              <span>Browser or iPhone</span>
            </div>
          </div>
          <Reel />
        </div>
      </header>

      <section className="section">
        <div className="wrap">
          <h2>Say it the way it comes out.</h2>
          <div className="said">
            {SAID.map(([you, coach]) => (
              <div key={you}>
                <p className="you">{you}</p>
                <p>{coach}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="closer">
        <div className="wrap">
          <h2>Try it on your next set.</h2>
          <Cta big note />
        </div>
      </section>

      <footer className="fine">
        <div className="wrap">
          reps.chat · Built on <a href="https://convex.dev">Convex</a> · <a href="/privacy.html">Privacy</a> ·{" "}
          <a href="/support.html">Support</a> · <a href={TESTFLIGHT}>iPhone beta</a>
          <span className="grow" />
          <button className="linkish" onClick={() => setSigningIn(true)}>
            Sign in
          </button>
        </div>
      </footer>

      {signingIn && (
        <div className="modal" onClick={() => setSigningIn(false)}>
          <div className="sheet narrow" onClick={(e) => e.stopPropagation()}>
            <SignIn />
          </div>
        </div>
      )}
    </div>
  );
}

const SAID: [string, string][] = [
  ["“I'm ready to plank. How long should I do?”", "Looks at your last few planks and picks a time."],
  ["“Ugh, my shoulder's bugging me.”", "Changes the exercise and keeps the clock running."],
  ["“I've only got twenty minutes.”", "Cuts today's workout down to fit."],
  ["“Wait, that was twelve, not ten.”", "Fixes the set you just logged."],
  ["“Hang on, I'm starting now.”", "Restarts the timer from when you said it."],
  ["“What did I bench last week?”", "Tells you, from your log."],
];

const Dot = () => <span className="dot" aria-hidden />;
const Apple = () => (
  <svg width="14" height="16" viewBox="0 0 384 512" aria-hidden>
    <path
      fill="currentColor"
      d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"
    />
  </svg>
);

// ---------- the product, playing on a loop ----------
// A twenty-second plank in real time, in the real voices. The user asks how long to go, starts,
// then says their shoulder hurts mid-set, and the coach adjusts without stopping the clock.
// Silent until "Hear it"; then it restarts from the top and plays once with sound.

const LOOP = 36;
const PLANK = { from: 8.6, secs: 20 };
const PICKED_AT = 4.0; // when the coach says how long
const ADJUSTED_AT = 15.2; // when it switches to knees
type Beat = { at: number; who: "you" | "coach"; text: string; clip: string; dur: number };
const BEATS: Beat[] = [
  { at: 0.4, who: "you", text: "Hey coach, I'm ready to plank. How long should I do?", clip: "ask", dur: 3.1 },
  { at: PICKED_AT, who: "coach", text: "Twenty seconds today. Say go when you're set.", clip: "howlong", dur: 2.8 },
  { at: 7.4, who: "you", text: "Okay, go.", clip: "go", dur: 1.0 },
  { at: PLANK.from + 0.38, who: "coach", text: "Starting.", clip: "c1", dur: 1.0 },
  { at: 13.0, who: "you", text: "Ugh, my shoulder's bugging me.", clip: "ouch", dur: 1.7 },
  { at: ADJUSTED_AT, who: "coach", text: "Drop to your knees. The clock's still going.", clip: "knees", dur: 2.4 },
  { at: 23.6, who: "coach", text: "Five.", clip: "c5", dur: 0.8 },
  { at: 24.6, who: "coach", text: "Four.", clip: "c4", dur: 0.8 },
  { at: 25.6, who: "coach", text: "Three.", clip: "c3", dur: 0.8 },
  { at: 26.6, who: "coach", text: "Two.", clip: "c2", dur: 0.8 },
  { at: 27.6, who: "coach", text: "One.", clip: "c1b", dur: 0.8 },
  { at: 28.6, who: "coach", text: "Time!", clip: "time", dur: 1.0 },
  { at: 29.8, who: "coach", text: "Nice. We'll skip push-ups today and do glute bridges instead.", clip: "swap", dur: 3.7 },
];
const LOGGED_AT = 29.8;
const R = 120;
const C = 2 * Math.PI * R;

function Reel() {
  const [t, setT] = useState(0);
  const [sound, setSound] = useState(false);
  const startRef = useRef(performance.now());
  const lastRef = useRef(0);
  const soundRef = useRef(false);
  const clips = useRef<Record<string, HTMLAudioElement>>({});

  useEffect(() => {
    // Fetched and typed here: the static host serves .mp3 as application/octet-stream, which
    // Safari won't play.
    const urls: string[] = [];
    for (const b of BEATS) {
      const name = b.clip;
      fetch(`/demo/${name}.mp3`)
        .then((r) => r.arrayBuffer())
        .then((buf) => {
          const url = URL.createObjectURL(new Blob([buf], { type: "audio/mpeg" }));
          urls.push(url);
          const a = new Audio(url);
          a.preload = "auto";
          clips.current[name] = a;
        })
        .catch(() => {});
    }
    let raf = 0;
    const tick = () => {
      const now = ((performance.now() - startRef.current) / 1000) % LOOP;
      const last = lastRef.current;
      const crossed = (at: number) => (last <= now ? at > last && at <= now : at > last || at <= now);
      // Sound plays the story once; the picture keeps looping silently after that.
      if (soundRef.current && now < last) {
        soundRef.current = false;
        setSound(false);
      }
      if (soundRef.current) {
        if (crossed(PLANK.from)) playStartTone();
        for (const b of BEATS) {
          if (!crossed(b.at)) continue;
          const a = clips.current[b.clip];
          if (a) {
            a.currentTime = 0;
            a.play().catch(() => {});
          }
        }
      }
      lastRef.current = now;
      setT(now);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      Object.values(clips.current).forEach((a) => a.pause());
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, []);

  const toggleSound = () => {
    const on = !soundRef.current;
    soundRef.current = on;
    setSound(on);
    Object.values(clips.current).forEach((a) => a.pause());
    if (on) {
      unlockAudio();
      startRef.current = performance.now(); // from the top, so it makes sense
      lastRef.current = 0;
    }
  };

  const elapsed = t - PLANK.from;
  const running = elapsed >= 0 && elapsed < PLANK.secs;
  const done = elapsed >= PLANK.secs;
  const frac = running ? elapsed / PLANK.secs : done ? 1 : 0;
  const left = running ? Math.ceil(PLANK.secs - elapsed) : done ? 0 : PLANK.secs;
  const beat = [...BEATS].reverse().find((b) => b.at <= t && t - b.at < b.dur + 0.8);
  const hearing = !!beat && beat.who === "you" && t - beat.at < beat.dur;
  const final = left <= 5 && running;
  const knees = t >= ADJUSTED_AT;
  const label = done ? "Logged" : running ? (knees ? "Plank · knees" : "Plank") : hearing ? "Listening" : "Ready";

  return (
    <div className="stage">
      <div className={`dial ${final ? "final" : ""} ${done ? "done" : ""} ${hearing ? "hearing" : ""}`}>
        <svg viewBox="0 0 280 280">
          <circle cx="140" cy="140" r={R} className="track" />
          <circle cx="140" cy="140" r={R} className="fill" style={{ strokeDasharray: C, strokeDashoffset: running ? C * frac : 0 }} />
        </svg>
        <div className="face">
          <div className="label">{label}</div>
          <div className="num" key={done ? "done" : t < PICKED_AT ? "ask" : left}>
            {done ? "✓" : t < PICKED_AT ? "0:––" : `0:${String(left).padStart(2, "0")}`}
          </div>
          {done && t >= LOGGED_AT && <div className="logged">Plank on knees · 20s</div>}
        </div>
      </div>
      <div className="caption" aria-live="polite">
        {beat ? (
          <p key={beat.at} className={`line ${beat.who}`}>
            <span>{beat.who === "you" ? "You" : "Coach"}</span>
            {beat.text}
          </p>
        ) : (
          <p className="line idle">&nbsp;</p>
        )}
      </div>
      <button className={`hear ${sound ? "on" : ""}`} onClick={toggleSound}>
        {sound ? <Bars /> : <Play />}
        {sound ? "Sound on" : "Hear it"}
      </button>
    </div>
  );
}

const Play = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
    <path d="M3 1.5v11l9-5.5z" fill="currentColor" />
  </svg>
);
const Bars = () => (
  <span className="bars" aria-hidden>
    <i /><i /><i />
  </span>
);
