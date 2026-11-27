// The routine runner: a saved routine played straight through, like a class.
//
// "Start my Morning routine" makes a run. Every line it will say between steps ("First up:
// seated side bend, one minute a side.", "Set two of three.", "Next: cat-cow, ten reps. Say done
// when you finish.") is recorded once, up front, so moving on never waits for a model or for
// speech. Then each step plays by itself: the line, a short lead-in, the start tone, the
// countdown with its cues ("Switch sides." for a per-side hold), the set logged, the next line.
// A step with no time (reps) waits for "done" (said, or the Done button). The coach model only
// handles talk: pause, skip, restart, "make it thirty seconds", form questions.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { speakText } from "./coach";
import { addSets, canonicalName, cancelTimerRow, dropTimerRow, ensureWorkout, startTimerFor } from "./training";
import { requireUserId } from "./users";
import { postAppLine } from "./appLines";

type Item = Doc<"routineRuns">["items"][number];
type Pos = { item: number; set: number };

const ACTIVE = ["preparing", "running", "waiting", "paused"] as const;

const timed = (it: Item) => !!it.durationSec && it.durationSec > 0;
const setsOf = (it: Item) => Math.max(1, Math.round(it.sets ?? 1));

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const num = (n: number) => WORDS[n] ?? String(n);

function spokenDuration(sec: number) {
  const s = Math.round(sec);
  if (s < 60) return `${num(s)} seconds`;
  const m = Math.floor(s / 60), r = s % 60;
  const mins = m === 1 ? "one minute" : `${num(m)} minutes`;
  return r ? `${mins} ${num(r)} seconds` : mins;
}

/** "Threaded needle, ten seconds a side, three sets" */
function phrase(it: Item) {
  const parts = [it.exercise];
  if (timed(it)) parts.push(`${spokenDuration(it.durationSec!)}${it.perSide ? " a side" : ""}`);
  else if (it.reps) parts.push(`${num(it.reps)} reps${it.perSide ? " a side" : ""}`);
  if (setsOf(it) > 1) parts.push(`${num(setsOf(it))} sets`);
  return parts.join(", ");
}

const DONE_HINT = " Say done when you finish.";

function planLines(items: Item[]) {
  const lines: Array<{ key: string; text: string }> = [];
  items.forEach((it, i) => {
    const hint = timed(it) ? "" : DONE_HINT;
    lines.push({ key: `${i}:0`, text: `${i === 0 ? "First up" : "Next"}: ${phrase(it)}.${hint}` });
    for (let s = 1; s < setsOf(it); s++) {
      lines.push({ key: `${i}:${s}`, text: `Set ${num(s + 1)} of ${num(setsOf(it))}.${hint}` });
    }
  });
  lines.push({ key: "end", text: "That's the whole routine. Nice work." });
  return lines;
}

/** Roughly how long a line takes to say, so the countdown starts after it. */
const speechMs = (text: string) => 700 + text.split(/\s+/).length * 330;
const GET_READY_MS = 1500;

async function activeRun(ctx: QueryCtx, userId: Id<"users">) {
  for (const status of ACTIVE) {
    const r = await ctx.db
      .query("routineRuns")
      .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", status))
      .first();
    if (r) return r;
  }
  return null;
}

/** How long until the coach finishes what it's saying now (apps queue speech, never overlap). */
async function talkingFor(ctx: QueryCtx, userId: Id<"users">, now: number) {
  const recent = await ctx.db
    .query("messages")
    .withIndex("by_user_at", (q) => q.eq("userId", userId).gt("at", now - 15_000))
    .collect();
  let busyUntil = now;
  for (const m of recent) if (m.role === "coach" && !m.ack) busyUntil = Math.max(busyUntil, m.at + speechMs(m.text));
  return busyUntil - now;
}

/** Post a line. Returns how long until it has been said: after anything still being said. */
async function say(ctx: MutationCtx, run: Doc<"routineRuns">, key: string) {
  const line = run.lines.find((l) => l.key === key);
  if (!line) return 0;
  const now = Date.now();
  const before = await talkingFor(ctx, run.userId, now);
  await postAppLine(ctx, run.userId, { text: line.text, ...(line.url ? { audioUrl: line.url } : {}) });
  return before + speechMs(line.text);
}

