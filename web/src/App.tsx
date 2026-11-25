import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useAuthActions } from "@convex-dev/auth/react";
import { ConvexError } from "convex/values";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import {
  audioLocked,
  loadCueClips,
  playCue,
  scheduleCue,
  speak,
  unlockAudio,
  playMicTone,
} from "./audio";
import { keepClockSynced, serverToPerf } from "./clock";
import { canListen, useListener } from "./listen";
import { useTalk, type Timing } from "./talk";
import { Landing } from "./Landing";
import { RoutineCard as SavedRoutineCard } from "./RoutineCard";
import { fmtMs, Xray } from "./Xray";

// The camera form check, loaded only when the camera goes on (onnxruntime and the model are big).
const CameraPanel = lazy(() => import("./pose/CameraPanel"));

export function App() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  if (isLoading) return <main className="center fine">Loading…</main>;
  return isAuthenticated ? <Coach /> : <Landing />;
}

type Msg = FunctionReturnType<typeof api.training.recentMessages>[number];
type TimerEvent = {
  _id: Id<"timerEvents">;
  timerId: Id<"timers">;
  kind: "start" | "cue" | "end" | "followUp";
  text: string;
  at: number;
  status: "scheduled" | "fired" | "canceled";
  firedAt?: number;
  detail?: string;
  /** A cue with its own recording (a form reminder), loaded when it's planned. */
  audioUrl?: string;
};

function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function notify(title: string, body: string) {
  if (
    !document.hidden ||
    !("Notification" in window) ||
    Notification.permission !== "granted"
  )
    return;
  try {
    new Notification(title, { body, tag: "coach" });
  } catch {}
}

