// /watch/<token>: someone the user shared their session with watches it live (convex/watch.ts).
// No sign-in. Shows what the link allows and nothing else, and lets the watcher send a note the
// coach can pass on.

import { useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";

const NAME_KEY = "watch.name";

function useNow(ms = 500) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const deg = (x?: number) => (x === undefined ? "–" : `${Math.round(x)}°`);
const cm = (x?: number) => (x === undefined ? "–" : `${Math.round(x)} cm`);
const SIGNAL: Record<string, string> = {
  knee: "knee", hip: "hip", elbow: "elbow", arm: "arm", lean: "side lean", torsoFromUpright: "torso", headLift: "head", hipLineCm: "hip line",
};

export function Watch({ token }: { token: string }) {
  const view = useQuery(api.watch.view, { token });
  const pose = useQuery(api.watch.pose, { token });
  const now = useNow();

  if (view === undefined) return <main className="center fine">Loading…</main>;
  if (view === null)
    return (
      <main className="center">
        <h3>This link has ended</h3>
        <p className="fine">It expired or was turned off. Ask for a new one.</p>
      </main>
    );

  const n = view.now;
  const left = n.timer ? Math.max(0, Math.ceil((n.timer.endsAt - now) / 1000)) : null;
  const stopwatch = n.stopwatchSince ? Math.round((now - n.stopwatchSince) / 1000) : null;
  const m = pose?.measures;

  return (
    <div className="watch">
      <style>{CSS}</style>
      <header className="row between">
        <div className="row">
          <span className="dot" /> <strong>Watching {view.displayName}</strong>
        </div>
        <span className="fine">Link ends {time(view.expiresAt)}</span>
      </header>

      <section className="card">
        <div className="fine">Now</div>
        <div className="big">{n.exercise ?? "Nothing yet"}</div>
        <div className="row wrap">
          {n.step && (
            <span className="pill">
              {n.step.routine}: step {n.step.n} of {n.step.of}
              {n.step.status === "paused" ? " (paused)" : ""}
            </span>
          )}
          {n.set !== null && n.sets !== null && (
            <span className="pill">
              Set {n.set} of {n.sets}
            </span>
          )}
          {left !== null && <span className="pill hot">{n.timer!.label}: {left}s left</span>}
          {stopwatch !== null && <span className="pill hot">Going for {stopwatch}s</span>}
          <span className="pill">{n.setsToday} sets this session</span>
        </div>
        {n.lastSet && (
          <div className="fine">
            Last logged: {n.lastSet.text} at {time(n.lastSet.at)}
          </div>
        )}
      </section>

      <section className="card">
        <div className="row between">
          <div className="fine">Camera</div>
          <div className="fine">{pose ? (pose.seen ? "Tracking" : "Can't see them right now") : "Off"}</div>
        </div>
        {pose ? (
          <>
            <div className="reps">
              <span className="count">{pose.reps?.count ?? pose.lastSet?.count ?? 0}</span>
              <span className="fine">
                {pose.reps ? `reps (${SIGNAL[pose.reps.signal] ?? pose.reps.signal} ${deg(pose.reps.low)} to ${deg(pose.reps.high)})` : pose.lastSet ? "reps in the last movement" : "reps"}
              </span>
            </div>
            <div className="grid">
              <Measure name="Knees" l={m?.leftKnee} r={m?.rightKnee} />
              <Measure name="Hips" l={m?.leftHip} r={m?.rightHip} />
              <Measure name="Elbows" l={m?.leftElbow} r={m?.rightElbow} />
              <Measure name="Arms" l={m?.leftArm} r={m?.rightArm} />
              <div><div className="fine">Torso from upright</div>{deg(m?.torsoFromUpright)}</div>
              <div><div className="fine">Shoulder-hip-ankle</div>{deg(m?.bodyLine)}</div>
              <div><div className="fine">Hips vs. line</div>{cm(m?.hipLineCm)}</div>
            </div>
            {pose.missing.length > 0 && <div className="fine">Can't see: {pose.missing.join(", ")}</div>}
          </>
        ) : (
          <div className="fine">The camera is off, or it isn't tracking. Only body measurements are shared, never the picture.</div>
        )}
      </section>

      <Transcript items={view.transcript} />
      <Note token={token} />
    </div>
  );
}

function Measure({ name, l, r }: { name: string; l?: number; r?: number }) {
  return (
    <div>
      <div className="fine">{name} (L / R)</div>
      {deg(l)} / {deg(r)}
    </div>
  );
}

type Line = { role: "user" | "coach"; text: string; at: number; from: string | null };

function Transcript({ items }: { items: Line[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [items.length]);
  return (
    <section className="card transcript">
      <div className="fine">Conversation</div>
      {items.length === 0 && <div className="fine">Nothing said yet this session.</div>}
      {items.map((m, i) => (
        <div key={i} className={`line ${m.from ? "watcher" : m.role}`}>
          <span className="who">{m.from ? m.from : m.role === "coach" ? "Coach" : "Them"}</span>
          {/* A watcher's note is stored as "Name (watching): text"; show the text. */}
          <span>{m.from ? m.text.replace(/^.*?\(watching\):\s*/, "") : m.text}</span>
        </div>
      ))}
      <div ref={end} />
    </section>
  );
}

function Note({ token }: { token: string }) {
  const send = useMutation(api.watch.note);
  const [name, setName] = useState(() => {
    try {
      return localStorage.getItem(NAME_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim() || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      localStorage.setItem(NAME_KEY, name.trim());
    } catch {}
    try {
      await send({ token, name: name.trim(), text: text.trim() });
      setText("");
    } catch (err) {
      const msg = err instanceof ConvexError ? String(err.data) : err instanceof Error ? err.message : String(err);
      setError(msg.replace(/^.*Uncaught Error: /s, "").replace(/\n[\s\S]*$/, ""));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={submit}>
      <div className="fine">Send a note. The coach sees it as yours and may pass it on out loud.</div>
      <input placeholder="Your name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
      <div className="row">
        <input className="grow" placeholder="Nice depth on that last set" value={text} maxLength={280} onChange={(e) => setText(e.target.value)} />
        <button className="primary" disabled={busy || !text.trim() || !name.trim()}>
          Send
        </button>
      </div>
      {error && <div className="error">{error}</div>}
    </form>
  );
}

const CSS = `
.watch { max-width: 720px; margin: 0 auto; padding: 12px 16px 32px; display: grid; gap: 12px; }
.watch header { padding: 6px 0; }
.watch .big { font-size: 28px; font-weight: 700; }
.watch .wrap { flex-wrap: wrap; }
.watch .pill.hot { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 50%, transparent); }
.watch .reps { display: flex; align-items: baseline; gap: 10px; }
.watch .reps .count { font-size: 44px; font-weight: 800; font-variant-numeric: tabular-nums; }
.watch .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; font-variant-numeric: tabular-nums; }
.watch .transcript { max-height: 45dvh; overflow-y: auto; }
.watch .line { display: grid; gap: 2px; padding: 8px 10px; border-radius: 10px; background: var(--user); }
.watch .line.coach { background: #ff6b3514; }
.watch .line.watcher { background: #3ccf7a14; border: 1px solid #3ccf7a44; }
.watch .who { font-size: 12px; color: var(--muted); font-weight: 600; }
`;