async function stopCurrentTimer(ctx: MutationCtx, run: Doc<"routineRuns">, log: boolean) {
  const t = run.timerId ? await ctx.db.get(run.timerId) : null;
  if (t?.status === "running") await (log ? cancelTimerRow(ctx, t) : dropTimerRow(ctx, t));
}

const lineKey = (run: Doc<"routineRuns">, pos: Pos) => (run.items[pos.item] ? `${pos.item}:${pos.set}` : "end");
const lineText = (run: Doc<"routineRuns">, pos: Pos) => run.lines.find((l) => l.key === lineKey(run, pos))?.text ?? "";

/**
 * Play a step: say its line (unless `quiet`), then start its countdown after the line and a
 * short lead-in, or wait for "done" if it has no time. `startsAt` starts the countdown at a
 * given moment instead (the moment they said "starting").
 *
 * `turnId`: something the user said moved the routine here. The coach is about to reply, so
 * the step waits for that reply (`release`): one voice at a time, and the reply can carry the
 * announcement itself.
 */
async function playStep(
  ctx: MutationCtx,
  run: Doc<"routineRuns">,
  pos: Pos,
  opts: { quiet?: boolean; startsAt?: number; turnId?: Id<"turns">; now?: boolean } = {},
) {
  const it = run.items[pos.item];
  if (opts.turnId && !opts.quiet) {
    const turn = await ctx.db.get(opts.turnId);
    if (turn && turn.status === "running" && !turn.replied) {
      await ctx.db.patch(run._id, { ...pos, status: it ? (timed(it) ? "running" : "waiting") : "done", timerId: undefined, heldFor: opts.turnId, ...(opts.now ? { startNow: true } : {}) });
      await ctx.scheduler.runAfter(300, internal.routineRun.release, { runId: run._id, turnId: opts.turnId, since: Date.now() });
      return;
    }
  }
  if (!it) {
    await ctx.db.patch(run._id, { status: "done", timerId: undefined, heldFor: undefined });
    if (!opts.quiet) await say(ctx, run, "end");
    return;
  }
  // Quiet: someone else is saying it, so start after whatever is being said.
  const spoken = opts.quiet ? await talkingFor(ctx, run.userId, Date.now()) : await say(ctx, run, lineKey(run, pos));
  if (!timed(it)) {
    await ctx.db.patch(run._id, { ...pos, status: "waiting", timerId: undefined, heldFor: undefined, startNow: undefined, stepAt: Date.now(), holding: undefined });
    return;
  }
  // The rest between sets comes only when the routine moves on by itself. A set they asked for
  // ("let me do set two again", "restart") starts as soon as its line is said.
  const rest = pos.set > 0 && !opts.now && !run.startNow ? restMs(it) : 0;
  const startsAt = opts.startsAt ?? Date.now() + Math.max(spoken + GET_READY_MS, rest);
  const perSide = it.perSide ? it.durationSec! : undefined;
  const timerId = await startTimerFor(
    ctx,
    run.userId,
    it.exercise,
    perSide ? perSide * 2 : it.durationSec!,
    it.exercise,
    false,
    perSide,
    { startsAt, runId: run._id },
  );
  await ctx.db.patch(run._id, { ...pos, status: "running", timerId, heldFor: undefined, startNow: undefined, holding: undefined });
}

/** The turn that moved the routine has replied (or given up): play the step it moved to. */
export const release = internalMutation({
  args: { runId: v.id("routineRuns"), turnId: v.id("turns"), since: v.number() },
  returns: v.null(),
  handler: async (ctx, { runId, turnId, since }) => {
    const run = await ctx.db.get(runId);
    if (!run || run.heldFor !== turnId) return null; // something else moved it since
    const turn = await ctx.db.get(turnId);
    if (turn && turn.status === "running" && !turn.replied && Date.now() - since < 20_000) {
      await ctx.scheduler.runAfter(300, internal.routineRun.release, { runId, turnId, since });
      return null;
    }
    // The reply said the step's line if a tool gave it the line; otherwise the routine says it now.
    // A reply already said with its tool calls didn't carry the step's line (turns.ts, state).
    await playStep(ctx, run, run, { quiet: !!turn?.routineLine && !turn.spokeWithTools });
    return null;
  },
});