function Coach() {
  const messages = useQuery(api.training.recentMessages);
  const current = useQuery(api.training.current);
  const events = useQuery(api.timerFlow.events) as TimerEvent[] | undefined;
  const requests = useQuery(api.device.pending);
  const me = useQuery(api.users.me);
  const run = useQuery(api.routineRun.current);
  const cameraWish = useQuery(api.pose.wish);
  const setCameraWish = useMutation(api.pose.setWish);
  const cueClips = useAction(api.coach.cueClips);
  const [xrayOn, setXrayOn] = useState(() => {
    try {
      return localStorage.getItem("xray") === "1";
    } catch {
      return false;
    }
  });
  const [xrayFor, setXrayFor] = useState<Id<"messages"> | null>(null);
  const [settings, setSettings] = useState(false);
  const [text, setText] = useState("");
  const [locked, setLocked] = useState(audioLocked());
  const [sendError, setSendError] = useState<string | null>(null);
  const [nudgeClosed, setNudgeClosed] = useState(false);

  // Unlock sound on the first gesture anywhere.
  useEffect(() => {
    const f = () => {
      unlockAudio();
      setTimeout(() => setLocked(audioLocked()), 100);
    };
    window.addEventListener("pointerdown", f);
    window.addEventListener("keydown", f);
    return () => {
      window.removeEventListener("pointerdown", f);
      window.removeEventListener("keydown", f);
    };
  }, []);

  // Countdown clips in the coach's voice.
  useEffect(() => {
    if (me)
      cueClips({}).then(loadCueClips, (e) => console.warn("cue clips", e));
  }, [me?.voiceId]);

  // Drafts, openers and streamed replies (talk.ts): the iPhone app's voice path.
  const talker = useTalk(messages as any, { speak: true });
  // An opener ("Ah.") is its own message, saved before the reply. Once the reply to the same
  // user message arrives, the opener is shown at the start of that reply's text instead.
  // Spoken words the coach hasn't started answering out loud yet (talk.ts, Timing.shown): shown
  // as the hearing dots, and their replies held back, until the opener or reply starts playing.
  const waitingWords = new Set(
    (messages ?? [])
      .filter(
        (m) =>
          m.role === "user" &&
          m.clientId &&
          talker.timings[m.clientId]?.shown === false,
      )
      .map((m) => m._id as string),
  );
  // Spoken words sent but not in the chat yet: the dots stay up from the mic to the message.
  const listed = new Set((messages ?? []).map((m) => m.clientId));
  const sending = Object.entries(talker.timings).some(
    ([id, t]) =>
      !t.typed && !listed.has(id) && performance.now() - t.spoke < 10_000,
  );
  // X-ray: the model that wrote each user message's reply (turnSpeech.streamPart).
  const replyModel = new Map<string, string>();
  for (const m of messages ?? [])
    if (m.replyTo && m.model && !replyModel.has(m.replyTo))
      replyModel.set(m.replyTo, m.model);
  // Each reply right after the message it answers. A held draft's opener is saved when its first
  // model call starts, which can be before the user's words are (conversation.ts, commitDraft),
  // so ordering by time alone put the opener above the words.
  const ordered = useMemo(() => {
    const list = messages ?? [];
    const ids = new Set(list.map((m) => m._id as string));
    const replies = new Map<string, Msg[]>();
    for (const m of list)
      if (m.replyTo && ids.has(m.replyTo))
        replies.set(m.replyTo, [...(replies.get(m.replyTo) ?? []), m]);
    const out: Msg[] = [];
    for (const m of list) {
      if (m.replyTo && ids.has(m.replyTo)) continue;
      out.push(m, ...(replies.get(m._id) ?? []));
    }
    return out;
  }, [messages]);
  // An opener this page will play shows when it plays (talk.ts marks `opener`), not when it's
  // saved, which is earlier. Once the reply arrives it's shown at the reply's start anyway.
  const spokenBy = new Map(
    (messages ?? [])
      .filter((m) => m.role === "user" && m.clientId)
      .map((m) => [m._id as string, talker.timings[m.clientId!]]),
  );
  const unplayed = new Set(
    (messages ?? [])
      .filter(
        (m) =>
          m.ack &&
          m.opener &&
          m.replyTo &&
          (() => {
            const t = spokenBy.get(m.replyTo);
            return (
              !!t &&
              !t.typed &&
              t.opener === undefined &&
              performance.now() - t.words < 3000
            );
          })(),
      )
      .map((m) => m._id as string),
  );
  const openers = useMemo(() => {
    const lead = new Map<string, string>();
    const hidden = new Set<string>();
    const waiting = new Map<string, { id: string; text: string }>();
    for (const m of messages ?? []) {
      if (!m.replyTo) continue;
      if (m.ack) waiting.set(m.replyTo, { id: m._id, text: m.text });
      else {
        const a = waiting.get(m.replyTo);
        if (!a) continue;
        waiting.delete(m.replyTo);
        lead.set(m._id, a.text);
        hidden.add(a.id);
      }
    }
    return { lead, hidden };
  }, [messages]);
  // `spokeAt`: when their voice stopped (listen.ts); none for typed words.
  const send = async (t: string, spokeAt?: number) => {
    if (!t.trim()) return;
    setSendError(null);
    try {
      await talker.send(t, spokeAt);
    } catch (e) {
      setSendError("Couldn't send. Check your connection and try again.");
    }
  };
  const mic = useListener(send, talker.drafts);
  useEffect(() => {
    if (me?.outOfCredit && mic.on) mic.toggle();
  }, [me?.outOfCredit]);

  // Arriving from "Start a free workout": that click was the gesture, so open listening.
  useEffect(() => {
    let arriving = false;
    try {
      arriving = sessionStorage.getItem("listenOnArrival") === "1";
      sessionStorage.removeItem("listenOnArrival");
    } catch {}
    if (arriving && canListen && !mic.on) mic.toggle();
  }, []);

  // Speak coach messages that arrive while the page is open (not the ones already here).
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!messages) return;
    if (!seen.current) {
      seen.current = new Set(messages.map((m) => m._id));
      return;
    }
    for (const m of messages) {
      if (seen.current.has(m._id)) continue;
      seen.current.add(m._id);
      if (m.role !== "coach") continue;
      // An ack ("Starting.") is played by the cue scheduler, right after the start tone.
      if (m.ack) continue;
      // A streamed reply this page is fetching sentence by sentence already (talk.ts).
      if (talker.isFetched(m)) continue;
      else {
        speak(m.text, m.audioUrl);
        if (!m.replyTo) notify("Coach", m.text);
      }
    }
  }, [messages]);

  // Countdown audio. The workflow plans each cue for an exact server time. Every device converts
  // that time to its own clock and schedules the clip for it, so the phone and the browser play
  // together instead of each playing whenever it hears the step fired. A cue the workflow
  // cancels (the timer stopped or got longer) is unscheduled.
  const eventsRef = useRef(events);
  eventsRef.current = events;
  useEffect(() => {
    keepClockSynced();
    const scheduled = new Map<string, () => void>();
    const fetched = new Set<string>();
    const run = () => {
      const nowPerf = performance.now();
      for (const e of eventsRef.current ?? []) {
        if (e.kind === "followUp") continue;
        if (e.audioUrl && !fetched.has(e.audioUrl)) {
          fetched.add(e.audioUrl);
          void loadCueClips([{ text: e.text, url: e.audioUrl }]);
        }
        if (e.status === "canceled") {
          scheduled.get(e._id)?.();
          scheduled.set(e._id, () => {});
          continue;
        }
        if (scheduled.has(e._id)) continue;
        const perf = serverToPerf(e.at);
        const lead = perf - nowPerf;
        if (lead > 2500) continue; // schedule close to the moment, with a fresh clock
        if (lead < -30) {
          // Missed the moment (the tab was asleep, say): skip numbers rather than play them out of
          // sync, but still say the end if it's only a little late.
          if (e.kind === "end" && lead > -1500) playCue(e.text);
          scheduled.set(e._id, () => {});
          continue;
        }
        scheduled.set(
          e._id,
          scheduleCue(e.kind === "start" ? null : e.text, perf) ?? (() => {}),
        );
      }
    };
    run();
    const t = setInterval(run, 100);
    return () => {
      clearInterval(t);
      scheduled.forEach((cancel) => cancel());
    };
  }, []);

  useEffect(() => {
    if (requests?.length)
      notify("Coach", "Coach is asking you something. Open the tab to answer.");
  }, [requests?.length]);

  // Scroll to the newest message.
  const chat = useRef<HTMLElement>(null);
  useEffect(() => {
    const c = chat.current;
    if (c) c.scrollTop = c.scrollHeight;
  }, [messages, mic.hearing]);

  const thinking = useMemo(() => {
    if (!messages?.length) return false;
    const last = [...messages].reverse().find((m) => m.role === "user");
    if (!last || Date.now() - last.at > 120_000) return false;
    return !messages.some(
      (m) => m.role === "coach" && !m.ack && m.at >= last.at,
    );
  }, [messages]);

  const timers = current?.timers ?? [];
  return (
    <div className="app">
      <header>
        <b className="logo">
          <span className="dot" aria-hidden /> Coach
        </b>
        <span className="grow" />
        {locked && messages?.some((m) => m.role === "coach") && (
          <button
            className="pill sound"
            onClick={() => {
              unlockAudio();
              setTimeout(() => setLocked(audioLocked()), 100);
            }}
          >
            Sound off · tap to hear
          </button>
        )}
        {me?.demo && (
          <button
            className="pill demo"
            onClick={() => setSettings(true)}
            title="Add your email to keep your workouts"
          >
            Demo · keep it
          </button>
        )}
        {me?.chaos && (
          <span
            className="pill chaos"
            title="Each turn crashes once after the model answers"
          >
            Chaos
          </span>
        )}
        <button
          className={`pill camera${cameraWish?.on ? " on" : ""}`}
          onClick={() => void setCameraWish({ on: !cameraWish?.on })}
          title="Your coach watches your form through the camera. Only numbers leave this browser."
        >
          {cameraWish?.on ? "Camera on" : "Camera"}
        </button>
        <button
          className="icon"
          onClick={() => setSettings(true)}
          aria-label="Settings"
          title="Settings"
        >
          <GearIcon />
        </button>
      </header>

      <section className="side">
        {run && <RoutineCard run={run} />}
        {current?.workout &&
          (current.sets.length > 0 ||
            current.workout.title ||
            current.workout.focus) && (
            <Workout w={current.workout} sets={current.sets} />
          )}
        {xrayOn && <Timeline events={events ?? []} />}
      </section>

      {/* What's running now sits outside the scrolling cards, so it's never cut off. */}
      <section className="live">
        {cameraWish?.on && (
          <Suspense
            fallback={
              <div className="camera-panel fine">Loading the camera…</div>
            }
          >
            <CameraPanel
              facing={cameraWish.camera}
              onClose={() => void setCameraWish({ on: false })}
            />
          </Suspense>
        )}
        {current?.activities.map((a) => (
          <Stopwatch key={a._id} a={a} />
        ))}
        {timers.map((t) => (
          <Timer key={t._id} t={t} />
        ))}
      </section>

      <section className="chat" ref={chat}>
        {messages && !messages.some((m) => m.role === "user") && (
          <Welcome
            canListen={canListen}
            on={mic.on}
            onMic={() => {
              if (!mic.on) playMicTone();
              else unlockAudio();
              mic.toggle();
            }}
          />
        )}
        {ordered.map((m) =>
          openers.hidden.has(m._id) ||
          (m.replyTo && waitingWords.has(m.replyTo)) ||
          unplayed.has(m._id) ? null : waitingWords.has(m._id) ? (
            <div
              key={m._id}
              className="msg user hearing"
              aria-label="Hearing you"
            >
              <span className="dots" aria-hidden>
                <i />
                <i />
                <i />
              </span>
            </div>
          ) : (
            <Message
              key={m._id}
              m={m}
              opener={openers.lead.get(m._id)}
              xray={xrayOn}
              timing={
                m.role === "user" && m.clientId
                  ? talker.timings[m.clientId]
                  : undefined
              }
              model={m.role === "user" ? replyModel.get(m._id) : undefined}
              onXray={() => setXrayFor(m._id)}
            />
          ),
        )}
        {(mic.hearing || sending) && !waitingWords.size && (
          <div className="msg user hearing" aria-label="Hearing you">
            <span className="dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {requests?.map((r) => (
          <DeviceRequest key={r._id} r={r} />
        ))}
        {thinking && !requests?.length && (
          <div className="status">
            Coach is thinking…{" "}
            {mic.on ? "(still listening, you can add to it)" : ""}
          </div>
        )}
      </section>

      {me?.outOfCredit ? (
        // Out of demo credit: the email is the way to keep going, so it takes the composer's place.
        <KeepAccount
          bar
          gate
          message="That's the free demo for today. Add your email to keep going."
        />
      ) : (
        me?.demo &&
        !nudgeClosed &&
        (current?.sets.length ?? 0) >= 2 && (
          <KeepAccount
            bar
            message="Add your email to keep this workout."
            onClose={() => setNudgeClosed(true)}
          />
        )
      )}
      {!me?.outOfCredit && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
            setText("");
          }}
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              mic.on ? "Listening… or type" : "Talk or type to the coach"
            }
          />
          {canListen && (
            <button
              type="button"
              className={mic.on ? "mic on" : "mic"}
              onClick={() => {
                if (!mic.on) playMicTone();
                else unlockAudio();
                mic.toggle();
              }}
              aria-pressed={mic.on}
              aria-label={mic.on ? "Stop listening" : "Talk"}
              title={mic.on ? "Listening. Tap to stop." : "Talk hands-free"}
            >
              <MicIcon />
            </button>
          )}
          {text.trim() && (
            <button className="primary" type="submit">
              Send
            </button>
          )}
        </form>
      )}
      {(mic.error || sendError) && (
        <p className="error composer-error">{mic.error ?? sendError}</p>
      )}
      {!canListen && (
        <p className="fine composer-error">
          This browser can't listen. Chrome, Edge or Safari can.
        </p>
      )}

      {xrayFor && <Xray messageId={xrayFor} onClose={() => setXrayFor(null)} />}
      {settings && (
        <Settings
          xray={xrayOn}
          setXray={(v) => {
            setXrayOn(v);
            try {
              localStorage.setItem("xray", v ? "1" : "0");
            } catch {}
          }}
          onClose={() => setSettings(false)}
        />
      )}
    </div>
  );
}

