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

export function Landing() {
  const [signingIn, setSigningIn] = useState(!!EMAIL_LINK);
  const demo = useMutation(api.auth.signInDemo);
  const { setSession } = useAuthActions();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    unlockAudio(); // the click counts as the gesture, so the coach can talk right away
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
              Your coach, <span>in your ear.</span>
            </h1>
            <p className="lede">
              Say what you're doing. Coach <b>starts the timer</b>, <b>counts you down</b>, <b>logs the set</b> and tells
              you what's next. Your phone stays in your pocket.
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
          <h2>Made for the thirty seconds between sets.</h2>
          <div className="grid">
            <Feature title="Timers that start when you speak" quote="“Starting my plank.”">
              The clock starts from the moment you said it, not when you found your phone. Say “done” and it stops.
            </Feature>
            <Feature title="Every set logged by voice" quote="“Ten squats at one thirty-five.”">
              No typing, no spreadsheets. Your history fills itself in while you train.
            </Feature>
            <Feature title="It remembers" quote="“What did I bench last week?”">
              Coach knows every set you've done and plans today from it: more weight, more reps, or a lighter day.
            </Feature>
            <Feature title="Counts you down out loud" quote="“Ten seconds… five, four, three…”">
              Real countdowns in a real voice, in sync on your phone and your laptop.
            </Feature>
            <Feature title="Hands-free, start to finish" quote="“Give me ninety seconds.”">
              Talk the whole workout. Add to what you said while it's thinking, and it keeps up.
            </Feature>
            <Feature title="Never loses your place" quote="“Wait, make that twelve.”">
              Corrections land on the right set. A dropped signal mid-set doesn't drop a rep or start a timer twice.
            </Feature>
          </div>
        </div>
      </section>

      <section className="section">
        <div className="wrap steps">
          <div>
            <b>1</b>
            <h3>Open it</h3>
            <p>In your browser, or the iPhone app with Apple Health and your heart rate.</p>
          </div>
          <div>
            <b>2</b>
            <h3>Say what you're training</h3>
            <p>“Core today.” “Upper body, thirty minutes.” Coach builds the session.</p>
          </div>
          <div>
            <b>3</b>
            <h3>Train</h3>
            <p>It runs the clock and the log. You do the work.</p>
          </div>
        </div>
      </section>

      <section className="closer">
        <div className="wrap">
          <h2>Your next set starts now.</h2>
          <Cta big note />
        </div>
      </section>

      <footer className="fine">
        <div className="wrap">
          reps.chat · Built on <a href="https://convex.dev">Convex</a>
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

function Feature({ title, quote, children }: { title: string; quote: string; children: React.ReactNode }) {
  return (
    <div className="feature">
      {quote && <p className="quote">{quote}</p>}
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

const Dot = () => <span className="dot" aria-hidden />;

// ---------- the product, playing on a loop ----------
// A fifteen-second plank in real time, in the real voices: the user's line, the start tone, the
// coach's countdown cues and its reply. Silent until "Hear it"; then it restarts with sound.

const LOOP = 26;
const PLANK = { from: 3.8, secs: 15 };
type Beat = { at: number; who: "you" | "coach"; text: string; clip?: string; tone?: boolean };
const BEATS: Beat[] = [
  { at: 0.4, who: "you", text: "Okay, starting my plank. Fifteen seconds.", clip: "u1" },
  { at: 3.6, who: "coach", text: "Starting.", clip: "c1", tone: true },
  { at: 8.8, who: "coach", text: "Ten seconds.", clip: "c10" },
  { at: 13.8, who: "coach", text: "Five.", clip: "c5" },
  { at: 14.8, who: "coach", text: "Four.", clip: "c4" },
  { at: 15.8, who: "coach", text: "Three.", clip: "c3" },
  { at: 16.8, who: "coach", text: "Two.", clip: "c2" },
  { at: 17.8, who: "coach", text: "One.", clip: "c1b" },
  { at: 18.8, who: "coach", text: "Time!", clip: "time" },
  { at: 20.0, who: "coach", text: "Done. That's your longest plank this week. Take a minute, then side planks.", clip: "c2a" },
];
const LOGGED_AT = 20.0;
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
    for (const b of BEATS) if (b.clip) {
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
      if (soundRef.current) {
        for (const b of BEATS) {
          const crossed = last <= now ? b.at > last && b.at <= now : b.at > last || b.at <= now;
          if (!crossed) continue;
          if (b.tone) playStartTone();
          const a = b.clip && clips.current[b.clip];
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
  const beat = [...BEATS].reverse().find((b) => b.at <= t && t - b.at < (b.text.length > 20 ? 5.5 : 1.6));
  const final = left <= 5 && running;

  return (
    <div className="stage">
      <div className={`dial ${final ? "final" : ""} ${done ? "done" : ""}`}>
        <svg viewBox="0 0 280 280">
          <circle cx="140" cy="140" r={R} className="track" />
          <circle cx="140" cy="140" r={R} className="fill" style={{ strokeDasharray: C, strokeDashoffset: running ? C * frac : 0 }} />
        </svg>
        <div className="face">
          <div className="label">{done ? "Logged" : running ? "Plank" : "Ready"}</div>
          <div className="num" key={done ? "done" : left}>
            {done ? "✓" : `0:${String(left).padStart(2, "0")}`}
          </div>
          {done && t >= LOGGED_AT && <div className="logged">Plank · 15s</div>}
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
        {sound ? "Sound on" : "Hear the coach"}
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