/** A break the routine was paused for (a rest they asked for) ended: carry on with the set. */
export const breakEnded = internalMutation({
  args: { runId: v.id("routineRuns") },
  returns: v.null(),
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (run?.status === "paused") await playStep(ctx, run, run);
    return null;
  },
});

/**
 * Rest before the next set of the same exercise: the step's own rest, or else about as long as
 * the set itself, between 15 seconds and a minute. Without it a 75-second plank followed
 * the last one with no break.
 */
function restMs(it: Item) {
  if (it.restSec !== undefined) return it.restSec * 1000;
  const work = timed(it) ? it.durationSec! * (it.perSide ? 2 : 1) : 30;
  return Math.min(60, Math.max(15, work)) * 1000;
}

function nextPos(run: Doc<"routineRuns">, pos: Pos): Pos {
  const it = run.items[pos.item];
  return it && pos.set + 1 < setsOf(it) ? { item: pos.item, set: pos.set + 1 } : { item: pos.item + 1, set: 0 };
}

/** What the user said they did on a step (`routine next`), per side when the step is per side. */
export type Did = { durationSec?: number; reps?: number };

/** Log a set of `it` as the user described it: one set per side for a per-side step. */
async function logDid(ctx: MutationCtx, run: Doc<"routineRuns">, it: Item, did: Did) {
  const fields = {
    exercise: it.exercise,
    ...(did.durationSec ? { durationSec: did.durationSec } : {}),
    ...(did.reps ? { reps: did.reps } : !did.durationSec && it.reps ? { reps: it.reps } : {}),
    ...(it.weight ? { weight: it.weight, weightUnit: it.weightUnit } : {}),
  };
  if (!it.perSide) return void (await addSets(ctx, run.userId, fields));
  await addSets(ctx, run.userId, { ...fields, side: "left" });
  await addSets(ctx, run.userId, { ...fields, side: "right" });
}

/** The routine's sets logged since `since`, changed to what they said they did. Returns how many. */
async function correctLoggedSince(ctx: MutationCtx, run: Doc<"routineRuns">, since: number, did: Did) {
  const rows = await ctx.db.query("sets").withIndex("by_user_at", (q) => q.eq("userId", run.userId).gte("at", since)).collect();
  const names = new Set(run.items.map((i) => i.exercise));
  const mine = rows.filter((r) => names.has(r.exercise));
  for (const r of mine) await ctx.db.patch(r._id, { ...(did.durationSec ? { durationSec: did.durationSec } : {}), ...(did.reps ? { reps: did.reps } : {}) });
  return mine.length;
}

/** Log a step with no countdown (reps) as done. */
async function logUntimed(ctx: MutationCtx, run: Doc<"routineRuns">) {
  const it = run.items[run.item];
  if (!it) return;
  const held = run.holding && run.stepAt ? Math.round((Date.now() - run.stepAt) / 1000) : 0;
  await addSets(ctx, run.userId, {
    exercise: it.exercise,
    ...(held ? { durationSec: held } : {}),
    ...(it.reps ? { reps: it.reps } : {}),
    ...(it.weight ? { weight: it.weight, weightUnit: it.weightUnit } : {}),
    ...(it.distance ? { distance: it.distance, distanceUnit: it.distanceUnit } : {}),
  });
}

// ---------- starting ----------

/** Run a saved routine, or steps with a name and no saved routine (`_id` left out). */
export async function startRun(ctx: MutationCtx, userId: Id<"users">, routine: Pick<Doc<"routines">, "name" | "items" | "focus"> & { _id?: Id<"routines"> }, turnId?: Id<"turns">) {
  const old = await activeRun(ctx, userId);
  if (old) await stopRun(ctx, old);
  const workoutId = await ensureWorkout(ctx, userId);
  await ctx.db.patch(workoutId, { ...(routine._id ? { routineId: routine._id } : {}), ...(routine.focus ? { focus: routine.focus } : {}) });
  const runId = await ctx.db.insert("routineRuns", {
    userId,
    ...(routine._id ? { routineId: routine._id } : {}),
    name: routine.name,
    items: routine.items,
    status: "preparing",
    item: 0,
    set: 0,
    lines: planLines(routine.items),
    startedAt: Date.now(),
    ...(turnId ? { turnId } : {}),
  });
  await ctx.scheduler.runAfter(0, internal.routineRun.prepare, { runId });
  return runId;
}