/** The first screen: the coach listening, and nothing else to read. */
function Welcome({
  canListen,
  on,
  onMic,
}: {
  canListen: boolean;
  on: boolean;
  onMic: () => void;
}) {
  if (!canListen) {
    return (
      <div className="welcome">
        <h2>What are you training today?</h2>
        <p className="try">“I'm ready to plank. How long should I do?”</p>
      </div>
    );
  }
  return (
    <div className="welcome">
      <button
        className={`big-mic ${on ? "on" : ""}`}
        onClick={onMic}
        aria-pressed={on}
        aria-label={on ? "Stop listening" : "Talk"}
      >
        <MicIcon />
      </button>
      <h2>{on ? "I'm listening." : "Tap and talk."}</h2>
      <p>Tell me what you're training, or just start. Interrupt me any time.</p>
      <p className="try">“I'm ready to plank. How long should I do?”</p>
    </div>
  );
}

function Message({
  m,
  xray,
  timing,
  opener,
  model,
  onXray,
}: {
  m: Msg;
  model?: string;
  opener?: string;
  xray: boolean;
  timing?: Timing;
  onXray: () => void;
}) {
  // An opener waiting for its reply looks like the start of that reply (App's `openers` joins
  // them), so nothing moves when the reply arrives. Other acks ("Starting.") stay small.
  if (m.ack && m.opener)
    return (
      <div className="msg coach">
        <div>{m.text}</div>
        {xray && (
          <button
            className="xray-btn"
            style={{ visibility: "hidden" }}
            tabIndex={-1}
            aria-hidden
          >
            X-ray
          </button>
        )}
      </div>
    );
  if (m.ack) return <div className="ack">⚡ {m.text}</div>;
  return (
    <div className={`msg ${m.role}`}>
      <div>
        {opener && <span className="opener">{opener} </span>}
        {m.text}
      </div>
      {m.shows?.map((name) => (
        <ExercisePicture key={name} name={name} />
      ))}
      {"routineCards" in m &&
        m.routineCards?.map((c) => <SavedRoutineCard key={c._id} card={c} />)}
      {m.share && <ShareButton url={m.share.url} label={m.share.label} />}
      {xray && (timing || model) && <Latency t={timing} model={model} />}
      {xray && m.actions?.length ? (
        <div className="actions">{m.actions.join(" · ")}</div>
      ) : null}
      {xray && (
        <button className="xray-btn" onClick={onXray}>
          X-ray
        </button>
      )}
    </div>
  );
}

