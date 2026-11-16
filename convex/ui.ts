// Every screen of the app, built here as a tree of UI nodes (convex/uiNodes.ts) that the iOS and
// web apps draw natively. Changing a layout is a Convex deploy: no app release, no review.
//
// A screen is a live query: it rebuilds when its data, the user's display settings, or the
// screen's own state (a picker, a search box) change. `context` is what only the phone knows
// (whether the camera is watching, the screen size), so a layout can depend on it.

import { v } from "convex/values";
import { currentFor, historyFor, exerciseProgressFor, bodyWeightsFor } from "./training";
import { allExercises, exercisesFor, routinesFor } from "./library";
import { currentRunFor } from "./routineRun";
import type { Doc } from "./_generated/dataModel";
import { internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { requireUserId } from "./users";
import { RENDERER, type Action, type DateStyle, type Node, type Row, type Screen, type Section, type Tone } from "./uiNodes";

/** What the app knows that the server doesn't. */
const vContext = v.object({
  camera: v.optional(v.boolean()),
  backSensor: v.optional(v.boolean()),
  xray: v.optional(v.boolean()),
  /** "compact" (a phone held upright) or "regular" (wide). */
  width: v.optional(v.string()),
  /** The screen is turned sideways: wide and short. */
  landscape: v.optional(v.boolean()),
});
type Context = { camera?: boolean; backSensor?: boolean; xray?: boolean; width?: string; landscape?: boolean };

/** The user's display settings. The coach can change them (the setDisplay tool). */
export type Display = {
  /** How a running countdown is drawn on the Coach tab. */
  timerStyle: "row" | "ring" | "giant";
  /** A timed exercise takes over the whole screen while it runs. */
  fullScreenTimers: boolean;
  /** Show the conversation while the camera watches. */
  transcriptWithCamera: boolean;
};
export const DEFAULT_DISPLAY: Display = { timerStyle: "row", fullScreenTimers: false, transcriptWithCamera: false };

export const vDisplayPatch = {
  timerStyle: v.optional(v.union(v.literal("row"), v.literal("ring"), v.literal("giant"))),
  fullScreenTimers: v.optional(v.boolean()),
  transcriptWithCamera: v.optional(v.boolean()),
};

export async function displayOf(ctx: QueryCtx, userId: Doc<"users">["_id"]): Promise<Display> {
  const row = await ctx.db.query("uiPrefs").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  return { ...DEFAULT_DISPLAY, ...(row?.display ?? {}) };
}

type B = { ctx: QueryCtx; userId: Doc<"users">["_id"]; renderer: number; context: Context; state: Record<string, any>; display: Display };

export const screen = query({
  args: {
    name: v.string(),
    args: v.optional(v.any()),
    state: v.optional(v.any()),
    context: v.optional(vContext),
    renderer: v.optional(v.number()),
  },
  returns: v.any(),
  handler: async (ctx, a): Promise<Screen> => buildScreen(ctx, await requireUserId(ctx), a),
});

/** For tests from the CLI: a screen as one user sees it. */
export const screenFor = internalQuery({
  args: { userId: v.id("users"), name: v.string(), args: v.optional(v.any()), state: v.optional(v.any()), context: v.optional(vContext), renderer: v.optional(v.number()) },
  returns: v.any(),
  handler: async (ctx, { userId, ...a }): Promise<Screen> => buildScreen(ctx, userId, a),
});

async function buildScreen(ctx: QueryCtx, userId: Doc<"users">["_id"], a: { name: string; args?: any; state?: any; context?: Context; renderer?: number }): Promise<Screen> {
    const b: B = { ctx, userId, renderer: Math.min(a.renderer ?? 1, RENDERER), context: a.context ?? {}, state: a.state ?? {}, display: await displayOf(ctx, userId) };
    const args = a.args ?? {};
    const build = SCREENS[a.name];
    if (!build) return { title: a.name, root: text(`This version of the app can't show "${a.name}".`, { tone: "secondary" }) };
    return { ...(await build(b, args)), state: b.state };
}

/** Set from the app's settings or by the coach. */
export const setDisplay = mutation({
  args: vDisplayPatch,
  returns: v.null(),
  handler: async (ctx, patch) => {
    const userId = await requireUserId(ctx);
    await patchDisplay(ctx as any, userId, patch);
    return null;
  },
});

export async function patchDisplay(ctx: { db: any }, userId: Doc<"users">["_id"], patch: Partial<Display>) {
  const row = await ctx.db.query("uiPrefs").withIndex("by_user", (q: any) => q.eq("userId", userId)).unique();
  const clean = Object.fromEntries(Object.entries(patch).filter(([, x]) => x !== undefined));
  if (row) await ctx.db.patch(row._id, { display: { ...row.display, ...clean } });
  else await ctx.db.insert("uiPrefs", { userId, display: clean });
}

// MARK: Node helpers

const text = (t: string, o: Partial<Extract<Node, { t: "text" }>> = {}): Node => ({ t: "text", text: t, ...o });
const vstack = (children: Node[], o: Partial<Extract<Node, { t: "stack" }>> = {}): Node => ({ t: "stack", dir: "v", children, ...o });
const hstack = (children: Node[], o: Partial<Extract<Node, { t: "stack" }>> = {}): Node => ({ t: "stack", dir: "h", children, ...o });
const card = (children: Node[], o: Partial<Extract<Node, { t: "card" }>> = {}): Node => ({ t: "card", children, ...o });
const spacer = (): Node => ({ t: "spacer" });
const button = (label: string, action: Action, o: Partial<Extract<Node, { t: "button" }>> = {}): Node => ({ t: "button", label, action, ...o });
const press = (action: string, item: number): Action => ({ kind: "mutation", name: "routineRun:press", args: { action, item: item + 1 } });
const row = (content: Node, o: Omit<Row, "content"> = {}): Row => ({ content, ...o });
const leftRight = (left: Node, right: Node): Node => hstack([left, spacer(), right]);

// MARK: Formatting (the same as the apps' Models.swift)

const clean = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
export function formatDuration(seconds: number) {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 === 0 ? `${s / 60}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
function setSummary(s: Doc<"sets">) {
  const parts: string[] = [];
  if (s.reps != null) parts.push(`${clean(s.reps)} reps`);
  if (s.weight != null) parts.push(`${clean(s.weight)} ${s.weightUnit ?? ""}`.trim());
  if (s.durationSec != null) parts.push(formatDuration(s.durationSec));
  if (s.distance != null) parts.push(`${clean(s.distance)} ${s.distanceUnit ?? ""}`.trim());
  if (s.side) parts.push(s.side);
  if (s.rpe != null) parts.push(`RPE ${clean(s.rpe)}`);
  return parts.length ? parts.join(" · ") : "done";
}
/** One exercise's sets in a line: "3 × 1m 15s", "3 × 10 reps per side", "20 reps, 15 reps". */
function setsLine(sets: Doc<"sets">[]) {
  const sided = sets.length > 0 && sets.every((s) => s.side);
  const left = sets.filter((s) => s.side === "left").length;
  const perSide = sided && left * 2 === sets.length;
  const shown = perSide ? sets.filter((s) => s.side === "left") : sets;
  const each = shown.map((s) => setSummary({ ...s, side: perSide ? undefined : s.side }));
  const suffix = perSide ? " per side" : "";
  if (each.every((e) => e === "done")) return each.length === 1 ? "done" : `${each.length} sets`;
  if (each.every((e) => e === each[0])) return each.length === 1 ? each[0] + suffix : `${each.length} × ${each[0]}${suffix}`;
  return each.join(", ") + suffix;
}
/** The set to brag about: heaviest, else most reps, else longest. */
function bestOf(sets: Doc<"sets">[]) {
  const by = (f: (s: Doc<"sets">) => number | undefined) => sets.filter((s) => f(s) != null).sort((a, b) => f(b)! - f(a)!)[0];
  return by((s) => s.weight) ?? by((s) => s.reps) ?? by((s) => s.durationSec);
}
/** A workout nobody finished, and that isn't going on now, ended with its last set. */
function closed<W extends Doc<"workouts">>(w: W, sets: Doc<"sets">[]): W {
  if (w.endedAt !== undefined) return w;
  return { ...w, endedAt: sets.length ? Math.max(...sets.map((s) => s.at)) : w.startedAt };
}
/** Long times in whole minutes: "25m", not "25m 24s". */
const minutes = (sec: number) => formatDuration(sec >= 600 ? Math.round(sec / 60) * 60 : sec);
/**
 * Time spent in a workout, in seconds: from its start to its end, leaving out any gap of more
 * than 30 minutes between sets (a workout left open overnight, or two sessions in one).
 */
function spentSec(w: Doc<"workouts">, sets: Doc<"sets">[], from = w.startedAt) {
  const marks = [from, ...sets.flatMap((s) => [s.at - (s.durationSec ?? 0) * 1000, s.at]).filter((t) => t >= from), w.endedAt ?? Date.now()].sort((x, y) => x - y);
  let ms = 0;
  for (let i = 1; i < marks.length; i++) {
    const gap = marks[i] - marks[i - 1];
    if (gap <= 30 * 60_000) ms += gap;
  }
  // An hour of skating logged afterwards is an hour, even in a workout opened a minute ago.
  return Math.max(ms / 1000, sets.reduce((t, s) => t + (s.durationSec ?? 0), 0));
}
/**
 * How an exercise is going: one number per session (the best estimated one-rep max for lifts,
 * total reps for rep work, total time for holds, else the number of sets), and a score: the
 * last two sessions against the first, where 100 is where they started.
 */
function trendOf(sets: Doc<"sets">[]) {
  // Measured the way it's logged now: older sessions logged another way are left out.
  const latest = sets[sets.length - 1];
  const lift = latest.weight != null && latest.reps != null;
  const reps = !lift && latest.reps != null;
  const time = !lift && !reps && latest.durationSec != null;
  const measure = lift ? "estimated max" : reps ? "total reps" : time ? "total time" : "sets";
  const has = (s: Doc<"sets">) => (lift ? s.weight != null && s.reps != null : reps ? s.reps != null : time ? s.durationSec != null : true);
  const valueOf = (ss: Doc<"sets">[]) =>
    lift ? Math.max(...ss.map((s) => s.weight! * (1 + s.reps! / 30)))
    : reps ? ss.reduce((t, s) => t + s.reps!, 0)
    : time ? ss.reduce((t, s) => t + s.durationSec!, 0)
    : ss.length;
  const sessions = new Map<string, Doc<"sets">[]>();
  for (const s of sets.filter(has)) sessions.set(s.workoutId, [...(sessions.get(s.workoutId) ?? []), s]);
  const points = [...sessions.values()].map((ss) => ({ x: Math.min(...ss.map((s) => s.at)), y: Math.round(valueOf(ss)) })).sort((a, b) => a.x - b.x);
  const first = points[0]?.y ?? 0;
  const recent = points.slice(-2).map((p) => p.y);
  const score = points.length > 1 && first > 0 ? Math.round((100 * recent.reduce((a, b) => a + b, 0)) / recent.length / first) : null;
  return { points, score, measure };
}
/** A big number over a small label, for the day's totals. */
const stat = (value: string, label: string): Node =>
  vstack([text(value, { style: "title2", bold: true, mono: true }), text(label, { style: "caption", tone: "secondary" })], { gap: 2, grow: true });
/** The user's midnight, from the UTC offset their phone last sent (convex/conversation.ts). */
async function dayStartFor(b: B): Promise<number> {
  const offsetMs = ((await b.ctx.db.get(b.userId))?.utcOffsetMin ?? 0) * 60_000;
  const local = Date.now() + offsetMs;
  return local - (local % 86_400_000) - offsetMs;
}
function target(it: any) {
  const parts: string[] = [];
  if (it.sets != null && it.reps != null) parts.push(`${clean(it.sets)} × ${clean(it.reps)}`);
  else if (it.sets != null) parts.push(`${clean(it.sets)} sets`);
  else if (it.reps != null) parts.push(`${clean(it.reps)} reps`);
  if (it.weight != null) parts.push(`${clean(it.weight)} ${it.weightUnit ?? ""}`.trim());
  if (it.durationSec != null) parts.push(formatDuration(it.durationSec));
  if (it.distance != null) parts.push(`${clean(it.distance)} ${it.distanceUnit ?? ""}`.trim());
  if (it.restSec != null) parts.push(`rest ${formatDuration(it.restSec)}`);
  return parts.join(" · ");
}
/**
 * A workout's name: its title, else the one exercise done in it, else its focus. The focus is
 * what the coach guessed at the start ("push"); what was actually done says more.
 */
const workoutName = (w: { title?: string; focus?: string }, sets: Array<{ exercise: string }> = []) => {
  if (w.title) return w.title;
  const done = [...new Set(sets.map((s) => s.exercise))];
  if (done.length === 1) return done[0];
  return w.focus ? w.focus[0].toUpperCase() + w.focus.slice(1) : "Workout";
};
const capitalized = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());

/** Sets in the order done, grouped by exercise. */
function grouped<T extends { exercise: string; at: number }>(sets: T[]): Array<[string, T[]]> {
  const map = new Map<string, T[]>();
  for (const s of [...sets].sort((a, b) => a.at - b.at)) map.set(s.exercise, [...(map.get(s.exercise) ?? []), s]);
  return [...map.entries()];
}

// MARK: What's happening now (Coach and Today)

/** How long an exercise named in the conversation stays on screen with nothing running. */
const TALKED_ABOUT_MS = 10 * 60_000;

/**
 * The exercise the conversation is on when no routine step, timer or stopwatch names one: the
 * library exercise named in the latest of the last few lines that names any ("Get into child's
 * pose"). The coach coached child's pose by talk alone, and the screens showed "Ready when you are".
 */
async function talkedAbout(ctx: QueryCtx, userId: Doc<"users">["_id"], lines: Doc<"messages">[]): Promise<string | null> {
  const recent = lines.filter((m) => Date.now() - m.at < TALKED_ABOUT_MS && !m.ack);
  if (!recent.length) return null;
  const flat = (s: string) => ` ${s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
  const names = (await allExercises(ctx, userId))
    .flatMap((e) => [e.name, ...e.aliases].map((a) => ({ name: e.name, words: flat(a) })))
    .filter((n) => n.words.trim().length > 2)
    // "Side plank" before "plank".
    .sort((a, b) => b.words.length - a.words.length);
  for (const m of recent) {
    const said = flat(m.text);
    const hit = names.find((n) => said.includes(n.words));
    if (hit) return hit.name;
  }
  return null;
}

/** A saved picture's address, for the watch. Null until the phone has asked for one (images.ts). */
async function savedPicture(ctx: QueryCtx, name: string): Promise<string | null> {
  const row = await ctx.db.query("exerciseImages").withIndex("by_key", (q) => q.eq("key", name.trim().toLowerCase().replace(/\s+/g, " "))).unique();
  return row?.files[0] ? await ctx.storage.getUrl(row.files[0]) : null;
}

type Current = { workout: Doc<"workouts"> | null; routine: Doc<"routines"> | null; sets: Doc<"sets">[]; timers: Doc<"timers">[]; activities: Doc<"activities">[] };
type Run = { _id: string; name: string; status: string; item: number; set: number; stepAt?: number; items: Array<{ exercise: string; sets?: number; label: string }> } | null;

async function now(b: B): Promise<{ current: Current; run: Run; talked: string | null; picture: string | null }> {
  const [current, run, lines] = await Promise.all([
    currentFor(b.ctx, b.userId) as Promise<Current>,
    currentRunFor(b.ctx, b.userId) as Promise<Run>,
    b.ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", b.userId)).order("desc").take(4),
  ]);
  const talked = await talkedAbout(b.ctx, b.userId, lines);
  const item = run && run.item < run.items.length ? run.items[run.item] : null;
  const exercise = item?.exercise ?? current.timers.find((t) => t.exercise)?.exercise ?? current.activities[0]?.exercise ?? talked;
  return { current, run, talked, picture: exercise ? await savedPicture(b.ctx, exercise) : null };
}

/** A countdown, in the style asked for. Hidden 3 seconds after it ends. */
function timerNode(t: Doc<"timers">, style: Extract<Node, { t: "timer" }>["style"], tone: Tone = "accent"): Node {
  return {
    t: "timer",
    id: `timer-${t._id}`,
    startsAt: t.startedAt,
    endsAt: t.endsAt,
    durationSec: t.durationSec,
    ...(t.perSideSec ? { perSideSec: t.perSideSec } : {}),
    label: t.label,
    ...(t.exercise ? { exercise: t.exercise } : {}),
    style,
    tone,
    showUntil: t.endsAt + 3000,
  };
}

/** The running routine: the step on now with its clock, the buttons that steer it, the steps folded away. */
function routineCard(run: NonNullable<Run>, stepTimer: Doc<"timers"> | undefined, style: Display["timerStyle"]): Node {
  const i = run.item;
  const item = run.items[i];
  const subtitle = (() => {
    switch (run.status) {
      case "preparing": return `${run.name} · starting…`;
      case "paused": return `${run.name} · paused`;
      case "waiting": return "Say “done” when you finish";
      default: {
        const parts = [`Step ${Math.min(i + 1, run.items.length)} of ${run.items.length}`];
        if (item?.sets && item.sets > 1) parts.push(`set ${run.set + 1} of ${item.sets}`);
        if (i + 1 < run.items.length) parts.push(`Next: ${run.items[i + 1].exercise}`);
        return parts.join(" · ");
      }
    }
  })();
  const head: Node = hstack(
    [
      item ? { t: "picture", exercise: item.exercise, size: 52, thumb: true } : { t: "icon", name: "list.bullet", tone: "accent", size: 52 },
      vstack([text(item?.label ?? run.name, { style: "subheadline", bold: true, lines: 2 }), text(subtitle, { style: "caption", tone: "secondary", lines: 1 })], { gap: 2, grow: true }),
      ...(stepTimer && style === "row" ? [timerNode(stepTimer, "digits")] : []),
    ],
    { gap: 12 },
  );
  const big = stepTimer && style !== "row" ? [timerNode(stepTimer, style === "ring" ? "ring" : "giant")] : [];
  const buttons: Node[] = [];
  if (run.status === "waiting") buttons.push(button("Done", press("next", i), { style: "primary", size: "small" }));
  if (run.status === "running") buttons.push(button("Pause", press("pause", i), { style: "secondary", size: "small" }));
  if (run.status === "paused") buttons.push(button("Resume", press("resume", i), { style: "primary", size: "small" }));
  if (run.status !== "preparing") buttons.push(button("Skip", press("skip", i), { style: "secondary", size: "small" }));
  buttons.push(button("Stop", press("stop", i), { style: "secondary", size: "small" }));
  const steps: Node = {
    t: "disclosure",
    label: `${run.items.length} steps`,
    children: run.items.map((it, k) =>
      hstack(
        [
          { t: "badge", text: k < i ? "✓" : String(k + 1), tone: k < i ? "green" : k === i ? "accent" : "gray" },
          text(it.label, { style: "footnote", bold: k === i, strike: k < i, tone: k === i ? "primary" : "secondary", lines: 1 }),
        ],
        { gap: 10 },
      ),
    ),
  };
  return card([head, ...big, hstack([...buttons, spacer()], { gap: 8 }), steps], { id: `run-${run._id}`, gap: 10 });
}

/** The strip at the top of Coach and Today: the routine, then other timers and stopwatches. */
function activeStrip({ current, run }: { current: Current; run: Run }, display: Display, compact = false): Node[] {
  const step = run && run.item < run.items.length ? run.items[run.item].exercise.toLowerCase() : null;
  const stepTimer = step ? current.timers.find((t) => t.exercise?.toLowerCase() === step) : undefined;
  const style = compact ? "row" : display.timerStyle;
  const out: Node[] = [];
  if (run) out.push(routineCard(run, stepTimer, style));
  for (const t of current.timers) {
    if (t._id === stepTimer?._id) continue;
    out.push(
      card(
        [
          timerNode(t, style === "row" ? "row" : style === "ring" ? "ring" : "giant"),
          button("+15s", { kind: "mutation", name: "training:extendTimer", args: { timerId: t._id, seconds: 15 } }, { style: "chip" }),
          button("", { kind: "mutation", name: "training:cancelTimer", args: { timerId: t._id } }, { icon: "stop.circle.fill", style: "plain", tone: "secondary" }),
        ],
        { dir: "h", gap: 8, id: `tcard-${t._id}`, showUntil: t.endsAt + 3000 },
      ),
    );
  }
  for (const a of current.activities) {
    out.push(
      card(
        [
          { t: "stopwatch", startedAt: a.startedAt, label: a.exercise, exercise: a.exercise, style: "row", tone: "blue" },
          button("", { kind: "mutation", name: "training:finishActivity", args: { activityId: a._id } }, { icon: "stop.circle.fill", style: "plain", tone: "secondary" }),
        ],
        { dir: "h", gap: 8, id: `act-${a._id}` },
      ),
    );
  }
  return out;
}

/** A timed exercise across the room: the clock as big as it gets, and the routine's buttons. */
function timerCover({ current, run }: { current: Current; run: Run }, context: Context): Screen["cover"] {
  const t = current.timers.find((x) => x.exercise);
  if (!t) return undefined;
  const i = run?.item ?? 0;
  return {
    key: `timer-${t._id}`,
    root: vstack(
      [
        hstack([spacer(), button("", { kind: "local", name: "dismissCover" }, { icon: "xmark.circle.fill", style: "plain", tone: "secondary", size: "large" })]),
        ...(context.camera ? [{ t: "slot", name: "camera", grow: true } as Node] : [{ t: "picture", exercise: t.exercise!, size: 220 } as Node]),
        timerNode(t, "giant"),
        ...(run ? [hstack([spacer(), button("Pause", press("pause", i)), button("Skip", press("skip", i)), button("Stop", press("stop", i)), spacer()], { gap: 12 })] : []),
        { t: "slot", name: "mic" },
      ],
      { gap: 16, pad: 16, align: "center" },
    ),
  };
}

/**
 * Across the room, the order that matters: which exercise, the clock, what the phone heard
 * (to catch a mishearing), and last, small, what the coach is saying (it's heard anyway).
 */
function farPanel({ current, run, talked, picture }: { current: Current; run: Run; talked: string | null; picture: string | null }, o: { watch?: boolean } = {}): Node[] {
  const item = run && run.item < run.items.length ? run.items[run.item] : null;
  const step = item?.exercise.toLowerCase();
  const timer = current.timers.find((t) => step && t.exercise?.toLowerCase() === step) ?? current.timers[0];
  const watch = current.activities[0];
  const exercise = item?.exercise ?? timer?.exercise ?? watch?.exercise ?? (timer ? null : talked);
  const title = exercise ?? timer?.label ?? "Ready when you are";
  const where = run && item
    ? [
        run.status === "waiting" ? "Say “done” when you finish" : null,
        item.sets && item.sets > 1 ? `Set ${run.set + 1} of ${item.sets}` : null,
        run.status === "paused" ? "Paused" : null,
        run.item + 1 < run.items.length ? `Next: ${run.items[run.item + 1].exercise}` : null,
      ].filter(Boolean).join(" · ")
    : "";
  const heading = text(title, { style: o.watch ? "headline" : "largeTitle", bold: true, lines: 2 });
  const pic: Node | null = exercise ? { t: "picture", exercise, size: o.watch ? 64 : 110, thumb: true, ...(picture ? { url: picture } : {}) } : null;
  const out: Node[] = [pic ? hstack([pic, heading], { gap: 10 }) : heading];
  if (where) out.push(text(where, { style: o.watch ? "caption" : "title2", tone: "secondary", lines: 2 }));
  // The clock takes the space left over, so it's as big as the screen allows.
  if (timer) out.push({ ...timerNode(timer, "giant"), grow: true });
  else if (watch) out.push({ t: "stopwatch", startedAt: watch.startedAt, label: watch.exercise, style: "giant", tone: "blue", grow: true });
  else if (run?.status === "waiting" && run.stepAt) out.push({ t: "stopwatch", startedAt: run.stepAt, label: "", style: "giant", tone: "blue", grow: true });
  else out.push(spacer());
  if (!o.watch) out.push({ t: "slot", name: "heard" }, { t: "slot", name: "coachSaid" });
  const buttons: Node[] = [];
  if (run) {
    const i = run.item;
    if (run.status === "waiting") buttons.push(button("Done", press("next", i), { style: "primary" }));
    if (run.status === "running") buttons.push(button("Pause", press("pause", i)));
    if (run.status === "paused") buttons.push(button("Resume", press("resume", i), { style: "primary" }));
    buttons.push(button("Skip", press("skip", i)), button("Stop", press("stop", i)));
  }
  if (!o.watch) buttons.push(spacer(), button("", { kind: "local", name: "camera" }, { icon: "video.slash", style: "plain" }));
  out.push(hstack(buttons, { gap: 10 }));
  return out;
}

// MARK: Screens

const SCREENS: Record<string, (b: B, args: any) => Promise<Omit<Screen, "state">>> = {
  /** The conversation, with what's happening now above it and the mic below. */
  async coach(b) {
    const n = await now(b);
    const camera = !!b.context.camera;
    const strip = activeStrip(n, b.display, camera);
    const middle: Node[] = camera
      ? [{ t: "slot", name: "camera", grow: true }, ...(b.display.transcriptWithCamera ? [{ t: "slot", name: "transcript", grow: true } as Node] : [])]
      : [{ t: "slot", name: "transcript", grow: true }];
    const toolbar = [button("", { kind: "local", name: "settings" }, { icon: "gearshape", style: "plain" })];
    const cover = b.display.fullScreenTimers ? { cover: timerCover(n, b.context) } : {};
    // The camera on means the phone is across the room: big type for what matters from there.
    if (camera) {
      const panel = vstack([...farPanel(n), { t: "slot", name: "mic" }], { gap: 10, pad: 12, grow: true });
      return {
        title: "Coach",
        bare: true,
        root: b.context.landscape
          ? hstack([{ t: "slot", name: "camera", grow: true }, panel], { gap: 0 })
          : vstack([{ t: "slot", name: "camera", grow: true }, panel], { gap: 0 }),
        ...cover,
      };
    }
    // Sideways: the conversation on the left, what's running and the mic on the right.
    if (b.context.landscape) {
      return {
        title: "Coach",
        toolbar,
        root: hstack(
          [
            vstack(middle, { grow: true, gap: 0 }),
            vstack(
              [
                { t: "scroll", gap: 8, children: [...strip, ...(b.context.xray ? [{ t: "slot", name: "timerWorkflow" } as Node] : []), { t: "slot", name: "heartRateAsk" }], grow: true },
                { t: "slot", name: "error" },
                { t: "slot", name: "sensors" },
                { t: "slot", name: "mic" },
              ],
              { width: 340, gap: 0 },
            ),
          ],
          { gap: 0 },
        ),
        ...cover,
      };
    }
    return {
      title: "Coach",
      toolbar,
      root: vstack(
        [
          ...(strip.length ? [vstack(strip, { gap: 8, pad: 12 })] : []),
          ...(b.context.xray ? [{ t: "slot", name: "timerWorkflow" } as Node] : []),
          { t: "slot", name: "heartRateAsk" },
          ...middle,
          { t: "slot", name: "error" },
          { t: "slot", name: "sensors" },
          { t: "slot", name: "mic" },
        ],
        { gap: 0 },
      ),
      ...cover,
    };
  },

  /**
   * The watch (ios/CoachWatch): what to do now, its clock, Done and Skip, and the last thing
   * heard, big enough to read mid-set. The phone relays it; the watch draws text, clocks and
   * buttons, plus its own "heartRate" and "talk" slots.
   */
  async watch(b) {
    const n = await now(b);
    const said = await b.ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", b.userId)).order("desc").take(6);
    const heard = said.find((m) => m.role === "user");
    const panel = farPanel(n, { watch: true });
    return {
      title: "Coach",
      root: vstack(
        [
          ...panel,
          ...(heard ? [text(`“${heard.text}”`, { style: "footnote", tone: "secondary", italic: true, lines: 2 })] : []),
          hstack([{ t: "slot", name: "heartRate" }, spacer(), { t: "slot", name: "talk" }], { gap: 6 }),
        ],
        { gap: 6 },
      ),
    };
  },

  /**
   * Everything done since the user's midnight: the workout running now (its plan and each set),
   * then each workout finished earlier today, one line per exercise. Quick timers at the bottom.
   */
  async today(b) {
    const n = await now(b);
    const c = n.current;
    const dayStart = await dayStartFor(b);
    const finished = (
      await b.ctx.db.query("workouts").withIndex("by_user_started", (q) => q.eq("userId", b.userId).gte("startedAt", dayStart)).take(20)
    ).filter((w) => w._id !== c.workout?._id);
    // A workout left open overnight still counts for the sets done today.
    const ended = (
      await b.ctx.db.query("workouts").withIndex("by_user_started", (q) => q.eq("userId", b.userId).lt("startedAt", dayStart)).order("desc").take(3)
    ).filter((w) => (w.endedAt ?? Date.now()) >= dayStart && w._id !== c.workout?._id);
    const setsOf = async (w: Doc<"workouts">) =>
      (await b.ctx.db.query("sets").withIndex("by_workout", (q) => q.eq("workoutId", w._id).gte("at", dayStart)).take(200));
    // A workout left open overnight counts only for what was done in it today.
    const earlier = (
      await Promise.all([...ended, ...finished].map(async (w) => { const sets = await setsOf(w); return { w: closed(w, sets), sets }; }))
    )
      .filter(({ w, sets }) => sets.length || w.startedAt >= dayStart)
      .sort((x, y) => y.w.startedAt - x.w.startedAt);
    const allSets = [...c.sets.filter((s) => s.at >= dayStart), ...earlier.flatMap((e) => e.sets)];
    const activeSec =
      earlier.reduce((t, { w, sets }) => t + spentSec(w, sets, Math.max(w.startedAt, dayStart)), 0) +
      (c.workout ? spentSec({ ...c.workout, endedAt: undefined }, c.sets.filter((s) => s.at >= dayStart), Math.max(c.workout.startedAt, dayStart)) : 0);

    const sections: Section[] = [];
    if (allSets.length || c.workout) {
      const exercises = new Set(allSets.map((s) => s.exercise.toLowerCase())).size;
      sections.push({
        rows: [
          row(
            hstack(
              [
                stat(String(allSets.length), allSets.length === 1 ? "set" : "sets"),
                stat(String(exercises), exercises === 1 ? "exercise" : "exercises"),
                stat(minutes(activeSec), "working out"),
              ],
              { gap: 8 },
            ),
          ),
        ],
      });
    }
    if (c.workout) {
      const w = c.workout;
      sections.push({
        title: "Now",
        rows: [
          row(
            leftRight(
              vstack([text(workoutName(w, c.sets), { style: "title2", bold: true }), { t: "stopwatch", startedAt: w.startedAt, label: "Started", style: "digits", tone: "secondary" }], { gap: 2 }),
              text(c.sets.length ? `${c.sets.length} ${c.sets.length === 1 ? "set" : "sets"}` : "No sets yet", { style: "headline", tone: c.sets.length ? "accent" : "secondary" }),
            ),
          ),
        ],
      });
      if (c.routine) {
        sections.push({
          title: `Plan: ${c.routine.name}`,
          rows: c.routine.items.map((it, k) => {
            const done = c.sets.filter((s) => s.exercise.toLowerCase() === it.exercise.toLowerCase()).length;
            const want = it.sets ?? 1;
            return row(
              hstack(
                [
                  { t: "icon", name: done >= want ? "checkmark.circle.fill" : "circle", tone: done >= want ? "green" : "secondary" },
                  vstack([text(it.exercise), text(target(it), { style: "caption", tone: "secondary" })], { gap: 2, grow: true }),
                  text(`${done}/${want}`, { mono: true, tone: "secondary" }),
                ],
                { gap: 10 },
              ),
              { id: `plan-${k}` },
            );
          }),
        });
      }
      for (const [name, sets] of grouped(c.sets)) {
        sections.push({
          id: `ex-${name}`,
          title: name,
          rows: sets.map((s, k) =>
            row(leftRight(text(`Set ${k + 1}`, { tone: "secondary" }), text(setSummary(s), { mono: true })), {
              id: s._id,
              swipe: [{ label: "Delete", destructive: true, action: { kind: "mutation", name: "training:deleteSet", args: { setId: s._id } } }],
            }),
          ),
        });
      }
      sections.push({
        rows: [
          row(button("Finish workout", { kind: "mutation", name: "training:finishWorkout" }, { style: "destructive", confirm: { title: "Finish this workout?", button: "Finish and save to Health" } })),
        ],
      });
    }
    earlier.forEach(({ w, sets }) => {
      const length = minutes(spentSec(w, sets, Math.max(w.startedAt, dayStart)));
      sections.push({
        id: `done-${w._id}`,
        title: `${workoutName(w, sets)} · ${length}`,
        rows: [
          ...(sets.length
            ? grouped(sets).map(([name, ss]) => row(leftRight(text(name), text(setsLine(ss), { mono: true, tone: "secondary" })), { id: `${w._id}-${name}` }))
            : [row(text("No sets", { tone: "secondary" }))]),
          row(text("Details", { tone: "accent" }), { id: `${w._id}-open`, tap: { kind: "open", screen: "workout", args: { workoutId: w._id }, title: workoutName(w, sets) } }),
        ],
      });
    });
    if (!c.workout && !earlier.length) {
      sections.push({
        rows: [
          row(
            vstack([text("Nothing yet today", { style: "headline" }), text("Tell the coach what you're doing (\"I'm doing legs today\"), or log a set below.", { tone: "secondary" })], { gap: 8, pad: 6 }),
          ),
        ],
      });
    }
    sections.push({
      title: "Quick timers",
      rows: [
        row(
          hstack(
            [30, 60, 90, 120, 180].map((s) => button(formatDuration(s), { kind: "mutation", name: "training:startTimer", args: { label: "Rest", durationSec: s } }, { style: "secondary", grow: true })),
            { gap: 6 },
          ),
        ),
      ],
    });
    const strip = activeStrip(n, b.display, true);
    return {
      title: "Today",
      toolbar: [button("", { kind: "local", name: "addSet" }, { icon: "plus", style: "plain" })],
      root: vstack([...(strip.length ? [vstack(strip, { gap: 8, pad: 12 })] : []), { t: "list", sections, grow: true }]),
    };
  },

  /** Workouts, exercises and body weight, one at a time. */
  async history(b) {
    const tab = String(b.state.tab ?? "workouts");
    const picker: Node = {
      t: "picker",
      key: "tab",
      value: tab,
      options: [
        { value: "workouts", label: "Workouts" },
        { value: "exercises", label: "Exercises" },
        { value: "weight", label: "Body weight" },
      ],
      pad: 12,
    };
    let sections: Section[];
    let header: Row[] = [];
    if (tab === "weight") sections = await weightSections(b);
    else {
      const workouts = (await historyFor(b.ctx, b.userId, 100)) as Array<Doc<"workouts"> & { sets: Doc<"sets">[] }>;
      if (tab === "exercises") {
        // Each exercise: when it was last done, what that was, its trend and score.
        const by = new Map<string, Doc<"sets">[]>();
        for (const s of workouts.flatMap((w) => w.sets)) by.set(s.exercise, [...(by.get(s.exercise) ?? []), s]);
        const all = [...by.entries()]
          .map(([name, sets]) => ({ name, sets: sets.sort((x, y) => x.at - y.at), last: Math.max(...sets.map((s) => s.at)) }))
          .map((e) => ({ ...e, trend: trendOf(e.sets) }))
          .sort((x, y) => y.last - x.last);
        const scored = all.filter((e) => e.trend.score !== null).map((e) => e.trend.score!).sort((x, y) => x - y);
        if (scored.length) {
          const overall = scored[Math.floor(scored.length / 2)];
          header = [
            row(
              hstack(
                [
                  stat(String(overall), "overall score"),
                  stat(String(scored.filter((x) => x > 100).length), "improving"),
                  stat(String(scored.filter((x) => x < 100).length), "slipping"),
                ],
                { gap: 8 },
              ),
            ),
            row(text("Each score compares your last two sessions of an exercise to your first. 100 is where you started.", { style: "caption", tone: "secondary" })),
          ];
        }
        const rows = all.map(({ name, sets, last, trend }) => {
          const lastWorkout = sets[sets.length - 1].workoutId;
          const lastDay = sets.filter((s) => s.workoutId === lastWorkout);
          const tone: Tone = trend.score === null ? "secondary" : trend.score > 100 ? "green" : trend.score < 100 ? "yellow" : "secondary";
          return row(
            vstack(
              [
                leftRight(text(name, { style: "headline" }), { t: "text", text: "", style: "caption", tone: "secondary", ...dateText(last, false) } as Node),
                hstack(
                  [
                    vstack(
                      [
                        text(`Last: ${setsLine(lastDay)}`, { style: "subheadline", tone: "secondary" }),
                        text(trend.score === null ? "One session so far" : `Score ${trend.score} · ${trend.measure}`, { style: "subheadline", tone, bold: trend.score !== null }),
                      ],
                      { gap: 3, grow: true },
                    ),
                    ...(trend.points.length > 1
                      ? [vstack([{ t: "chart", points: trend.points, xIsDate: true, includesZero: false, height: 36, tone, spark: true } as Node], { width: 96 })]
                      : []),
                  ],
                  { gap: 10 },
                ),
              ],
              { gap: 3 },
            ),
            { id: name, tap: { kind: "open", screen: "exercise", args: { exercise: name }, title: name } },
          );
        });
        sections = [...(header.length ? [{ rows: header }] : []), { rows: rows.length ? rows : [row(text("Exercises you log show up here.", { tone: "secondary" }))] }];
      } else {
        const open = (await currentFor(b.ctx, b.userId)).workout?._id;
        const rows = workouts.map((w0) => {
          const w = w0._id === open ? w0 : { ...closed(w0, w0.sets), sets: w0.sets };
          const length = w.endedAt ? minutes(spentSec(w, w.sets)) : "in progress";
          const byExercise = grouped(w.sets);
          const lines = byExercise.slice(0, 5).map(([name, ss]) => leftRight(text(name, { style: "subheadline" }), text(setsLine(ss), { style: "subheadline", tone: "secondary", mono: true })));
          return row(
            vstack(
              [
                hstack([text(workoutName(w, w.sets), { style: "headline" }), spacer(), ...(w.healthKitId ? [{ t: "icon", name: "heart.fill", tone: "pink", size: 12 } as Node] : [])]),
                hstack([{ t: "text", text: "", style: "caption", tone: "secondary", ...dateText(w.startedAt) } as Node, text(` · ${length} · ${w.sets.length} ${w.sets.length === 1 ? "set" : "sets"}`, { style: "caption", tone: "secondary" })], { gap: 0 }),
                ...(lines.length ? lines : [text("No sets", { style: "subheadline", tone: "secondary" })]),
                ...(byExercise.length > 5 ? [text(`and ${byExercise.length - 5} more`, { style: "caption", tone: "secondary" })] : []),
              ],
              { gap: 4 },
            ),
            { id: w._id, tap: { kind: "open", screen: "workout", args: { workoutId: w._id }, title: workoutName(w, w.sets) } },
          );
        });
        sections = [{ rows: rows.length ? rows : [row(text("Workouts you log show up here.", { tone: "secondary" }))] }];
      }
    }
    return { title: "History", root: vstack([picker, { t: "list", sections, grow: true }]) };
  },

  async workout(b, { workoutId }) {
    const workouts = (await historyFor(b.ctx, b.userId, 100)) as Array<Doc<"workouts"> & { sets: Doc<"sets">[] }>;
    const w = workouts.find((x) => x._id === workoutId);
    if (!w) return { title: "Workout", root: text("That workout is gone.", { tone: "secondary", pad: 16 }) };
    const info: Row[] = [];
    if (w.summary) info.push(row(text(w.summary)));
    info.push(row({ t: "labeled", label: "Started", value: "", ...dateLabel(w.startedAt) }));
    if (w.endedAt) info.push(row({ t: "labeled", label: "Duration", value: formatDuration((w.endedAt - w.startedAt) / 1000) }));
    info.push(row({ t: "labeled", label: "Apple Health", value: w.healthKitId ? "Saved" : "Not saved yet" }));
    return {
      title: workoutName(w, w.sets),
      root: {
        t: "list",
        sections: [
          { rows: info },
          ...grouped(w.sets).map(([name, sets]) => ({ title: name, rows: sets.map((s, k) => row(leftRight(text(`Set ${k + 1}`, { tone: "secondary" }), text(setSummary(s), { mono: true })), { id: s._id })) })),
        ],
      },
    };
  },

  /** One exercise over time: a chart of the measure picked, bests, every set. */
  async exercise(b, { exercise }) {
    const sets = (await exerciseProgressFor(b.ctx, b.userId, exercise)) as Doc<"sets">[];
    const have = {
      weight: sets.some((s) => s.weight != null),
      reps: sets.some((s) => s.reps != null),
      time: sets.some((s) => s.durationSec != null),
      volume: sets.some((s) => s.weight != null && s.reps != null),
    };
    const metrics = (Object.keys(have) as Array<keyof typeof have>).filter((k) => have[k]);
    const available = metrics.length ? metrics : (["reps"] as const);
    const metric = (available as readonly string[]).includes(b.state.metric) ? (b.state.metric as keyof typeof have) : available[0];
    const day = (ms: number) => {
      const d = new Date(ms);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    };
    const byDay = new Map<number, Doc<"sets">[]>();
    for (const s of sets) byDay.set(day(s.at), [...(byDay.get(day(s.at)) ?? []), s]);
    const points = [...byDay.entries()]
      .map(([x, rows]) => ({
        x,
        y:
          metric === "weight" ? Math.max(0, ...rows.map((r) => r.weight ?? 0))
          : metric === "reps" ? Math.max(0, ...rows.map((r) => r.reps ?? 0))
          : metric === "time" ? Math.max(0, ...rows.map((r) => r.durationSec ?? 0))
          : rows.reduce((t, r) => t + (r.weight ?? 0) * (r.reps ?? 0), 0),
      }))
      .sort((a, b2) => a.x - b2.x);
    const caption = { weight: "Heaviest set each day", reps: "Most reps in a set each day", time: "Longest set each day, in seconds", volume: "Total weight × reps each day" }[metric];
    const best = (f: (s: Doc<"sets">) => number | undefined) => sets.filter((s) => f(s) != null).sort((a, b2) => f(b2)! - f(a)!)[0];
    const bests: Row[] = [];
    const heavy = best((s) => s.weight), most = best((s) => s.reps), long = best((s) => s.durationSec);
    if (heavy) bests.push(row({ t: "labeled", label: "Heaviest", value: setSummary(heavy) }));
    if (most) bests.push(row({ t: "labeled", label: "Most reps", value: setSummary(most) }));
    if (long) bests.push(row({ t: "labeled", label: "Longest", value: setSummary(long) }));
    const label = { weight: "Weight", reps: "Reps", time: "Time", volume: "Volume" };
    return {
      title: exercise,
      root: {
        t: "list",
        sections: [
          {
            rows: [
              row({ t: "picker", key: "metric", value: metric, options: available.map((m) => ({ value: m, label: label[m] })) }),
              row({ t: "chart", points, xIsDate: true, includesZero: true, height: 220, tone: "accent", caption }),
            ],
          },
          ...(bests.length ? [{ title: "Bests", rows: bests }] : []),
          { title: "All sets", rows: [...sets].reverse().map((s) => row(leftRight({ t: "text", text: "", tone: "secondary", ...dateText(s.at, false) }, text(setSummary(s), { mono: true })), { id: s._id })) },
        ],
      },
    };
  },

  /** Routines and every exercise, searchable. */
  async library(b) {
    const q = String(b.state.q ?? "").trim().toLowerCase();
    const [exercises, routines] = (await Promise.all([exercisesFor(b.ctx, b.userId), routinesFor(b.ctx, b.userId)])) as [Doc<"exercises">[], Doc<"routines">[]];
    const shown = q ? exercises.filter((e) => e.name.toLowerCase().includes(q) || e.muscles.some((m) => m.toLowerCase().includes(q))) : exercises;
    const order = ["core", "legs", "push", "pull", "full body", "cardio", "mobility"];
    const present = new Set(shown.map((e) => e.category));
    const cats = [...order.filter((c) => present.has(c)), ...[...present].filter((c) => !order.includes(c)).sort()];
    const sections: Section[] = [
      {
        title: "Routines",
        rows: routines.length
          ? routines.map((r) =>
              row(vstack([text(r.name, { style: "headline" }), text(r.items.map((i) => i.exercise).join(", "), { style: "caption", tone: "secondary", lines: 2 })], { gap: 2 }), {
                id: r._id,
                tap: { kind: "open", screen: "routine", args: { routineId: r._id }, title: r.name },
              }),
            )
          : [row(text("Ask the coach to plan a day and save it, e.g. “Make me a 20 minute core routine and save it.”", { style: "callout", tone: "secondary" }))],
      },
      ...cats.map((c) => ({
        id: `cat-${c}`,
        title: capitalized(c),
        rows: shown
          .filter((e) => e.category === c)
          .map((e) => row(leftRight(text(e.name), text(e.measure, { style: "caption", tone: "secondary" })), { id: e._id, tap: { kind: "open", screen: "libraryExercise", args: { exerciseId: e._id }, title: e.name } })),
      })),
    ];
    return { title: "Library", root: { t: "list", sections, searchKey: "q", searchValue: String(b.state.q ?? "") } };
  },

  async libraryExercise(b, { exerciseId }) {
    const exercises = (await exercisesFor(b.ctx, b.userId)) as Doc<"exercises">[];
    const e = exercises.find((x) => x._id === exerciseId);
    if (!e) return { title: "Exercise", root: text("That exercise is gone.", { tone: "secondary", pad: 16 }) };
    const facts: Row[] = [row({ t: "labeled", label: "Works", value: e.muscles.join(", ") })];
    if (e.equipment) facts.push(row({ t: "labeled", label: "Equipment", value: e.equipment }));
    facts.push(row({ t: "labeled", label: "Measured in", value: e.measure }));
    return {
      title: e.name,
      root: {
        t: "list",
        sections: [
          { rows: [row({ t: "picture", exercise: e.name, size: 200 })] },
          { title: "How to", rows: [row(text(e.howTo))] },
          { title: "Cues", rows: e.cues.map((c, k) => row(hstack([{ t: "icon", name: "checkmark", tone: "accent" }, text(c)], { gap: 8 }), { id: `cue-${k}` })) },
          { rows: facts },
          {
            rows: [
              row(button("Read it to me", { kind: "speak", text: `${e.name}. ${e.howTo} ${e.cues.join(". ")}.` }, { style: "plain", tone: "accent" })),
              row(text("Progress", { tone: "accent" }), { tap: { kind: "open", screen: "exercise", args: { exercise: e.name }, title: e.name } }),
            ],
          },
        ],
      },
    };
  },

  async routine(b, { routineId }) {
    const routines = (await routinesFor(b.ctx, b.userId)) as Doc<"routines">[];
    const r = routines.find((x) => x._id === routineId);
    if (!r) return { title: "Routine", root: text("That routine is gone.", { tone: "secondary", pad: 16 }) };
    return {
      title: r.name,
      root: {
        t: "list",
        sections: [
          ...(r.focus ? [{ rows: [row({ t: "labeled", label: "Focus", value: capitalized(r.focus) })] }] : []),
          {
            title: "Exercises",
            rows: r.items.map((i, k) =>
              row(hstack([{ t: "picture", exercise: i.exercise, size: 40, thumb: true }, vstack([text(i.exercise), ...(target(i) ? [text(target(i), { style: "caption", tone: "secondary" })] : [])], { gap: 2 })], { gap: 10 }), { id: `item-${k}` }),
            ),
          },
          { rows: [row(button("Start this routine", { kind: "say", text: `Start my ${r.name} routine.` }, { style: "plain", tone: "accent" }))] },
        ],
      },
    };
  },
};

async function weightSections(b: B): Promise<Section[]> {
  const weights = (await bodyWeightsFor(b.ctx, b.userId)) as Doc<"bodyWeights">[];
  const unit = weights[0]?.unit ?? "lb";
  const top: Row[] = [];
  if (weights.length > 1) top.push(row({ t: "chart", points: [...weights].reverse().map((w) => ({ x: w.at, y: w.weight })), xIsDate: true, includesZero: false, height: 220, tone: "accent" }));
  top.push(
    row(
      hstack(
        [
          { t: "input", key: "weight", placeholder: "Today's weight", keyboard: "decimal", grow: true },
          button("Log", { kind: "mutation", name: "training:logBodyWeight", args: { weight: { fromInput: "weight" }, unit } }, { style: "plain", tone: "accent" }),
        ],
        { gap: 8 },
      ),
    ),
  );
  return [
    { rows: top, footer: "Weights from Apple Health show up here, and weights you log are saved to Health." },
    {
      rows: weights.map((w) =>
        row(
          hstack(
            [
              { t: "text", text: "", ...dateText(w.at, false) },
              spacer(),
              text(`${clean(w.weight)} ${w.unit}`, { mono: true }),
              { t: "icon", name: w.source === "health" ? "heart.fill" : "iphone", tone: w.source === "health" ? "pink" : "secondary", size: 12 },
            ],
            { gap: 8 },
          ),
          { id: w._id },
        ),
      ),
    },
  ];
}

/**
 * A date, written on the phone in its own time zone and locale: the server doesn't know either.
 * The text node gets `date` and `time` fields (see the date fields in the apps' renderers).
 */
function dateText(ms: number, time = true): { date: number; dateStyle: DateStyle } {
  return { date: ms, dateStyle: time ? "dateTime" : "date" };
}
const dateLabel = (ms: number) => dateText(ms);