async function stopRun(ctx: MutationCtx, run: Doc<"routineRuns">) {
  await stopCurrentTimer(ctx, run, true);
  await ctx.db.patch(run._id, { status: "stopped", timerId: undefined, heldFor: undefined });
}

/** Hand the step's announcement to the reply: the routine won't say it, and starts after it. */
async function announce(ctx: MutationCtx, run: Doc<"routineRuns">, turnId: Id<"turns">) {
  // The reply was already said with the tool call: the routine announces the step after it.
  if ((await ctx.db.get(turnId))?.spokeWithTools) {
    return run.items[run.item] ? `Now on ${describePos(run)}. The routine announces it right after your reply.` : "That was the last step; the routine is done.";
  }
  await ctx.db.patch(turnId, { routineLine: true });
  const where = run.items[run.item] ? `Now on ${describePos(run)}` : "That was the last step; the routine is done";
  return `${where}. Your reply is its only announcement (the routine stays quiet and starts the countdown after you finish), so say this, in these or your own words, plus anything else they asked: "${lineText(run, run)}"`;
}

export const runInfo = internalQuery({
  args: { runId: v.id("routineRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const user = await ctx.db.get(run.userId);
    return { lines: run.lines, voiceId: user?.voiceId ?? null, userId: run.userId };
  },
});

/** Record every transition line at once (in parallel), then play the first step. */
export const prepare = internalAction({
  args: { runId: v.id("routineRuns") },
  returns: v.null(),
  handler: async (ctx, { runId }) => {
    const info: { lines: Array<{ key: string; text: string }>; voiceId: string | null; userId: Id<"users"> } | null =
      await ctx.runQuery(internal.routineRun.runInfo, { runId });
    if (!info) return null;
    const urls = await Promise.all(info.lines.map((l) => speakText(ctx, l.text, info.voiceId, info.userId)));
    await ctx.runMutation(internal.routineRun.begin, {
      runId,
      lines: info.lines.map((l, i) => ({ key: l.key, text: l.text, ...(urls[i] ? { url: urls[i]! } : {}) })),
    });
    return null;
  },
});

export const begin = internalMutation({
  args: { runId: v.id("routineRuns"), lines: v.array(v.object({ key: v.string(), text: v.string(), url: v.optional(v.string()) })) },
  returns: v.null(),
  handler: async (ctx, { runId, lines }) => {
    const run = await ctx.db.get(runId);
    if (!run || run.status !== "preparing") return null;
    await ctx.db.patch(runId, { lines });
    // The coach's "Here we go" first, then the routine.
    await playStep(ctx, { ...run, lines }, { item: 0, set: 0 }, run.turnId ? { turnId: run.turnId } : {});
    return null;
  },
});

/** A step's countdown ended (training.finishTimer): on to the next. */
export const stepEnded = internalMutation({
  args: { runId: v.id("routineRuns"), timerId: v.id("timers") },
  returns: v.null(),
  handler: async (ctx, { runId, timerId }) => {
    const run = await ctx.db.get(runId);
    if (!run || run.status !== "running" || run.timerId !== timerId) return null;
    await playStep(ctx, run, nextPos(run, run));
    return null;
  },
});

// ---------- control (the coach's tools, the fast path and the app's buttons) ----------

export type Action = "next" | "skip" | "pause" | "resume" | "restart" | "stop" | "goTo";

/**
 * `item` (1-based) is the step the caller thinks is current: "next" from the coach and from the
 * fast path can both arrive for one "done", and only the first moves on.
 */
export async function control(
  ctx: MutationCtx,
  userId: Id<"users">,
  action: Action,
  opts: { item?: number; startsAt?: number; to?: number; set?: number; turnId?: Id<"turns">; did?: Did; saidAt?: number } = {},
): Promise<string> {
  const run = await activeRun(ctx, userId);
  if (!run) return "No routine is running.";
  const here = run.items[run.item];
  // This turn already moved it (the fast path heard "done"): the reply still owns the line.
  if (opts.turnId && run.heldFor === opts.turnId && (action === "next" || action === "skip" || action === "goTo")) {
    return await announce(ctx, run, opts.turnId);
  }
  if (opts.item !== undefined && opts.item !== run.item + 1) {
    return `Already on step ${run.item + 1} (${here?.exercise ?? "the end"}); nothing changed.`;
  }
  if (run.status === "preparing" && action !== "stop") return "The routine is still starting.";
  switch (action) {
    case "next":
    case "skip": {
      if (action === "next" && opts.did && here) {
        // The set they described ended and logged itself after they spoke (the reply's write
        // can come seconds later): correct those sets and stay on the set that's running. Moving
        // on would log their words against a set they haven't done and skip it.
        // Since the words with `did` were said: the turn's start, or `saidAt` from the engine.
        const turn = opts.turnId ? await ctx.db.get(opts.turnId) : null;
        const since = turn?.startedAt ?? opts.saidAt;
        const fixed = since !== undefined ? await correctLoggedSince(ctx, run, since, opts.did) : 0;
        if (fixed) return `Their set had already ended and logged itself; changed its ${fixed} logged side${fixed === 1 ? "" : "s"} to what they said. The routine carries on with ${describePos(run)}.`;
        // They said what they did: log that, not the countdown's time so far.
        await stopCurrentTimer(ctx, run, false);
        await logDid(ctx, run, here, opts.did);
      } else {
        if (run.status === "waiting" && action === "next") await logUntimed(ctx, run);
        await stopCurrentTimer(ctx, run, action === "next"); // "next" keeps the time held
      }
      await playStep(ctx, run, nextPos(run, run), { turnId: opts.turnId });
      const after = (await ctx.db.get(run._id))!;
      if (opts.turnId && after.heldFor === opts.turnId) return await announce(ctx, after, opts.turnId);
      return after.status === "done"
        ? "That was the last step; the routine is done."
        : `Moved on to ${describePos(after)}; its line is playing.`;
    }
    case "pause":
      await stopCurrentTimer(ctx, run, false);
      await ctx.db.patch(run._id, { status: "paused", timerId: undefined, heldFor: undefined });
      return `Paused on ${describePos(run)}. The current set will start over on resume.`;
    case "resume":
    case "restart":
      await stopCurrentTimer(ctx, run, false);
      await playStep(ctx, run, run, { quiet: true, startsAt: opts.startsAt, now: true });
      return `${action === "resume" ? "Resumed" : "Restarted"} ${describePos(run)}${opts.startsAt ? ", counting from when they said it" : ""}.`;
    case "stop":
      await stopRun(ctx, run);
      return "Stopped the routine; anything held so far is logged.";
    case "goTo": {
      const to = (opts.to ?? run.item + 1) - 1;
      if (!run.items[to]) return `There is no step ${opts.to}; the routine has ${run.items.length}.`;
      const sets = setsOf(run.items[to]);
      const set = Math.max(0, Math.min(sets - 1, (opts.set ?? 1) - 1));
      await stopCurrentTimer(ctx, run, false);
      await playStep(ctx, run, { item: to, set }, { turnId: opts.turnId, now: true });
      const after = (await ctx.db.get(run._id))!;
      if (opts.turnId && after.heldFor === opts.turnId) return await announce(ctx, after, opts.turnId);
      return `Went to step ${to + 1}, ${describePos({ ...run, item: to, set })}; it starts now (no rest), and the routine carries on from there.`;
    }
  }
}

/** Change any field of the step the run is on ("make it thirty seconds a side", "no rest between these"), for this run. */
export async function adjust(ctx: MutationCtx, userId: Id<"users">, change: Partial<Omit<Item, "exercise">>): Promise<string> {
  const run = await activeRun(ctx, userId);
  if (!run || run.status === "preparing") return "No routine is running.";
  const before = run.items[run.item];
  if (!before) return "The routine is at its end; nothing to change.";
  const after = { ...before, ...change };
  const items = run.items.map((it, i) => (i === run.item ? after : it));
  await ctx.db.patch(run._id, { items });
  const updated = { ...run, items };
  const what = `Changed ${before.exercise} to ${phrase(after)}${after.restSec !== undefined ? `, ${after.restSec ? `${spokenDuration(after.restSec)} rest` : "no rest"} between sets` : ""} for this run`;
  if (run.status === "paused") return `${what}.`;
  // A new time, rep count or side split changes the countdown, so the set starts over. A new rest
  // (or sets, notes, cues) leaves a set under way alone; during the rest before a set, the
  // set is timed again from now with the new rest (`playStep`, `restMs`).
  const timer = run.timerId ? await ctx.db.get(run.timerId) : null;
  const resting = !!timer && timer.startedAt > Date.now();
  const countdown = (["durationSec", "reps", "perSide"] as const).some((k) => k in change && change[k] !== before[k]);
  if (!countdown && !resting) return `${what}; it applies from the next set.`;
  await stopCurrentTimer(ctx, run, false);
  await playStep(ctx, updated, run, { quiet: true });
  return `${what}; ${countdown ? "this set starts over" : "the next set is timed from now with the new rest"}.`;
}

function describePos(run: Doc<"routineRuns">) {
  const it = run.items[run.item];
  if (!it) return "the end";
  return `${it.exercise}${setsOf(it) > 1 ? `, set ${run.set + 1} of ${setsOf(it)}` : ""}`;
}

/** For the coach's current state: exactly where the run is. */
export async function describeRun(ctx: QueryCtx, userId: Id<"users">, now: number): Promise<string | null> {
  const run = await activeRun(ctx, userId);
  if (!run) return null;
  const it = run.items[run.item];
  const t = run.timerId ? await ctx.db.get(run.timerId) : null;
  let where = `step ${run.item + 1} of ${run.items.length}, ${describePos(run)}`;
  if (run.status === "preparing") where = "starting (recording its lines)";
  else if (run.status === "waiting") where += `: waiting for them to say done (${phrase(it!)})`;
  else if (run.status === "paused") where += ": paused";
  else if (t) {
    if (now < t.startedAt) where += `: about to start (in ${Math.ceil((t.startedAt - now) / 1000)} seconds)`;
    else {
      const left = Math.max(0, Math.round((t.endsAt - now) / 1000));
      if (t.perSideSec) {
        const into = Math.round((now - t.startedAt) / 1000);
        const side = into < t.perSideSec ? 1 : 2;
        where += `, side ${side} of 2: ${side === 1 ? t.perSideSec - into : left} seconds remaining on this side`;
      } else where += `: ${left} seconds remaining`;
    }
  }
  const list = (from: number, to: number) =>
    run.items.slice(from, to).map((s, i) => `${from + i + 1}. ${phrase(s)}`).join("; ");
  const done = run.item > 0 ? `Done: ${list(0, run.item)}. ` : "";
  const rest = run.item + 1 < run.items.length ? `Still to come: ${list(run.item + 1, run.items.length)}.` : "This is the last step.";
  return `Routine "${run.name}" is running itself: ${where}. ${done}${rest}`;
}

// ---------- the app ----------

export const current = query({
  args: {},
  handler: async (ctx) => currentRunFor(ctx, await requireUserId(ctx)),
});

/** The running routine as the app shows it, or null. Also used by convex/ui.ts. */
export async function currentRunFor(ctx: QueryCtx, userId: Id<"users">) {
    const run = await activeRun(ctx, userId);
    if (!run) return null;
    return {
      _id: run._id,
      name: run.name,
      status: run.status,
      item: run.item,
      set: run.set,
      stepAt: run.stepAt,
      items: await Promise.all(
        run.items.map(async (it) => ({ ...it, canonical: await canonicalName(ctx, userId, it.exercise), label: phrase(it) })),
      ),
    };
}

export const press = mutation({
  args: { action: v.union(v.literal("next"), v.literal("skip"), v.literal("pause"), v.literal("resume"), v.literal("stop")), item: v.number() },
  returns: v.string(),
  handler: async (ctx, { action, item }) => {
    const userId = await requireUserId(ctx);
    return await control(ctx, userId, action, { item });
  },
});

export const activeRunOf = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => await activeRun(ctx, userId),
});

export { activeRun };

/**
 * They kept going past this step's countdown ("keep holding"): drop the countdown and wait for
 * "done", counting from when it started. "Done" logs the whole hold (logUntimed).
 */
export async function holdPast(ctx: MutationCtx, run: Doc<"routineRuns">, timer: Doc<"timers">) {
  await dropTimerRow(ctx, timer);
  await ctx.db.patch(run._id, { status: "waiting", timerId: undefined, heldFor: undefined, stepAt: timer.startedAt, holding: true });
}