/**
 * X-ray: how long after their voice stopped (or they pressed send) each step happened on this
 * page: the words came back, the opener started, the reply's first sentence started playing.
 * Timed when the browser starts each sound, so the speakers' own delay isn't included.
 */
function Latency({ t, model }: { t?: Timing; model?: string }) {
  const name = model
    ? (model.split("/").pop() ?? model).replace(/^claude-/, "")
    : null;
  if (!t) return <div className="latency">{name}</div>;
  const s = (at?: number) =>
    at === undefined ? "…" : `${((at - t.spoke) / 1000).toFixed(2)}s`;
  return (
    <div className="latency">
      {name ? `${name} · ` : ""}
      {t.typed ? "sent" : "voice stopped"} →{" "}
      {t.typed ? "" : `words ${s(t.words)} · `}
      {t.opener !== undefined ? `opener ${s(t.opener)} · ` : ""}reply sound{" "}
      {s(t.reply)}
    </div>
  );
}

/**
 * A link a reply made for the user to send (a gift, a trainer link): the system share sheet
 * where there is one (phones), else copy it, with the link shown to select by hand if copying
 * isn't allowed.
 */
function ShareButton({ url, label }: { url: string; label: string }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const share = async () => {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) {
      try {
        await navigator.share({ url });
        return;
      } catch {
        // Closed the sheet, or it isn't allowed here: fall back to copying.
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  };
  return (
    <div className="share-row">
      <button className="primary small" onClick={share}>
        {label}
      </button>
      {copied === "yes" && (
        <span className="muted">
          Link copied. Paste it in a text to send it.
        </span>
      )}
      {copied === "no" && (
        <input
          className="share-url"
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="Link to send"
        />
      )}
    </div>
  );
}

type Run = NonNullable<FunctionReturnType<typeof api.routineRun.current>>;

/** The routine as it runs: what's done, what's on, what's left, and the buttons to steer it. */
function RoutineCard({ run }: { run: Run }) {
  const press = useMutation(api.routineRun.press);
  const go = (action: "next" | "skip" | "pause" | "resume" | "stop") =>
    press({ action, item: run.item + 1 });
  const status =
    run.status === "preparing"
      ? "Starting…"
      : run.status === "paused"
        ? "Paused"
        : run.status === "waiting"
          ? "Say “done” when finished"
          : null;
  return (
    <div className="card routine">
      <div className="row between">
        <b>{run.name}</b>
        <span className="fine">
          {status ??
            `Step ${Math.min(run.item + 1, run.items.length)} of ${run.items.length}`}
        </span>
      </div>
      <div className="routine-body">
        <ol className="steps-list">
          {run.items.map((it, i) => {
            const state =
              i < run.item ? "done" : i === run.item ? "now" : "next";
            const sets = Math.max(1, it.sets ?? 1);
            return (
              <li key={i} className={state}>
                <span className="mark">{state === "done" ? "✓" : i + 1}</span>
                <span className="what">{it.label}</span>
                {/* By the exercise's name: the label adds the count ("…, five reps"), which no picture is saved under. */}
                <div className="rpic small">
                  <ExercisePicture name={it.canonical ?? it.exercise} />
                </div>
                {state === "now" && sets > 1 && (
                  <span className="fine">
                    set {run.set + 1} of {sets}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
        {/* Beside the list, not under it: the card sits in the top area, which is a third of the screen at most. */}
        {run.status === "waiting" && run.items[run.item] && (
          <div className="routine-now">
            <ExercisePicture
              name={
                run.items[run.item].canonical ?? run.items[run.item].exercise
              }
            />
          </div>
        )}
      </div>
      <div className="row end">
        {run.status === "waiting" && (
          <button className="primary" onClick={() => go("next")}>
            Done
          </button>
        )}
        {run.status === "running" && (
          <button onClick={() => go("pause")}>Pause</button>
        )}
        {run.status === "paused" && (
          <button className="primary" onClick={() => go("resume")}>
            Resume
          </button>
        )}
        {run.status !== "preparing" && (
          <button onClick={() => go("skip")}>Skip</button>
        )}
        <button className="ghost" onClick={() => go("stop")}>
          Stop
        </button>
      </div>
    </div>
  );
}

/** Today's sets, with repeats grouped: "Push-up · 3 × 10". */
function Workout({ w, sets }: { w: Doc<"workouts">; sets: Doc<"sets">[] }) {
  const groups: Array<{
    key: string;
    exercise: string;
    detail: string;
    n: number;
  }> = [];
  for (const s of sets) {
    const detail = [
      s.reps ? `${s.reps}` : "",
      s.weight ? `@ ${s.weight}${s.weightUnit ?? ""}` : "",
      s.durationSec ? `${s.durationSec}s` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const key = `${s.exercise}|${detail}`;
    const last = groups[groups.length - 1];
    if (last?.key === key) last.n++;
    else groups.push({ key, exercise: s.exercise, detail, n: 1 });
  }
  return (
    <div className="card workout">
      <div className="row between">
        <b>{w.title ?? w.focus ?? "Today"}</b>
        <span className="fine">
          {sets.length} {sets.length === 1 ? "set" : "sets"}
        </span>
      </div>
      <ul className="sets">
        {groups.slice(-5).map((g, i) => (
          <li key={i}>
            <span>{g.exercise}</span>
            <span className="fine">
              {g.n > 1 ? `${g.n} × ${g.detail}` : g.detail}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stopwatch({ a }: { a: Doc<"activities"> }) {
  const now = useNow(200);
  const finish = useMutation(api.training.finishActivity);
  const s = Math.max(0, Math.floor((now - a.startedAt) / 1000));
  return (
    <div className="card timer">
      <div className="row between">
        <b>{a.exercise}</b>
        <span className="big">
          {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
        </span>
      </div>
      <ExercisePicture name={a.exercise} />
      <div className="row end">
        <button onClick={() => finish({ activityId: a._id })}>Done</button>
      </div>
    </div>
  );
}

export type Picture = { urls: string[]; credit: string | null } | null;
const pictures = new Map<string, Promise<Picture>>(); // one request per exercise per page load

/**
 * What the exercise looks like: a GIF, photos shown in turn, or a drawing. Nothing until it's
 * ready. Signed in, it follows `images.current`, so a redraw the user asked the coach for
 * (convex/images.ts, fixPicture) replaces it here; `images.forExercise` is called only to make
 * the first one. Pages without sign-in (the trainer's) pass their own `lookup`.
 */
export function ExercisePicture({
  name,
  lookup,
}: {
  name: string;
  lookup?: (name: string) => Promise<Picture>;
}) {
  const make = useAction(api.images.forExercise);
  const live = useQuery(api.images.current, lookup ? "skip" : { name });
  const [looked, setLooked] = useState<Picture>(null);
  const [frame, setFrame] = useState(0);
  const key = name.trim().toLowerCase();
  const needed = lookup ? true : live?.made === false;
  useEffect(() => {
    if (!needed) return;
    let on = true;
    let p = pictures.get(key);
    if (!p) {
      p = (lookup ? lookup(name) : make({ name })).catch(() => null);
      pictures.set(key, p);
    }
    void p.then((r) => on && setLooked(r));
    return () => {
      on = false;
    };
  }, [key, needed]);
  const pic = lookup ? looked : (live?.picture ?? null);
  useEffect(() => {
    if (!pic || pic.urls.length < 2) return;
    const t = setInterval(() => setFrame((f) => f + 1), 1000);
    return () => clearInterval(t);
  }, [pic]);
  if (!pic && live?.fixing)
    return (
      <figure className="exercise-pic">
        <figcaption>Drawing a new picture…</figcaption>
      </figure>
    );
  if (!pic) return null;
  // Credits look like "© Gym visual — https://gymvisual.com/".
  const [who, link] = pic.credit?.split(" — ") ?? [];
  return (
    <figure className="exercise-pic">
      <img src={pic.urls[frame % pic.urls.length]} alt={name} />
      {live?.fixing && <figcaption>Drawing a new picture…</figcaption>}
      {who && (
        <figcaption>
          {link ? (
            <a href={link} target="_blank" rel="noreferrer">
              {who}
            </a>
          ) : (
            who
          )}
        </figcaption>
      )}
    </figure>
  );
}

function Timer({ t }: { t: Doc<"timers"> }) {
  const now = useNow(200);
  const extend = useMutation(api.training.extendTimer);
  const cancel = useMutation(api.training.cancelTimer);
  // Per side: the clock shows the side you're on, and switches at the halfway point.
  const per = t.perSideSec ? t.perSideSec * 1000 : null;
  const secondSide = per !== null && now - t.startedAt >= per;
  const segEnd = per !== null && !secondSide ? t.startedAt + per : t.endsAt;
  const segLen = per ?? t.durationSec * 1000;
  const waiting = now < t.startedAt; // a routine step, about to start
  // Before a routine step starts, the clock counts down the rest in front of it.
  const resting = waiting && t.startedAt - now > 4000;
  const left = waiting ? t.startedAt - now : Math.max(0, segEnd - now);
  const frac = waiting ? 1 : Math.min(1, left / segLen);
  const s = Math.ceil(left / 1000);
  const R = 88;
  const C = 2 * Math.PI * R;
  return (
    <div className={`timer-dial ${!waiting && s <= 5 ? "final" : ""}`}>
      <div className="dial-row">
        {t.exercise && <ExercisePicture name={t.exercise} />}
        <div className="ring">
          <svg viewBox="0 0 200 200">
            <circle cx="100" cy="100" r={R} className="track" />
            <circle
              cx="100"
              cy="100"
              r={R}
              className="fill"
              style={{ strokeDasharray: C, strokeDashoffset: C * (1 - frac) }}
            />
          </svg>
          <div className="face">
            <div className="label">
              {resting
                ? "Rest"
                : waiting
                  ? "Get ready"
                  : per !== null
                    ? secondSide
                      ? "Side 2 of 2"
                      : "Side 1 of 2"
                    : t.label}
            </div>
            <div className="num">
              {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
            </div>
            {(waiting || per !== null) && <div className="fine">{t.label}</div>}
          </div>
        </div>
      </div>
      <div className="row">
        <button
          className="ghost"
          onClick={() => extend({ timerId: t._id, seconds: 15 })}
        >
          +15s
        </button>
        <button className="ghost" onClick={() => cancel({ timerId: t._id })}>
          Stop
        </button>
      </div>
    </div>
  );
}

/** What the timer workflow has scheduled, fired, or canceled. Live. */
function Timeline({ events }: { events: TimerEvent[] }) {
  const now = useNow(250);
  if (!events.length) return null;
  const last = events[events.length - 1];
  // Show the latest timer's plan while it runs and for a minute after.
  if (last.status !== "scheduled" && now - (last.firedAt ?? last.at) > 60_000)
    return null;
  const rows = events.filter(
    (e) => e.timerId === last.timerId || e.status === "scheduled",
  );
  return (
    <div className="card timeline">
      <div className="row between">
        <b>Timer workflow</b>
        <span className="fine">durable, interruptible</span>
      </div>
      <ol>
        {rows.map((e) => {
          const late = e.firedAt ? e.firedAt - e.at : null;
          return (
            <li key={e._id} className={e.status}>
              <span className="dot" />
              <span className="what">
                {e.kind === "followUp"
                  ? (e.detail ?? "Coach follow-up (AI step)")
                  : e.text}
              </span>
              <span className="when fine">
                {e.status === "scheduled"
                  ? e.at > now
                    ? `in ${((e.at - now) / 1000).toFixed(1)}s`
                    : "now"
                  : e.status === "canceled"
                    ? "canceled"
                    : late != null
                      ? `fired ${late >= 0 ? "+" : ""}${fmtMs(late)}`
                      : "fired"}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function GearIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function MicIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="3" width="6" height="12" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}

/** The coach's workflow waits (awaitEvent) until this is answered or the 30s run out. */
function DeviceRequest({
  r,
}: {
  r: { _id: Id<"deviceRequests">; kind: string; at: number; expiresAt: number };
}) {
  const now = useNow(200);
  const respond = useMutation(api.device.respond);
  const [bpm, setBpm] = useState("");
  const total = r.expiresAt - r.at;
  const left = Math.max(0, r.expiresAt - now);
  const n = Number(bpm);
  const valid = n > 20 && n < 250;
  if (r.kind !== "readHeartRate") {
    return (
      <div className="msg coach ask">
        <div>
          The coach is asking this device for {r.kind}, which the web app can't
          do.
        </div>
        <button
          onClick={() =>
            respond({
              requestId: r._id,
              answer: "Not available in the web app.",
            })
          }
        >
          OK
        </button>
      </div>
    );
  }
  return (
    <form
      className="msg coach ask"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid)
          respond({
            requestId: r._id,
            answer: `Heart rate ${Math.round(n)} bpm (the user typed it in).`,
          });
      }}
    >
      <div className="ask-q">
        <span className="heart" aria-hidden="true">
          ♥
        </span>{" "}
        What's your heart rate?
      </div>
      <div className="ask-row">
        <label className="bpm">
          <input
            inputMode="numeric"
            placeholder="72"
            value={bpm}
            maxLength={3}
            onChange={(e) => setBpm(e.target.value.replace(/\D/g, ""))}
            autoFocus
            aria-label="Heart rate in beats per minute"
          />
          <span>bpm</span>
        </label>
        <button className="primary" type="submit" disabled={!valid}>
          Send
        </button>
        <button
          type="button"
          className="linkish"
          onClick={() =>
            respond({
              requestId: r._id,
              answer: "The user doesn't have a heart rate reading right now.",
            })
          }
        >
          Skip
        </button>
      </div>
      <div className="ask-bar" aria-hidden="true">
        <div style={{ width: `${(left / total) * 100}%` }} />
      </div>
      <div className="fine">
        Check your watch. The coach waits {Math.ceil(left / 1000)}s more, then
        carries on without it.
      </div>
    </form>
  );
}

function Settings({
  xray,
  setXray,
  onClose,
}: {
  xray: boolean;
  setXray: (v: boolean) => void;
  onClose: () => void;
}) {
  const me = useQuery(api.users.me);
  const voices = useQuery(api.voices.list);
  const setVoice = useMutation(api.training.setVoice);
  const setChaos = useMutation(api.conversation.setChaos);
  const { signOut } = useAuthActions();
  const [perm, setPerm] = useState(
    "Notification" in window ? Notification.permission : "unsupported",
  );
  return (
    <div className="modal" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <h3>Settings</h3>
          <button onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {me?.demo ? <KeepAccount /> : <p className="fine">{me?.email}</p>}
        <label className="field">
          Coach voice
          <select
            value={me?.voiceId ?? voices?.[0]?.id ?? ""}
            onChange={(e) => setVoice({ voiceId: e.target.value })}
          >
            {voices?.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}: {v.style}
              </option>
            ))}
          </select>
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            checked={xray}
            onChange={(e) => setXray(e.target.checked)}
          />
          <span>
            X-ray
            <span className="fine"> Show what each reply saw and did.</span>
          </span>
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            checked={me?.chaos ?? false}
            onChange={(e) => setChaos({ on: e.target.checked })}
          />
          <span>
            Chaos mode
            <span className="fine">
              {" "}
              Crash every turn once, right after the model answers. The workflow
              retries and reuses the saved answer.
            </span>
          </span>
        </label>
        {perm !== "unsupported" && (
          <label className="toggle">
            <input
              type="checkbox"
              checked={perm === "granted"}
              disabled={perm !== "default"}
              onChange={() => Notification.requestPermission().then(setPerm)}
            />
            <span>
              Notifications
              <span className="fine">
                {perm === "denied"
                  ? " Blocked in the browser's site settings."
                  : " When the coach speaks up or needs you and this tab is in the background."}
              </span>
            </span>
          </label>
        )}
        <div className="row end">
          <button onClick={() => signOut()}>
            {me?.demo ? "Leave the demo" : "Sign out"}
          </button>
        </div>
        {me?.demo && (
          <p className="fine">
            Leaving the demo without adding an email loses its workouts.
          </p>
        )}
      </div>
    </div>
  );
}

/** A demo account becomes a normal one by proving an email (the same code as sign-in). */
/**
 * Add an email to a demo account (send a code, type it, claimEmail). In Settings it's a card;
 * `bar` is the slim version above the composer, and `gate` (out of demo credit) can't be closed.
 */
function KeepAccount({
  bar,
  gate,
  message,
  onClose,
}: {
  bar?: boolean;
  gate?: boolean;
  message?: string;
  onClose?: () => void;
} = {}) {
  const sendCode = useMutation(api.auth.sendEmailCode);
  const verify = useMutation(api.auth.verifyEmailCode);
  const claimEmail = useMutation(api.auth.claimEmail);
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(f: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(
        e instanceof ConvexError
          ? String(e.data)
          : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  const send = () =>
    run(async () => {
      const e = email.trim().toLowerCase();
      await sendCode({ email: e });
      setCode("");
      setSentTo(e);
    });

  const check = (to: string, c: string) =>
    run(async () => {
      const r = await verify({ email: to, code: c });
      if (!r.ok) {
        setError(r.error);
        setCode("");
        return;
      }
      if (r.next === "signin") {
        setError(
          "That email already has an account. Leave the demo and sign in with it.",
        );
        return;
      }
      await claimEmail({ email: to, ticket: r.ticket });
    });

  if (bar) {
    return (
      <div className={`nudge keep-bar ${gate ? "gate" : ""}`}>
        {sentTo === null ? (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <span className="msg-line">{error ?? message}</span>
            <input
              type="email"
              inputMode="email"
              placeholder="you@example.com"
              autoCapitalize="none"
              autoComplete="email"
              value={email}
              disabled={busy}
              onChange={(e) => setEmail(e.target.value)}
            />
            <button
              className="primary"
              type="submit"
              disabled={busy || !email.includes("@")}
            >
              {busy ? "…" : "Send code"}
            </button>
            {onClose && !gate && (
              <button
                type="button"
                className="ghost"
                aria-label="Not now"
                onClick={onClose}
              >
                ✕
              </button>
            )}
          </form>
        ) : (
          <div className="row">
            <span className="msg-line">
              {error ?? (
                <>
                  Code sent to <b>{sentTo}</b>
                </>
              )}
            </span>
            <input
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="6-digit code"
              className="code-small"
              value={code}
              disabled={busy}
              onChange={(e) => {
                const c = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(c);
                if (c.length === 6) check(sentTo, c);
              }}
            />
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => setSentTo(null)}
            >
              Change
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="keep">
      <p>
        <b>This is a demo account.</b> Add your email to keep your workouts and
        sign in from anywhere.
      </p>
      {sentTo === null ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            type="email"
            inputMode="email"
            placeholder="you@example.com"
            autoCapitalize="none"
            value={email}
            disabled={busy}
            onChange={(e) => setEmail(e.target.value)}
          />
          <button
            className="primary"
            type="submit"
            disabled={busy || !email.includes("@")}
          >
            {busy ? "…" : "Send code"}
          </button>
        </form>
      ) : (
        <>
          <p className="fine">
            We sent a 6-digit code to <b>{sentTo}</b>.
          </p>
          <input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="123456"
            className="code-input"
            value={code}
            disabled={busy}
            onChange={(e) => {
              const c = e.target.value.replace(/\D/g, "").slice(0, 6);
              setCode(c);
              if (c.length === 6) check(sentTo, c);
            }}
          />
          <button
            type="button"
            className="linkish"
            disabled={busy}
            onClick={() => setSentTo(null)}
          >
            Use a different email
          </button>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
