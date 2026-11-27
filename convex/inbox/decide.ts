// The coach's turn rules for the engine's decide model. The engine calls `decide(ctx, state,
// inbox)` inside advance. It reads the coach's own state (the routine, Jev's picks, the
// countdowns behind open handles) with ctx.db, runs `rules`, a plain function over all of
// that, and writes what the rules ask for (the start mark, the routine's next step) in the same
// transaction. No engine types yet: the types below are the spec, and NEEDS at the bottom lists
// what the engine didn't have.
//
// What it replaces, from the old loop (git show release-2026-11-25):
// - convex/fast.ts: Haiku races the main call on "are they starting something right now?". It
//   becomes a fork with purpose "fast". Its answer is never appended; decide turns it into a
//   start mark (one clock) and a recorded "Starting.".
// - convex/timerFlow.ts prepareFollowUp: the line said right after "Time!", written 15 s ahead.
//   It becomes a fork with purpose "followUp", held until the countdown's outcome arrives, then
//   recorded with no model call. Dropped if the user said anything since it was started.
// - drafts (conversation.ts commitDraft, hear.ts): words at a pause start a reply before the user
//   is done. They become a "next" fork whose prompt assumes the draft as the user's message. When
//   the final words match, the fork is adopted with that message; otherwise it's dropped.
// - Jev routing (router.ts): each main call's model comes from Jev's pick for its message, or
//   the strong model while a routine runs.
// - The routine clock (routineRun.ts): a routine's step announcements and countdown cues are
//   app lines, recorded. "Done" while the routine waits moves it on at once (the fast fork).
//
// Nothing here waits on time itself. A held item comes back in every later decide's inbox
// (`held: true`) until decide settles it, and once its `until` passes it comes back marked
// `expired`; if decide holds it again then, the engine applies its default to it.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { control } from "../routineRun";
import { settingsFor } from "../settings";
import { openActivities } from "../training";

// ---------- what decide sees ----------

export type Pos = number; // the log's head: the number of entries in it

export type Call = { id: string; name: string; input: unknown };
export type Answer = { text: string; calls: Call[] };

export type Item = { id: string; at: number; held?: boolean; expired?: boolean } & (
  | { kind: "user"; text: string; clientId: string; draftId?: string }
  | { kind: "draft"; text: string; draftId: string; clientId: string } // words so far, at a pause
  | { kind: "draftDropped"; draftId: string } // they kept talking: a longer draft follows
  | { kind: "outcome"; handle: string; tool: string; result: unknown }
  | { kind: "line"; text: string; source: "timer" | "routine" | "app" } // said by the app itself
  | { kind: "stop"; heard?: number }
  | { kind: "wake"; reason: "prepareFollowUp"; handle: string } // a wake-up decide asked for
  // A model effect's answer. `purpose` and `handle` are the tags the effect was started with,
  // so a held result still says what it's for after its effect has finished.
  | { kind: "result"; effect: string; purpose: Purpose; handle?: string; answer: Answer; model: string; tokens: { input: number; output: number } }
);

export type Purpose = "main" | "fast" | "followUp" | "next";

export type Running = {
  effect: string;
  purpose: Purpose;
  at: Pos; // the head its prompt was built from
  model: string;
  forItems: string[]; // the inbox items it answers
  assumes: Entry[]; // entries its prompt had after the log at `at` (a draft's words)
  startedAt: number;
  // How much of its text has streamed (main only). Not what has played: the client's TTS
  // starts a sentence 0.4 to 0.8 s later. Rules that ask "has the coach started talking" err
  // toward silence with it ("Starting." unsaid, words waiting instead of merging).
  streamedChars: number;
  draftId?: string;
  handle?: string; // followUp: the countdown it's written for
};

export type State = {
  threadId: string;
  userId: string;
  now: number;
  head: Pos;
  /** Entries since the last summary, newest last, only what decide reads: who and when. */
  recent: Array<{ pos: Pos; role: "user" | "assistant" | "line" | "outcome"; at: number }>;
  running: Running[]; // the main call and every fork
  /** Effects that finished with a result decide is still holding. */
  finished: Running[];
  /** The last appended answer: whether it said anything, and its calls still open. */
  lastAnswer: { spoke: boolean; open: string[] } | null;
  handles: Array<{ handle: string; tool: string; endsAt?: number }>;
  /** Held items, with when decide said to give them back. */
  held: Array<{ item: Item; until: number }>;
};

/** The coach's own state, read by `decide` with ctx.db in the decision's transaction. */
export type App = {
    routine: { status: "countdown" | "waiting" | "paused"; ownClock: boolean } | null;
    startMark: { at: number } | null;
    /** Jev's pick for each message, made while the words were transcribed (hear.ts). */
    jev: Record<string, { strong: boolean; p: number }>;
    models: { fast: string; strong: string; classifier: string };
    /** The countdown each open startTimer handle runs, for the follow-up and the routine. */
    timers: Record<string, { endsAt: number; inRoutine: boolean }>;
    /** A countdown or stopwatch was started since the user's newest message. */
    clockStarted: boolean;
};

// ---------- what decide returns ----------

export type Entry =
  | { role: "user"; text: string; clientId: string; itemId: string }
  | { role: "line"; text: string; source: string; itemId?: string } // an app line, no model call
  | { role: "outcome"; handle: string; result: unknown; itemId: string } // posted, not delivered
  // A model result. `strict`: only if the head is still `at` (a fork, written for exactly that
  // log). Otherwise only if nothing but app lines landed since `at` (the main call: a timer cue
  // or "Starting." said while it ran doesn't make its answer wrong).
  | { role: "adopt"; effect: string; at: Pos; assumes: Entry[]; strict: boolean };

export type Effect =
  | { kind: "model"; purpose: Purpose; model: string; tools: "run" | "propose" | "none"; forItems: string[]; assumes?: Entry[]; draftId?: string; handle?: string; ask?: string }
  | { kind: "cancel"; effect: string; heard?: number }
  | { kind: "wake"; at: number; reason: "prepareFollowUp"; handle: string };

/** What `rules` asks `decide` to write with ctx.db, in the same transaction. */
export type Write = "startMark" | "routineNext";

export type Decision = {
  append: Entry[];
  start: Effect[];
  hold: Array<{ itemId: string; until: number }>;
  drop: string[]; // item ids: decided, nothing appended
  /** Counted for PRESSURE-TEST.md: tokens spent on forks that were dropped. */
  wasted: number;
};

// ---------- the rules ----------

export const ACK = "Starting.";
/** Before a countdown ends: when the follow-up is written (timerFlow.ts, PREPARE_AHEAD_MS). */
export const PREPARE_AHEAD_MS = 15_000;
/** How long the final words wait for a matching "next" fork's answer before a main call starts. */
const NEXT_WAIT_MS = 1_500;
/** A main call that hasn't said anything yet is restarted with words that arrive within this. */
const MERGE_MS = 1_500;
/** Answers that need no model call after their tools: the coach already said what happened. */
const QUIET = new Set(["logSet", "repeatLastSet", "editSet", "removeSet", "startTimer", "startStopwatch", "stopStopwatch", "extendTimer", "switchSides", "keepGoing", "cancelTimers", "logBodyWeight", "remember", "display", "camera"]);
/** A fork's prompt asks it one thing: the instruction for each purpose. */
export const ASK = {
  fast: 'Call startingNow if they are starting something timed right now ("OK, starting", "starting my plank", "go"). Call finishedThis if they finished what they are doing or want the next thing ("done", "next"). Call notStarting otherwise.',
  followUp: "Their countdown is about to end. Write the one short spoken sentence you'll say the moment it does.",
};

// The same words as transcripts write them: only letters and digits count, so case, punctuation,
// hyphens and spaces don't ("push-ups" is "pushups", "two-minute" is "two minute").
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const same = (a: string, b: string) => norm(a) === norm(b);

export function rules(state: State, app: App, inbox: Item[]): Decision & { writes: Write[] } {
  const d: Decision & { writes: Write[] } = { append: [], start: [], hold: [], drop: [], wasted: 0, writes: [] };
  // What this decision has cancelled or adopted, so later items in the same batch see it.
  const cancelled = new Set<string>();
  const finished = new Set<string>();
  const live = (r: Running) => !cancelled.has(r.effect) && !finished.has(r.effect);
  const main = () => state.running.find((r) => r.purpose === "main" && live(r)) ?? null;
  const forks = (p: Purpose) => state.running.filter((r) => r.purpose === p && live(r));
  // The head after what this decision appended so far, and whether a user word or an outcome
  // was among them, so a second adoption in the batch is checked against the first.
  let head = state.head;
  let heardSince = false;
  // A main answer adopted in this batch: it has been said (no "Starting." after it), and if it
  // starts a countdown or stopwatch, that is the clock.
  let spokeInBatch = false;
  let clockInBatch = false;
  const push = (e: Entry) => {
    d.append.push(e);
    head += e.role === "adopt" ? e.assumes.length + 1 : 1;
    if (e.role === "user" || e.role === "outcome" || e.role === "adopt") heardSince = true;
  };
  /** A main call started at `at` can still be adopted: nothing but app lines landed since. */
  const onlyLinesSince = (at: Pos) => !heardSince && !state.recent.some((e) => e.pos >= at && e.role !== "line");
  let startsMain: Effect | null = null;
  const route = (clientId?: string) => (app.routine || (clientId && app.jev[clientId]?.strong) ? app.models.strong : app.models.fast);
  const cancel = (r: Running, heard?: number) => {
    if (cancelled.has(r.effect)) return;
    cancelled.add(r.effect);
    d.start.push({ kind: "cancel", effect: r.effect, ...(heard !== undefined ? { heard } : {}) });
  };
  const startMain = (items: Item[], clientId?: string) => {
    if (startsMain) return void (startsMain as any).forItems.push(...items.map((i) => i.id));
    startsMain = { kind: "model", purpose: "main", model: route(clientId), tools: "run", forItems: items.map((i) => i.id) };
    d.start.push(startsMain);
  };
  const userSince = (t: number) => state.recent.some((e) => e.role === "user" && e.at > t) || inbox.some((i) => i.kind === "user" && i.at > t);

  // Stop first: whatever else is in this batch comes after it.
  const stop = inbox.find((i) => i.kind === "stop");
  if (stop) {
    const m = main();
    if (m) cancel(m, (stop as any).heard);
    for (const f of forks("next")) cancel(f);
    d.drop.push(stop.id);
  }

  // Results first: a main call that finished frees the words and outcomes held behind it, in
  // this same decision. Then everything else, oldest first (held items are older).
  const ordered = [...inbox.filter((i) => i.kind === "result"), ...inbox.filter((i) => i.kind !== "result" && i !== stop)];
  for (const item of ordered) {
    if (d.drop.includes(item.id)) continue; // settled earlier in this batch (a fork adopted with it)
    switch (item.kind) {
      case "line": {
        // Timer cues and routine announcements: in the thread so the model knows they were
        // said, never a model call. A "next" fork started before this line is now stale; the
        // engine refuses to adopt it, since the head moved. Between a tool call and its result
        // a line would break the prompt, so it waits for the result.
        if (state.lastAnswer?.open.length) {
          d.hold.push({ itemId: item.id, until: state.now + 30_000 });
          break;
        }
        push({ role: "line", text: item.text, source: item.source, itemId: item.id });
        break;
      }

      case "draft": {
        // Words at a pause. Speculate only when nothing else is answering: a fork beside a
        // running main call would answer without the main call's answer in its prompt.
        for (const f of forks("next")) if (f.draftId === item.draftId) cancel(f);
        if (main() || startsMain) {
          d.drop.push(item.id);
          break;
        }
        const assumes: Entry[] = [{ role: "user", text: item.text, clientId: item.clientId, itemId: item.id }];
        d.start.push({ kind: "model", purpose: "next", model: route(item.clientId), tools: "propose", forItems: [item.id], assumes, draftId: item.draftId });
        d.drop.push(item.id);
        break;
      }

      case "draftDropped": {
        for (const f of forks("next")) if (f.draftId === item.draftId) cancel(f);
        d.drop.push(item.id);
        break;
      }

      case "user": {
        const userEntry: Entry = { role: "user", text: item.text, clientId: item.clientId, itemId: item.id };
        // A "next" fork written for these exact words: adopt it, with the words, if nothing
        // reached the log since it started.
        const next = forks("next").find((f) => !cancelled.has(f.effect) && f.draftId === item.draftId && f.at === head && f.assumes[0]?.role === "user" && same((f.assumes[0] as any).text, item.text));
        if (next) {
          const answered = inbox.find((i) => i.kind === "result" && i.effect === next.effect);
          if (answered) break; // the result case below adopts both
          if (!item.expired) {
            d.hold.push({ itemId: item.id, until: state.now + NEXT_WAIT_MS });
            break;
          }
          cancel(next); // waited long enough: answer it the usual way
        }
        for (const f of forks("next")) if (f !== next) cancel(f);
        const m = main();
        if (m) {
          // Words while the coach works. If it hasn't said anything yet and only just started,
          // start over with all the words in one call ("wait", "stop", "ok go"). Otherwise
          // they wait for the call to finish and go in the next one.
          if (m.streamedChars === 0 && state.now - m.startedAt < MERGE_MS) {
            cancel(m);
            push(userEntry);
            startMain([item], item.clientId);
          } else d.hold.push({ itemId: item.id, until: state.now + 60_000 });
          break;
        }
        push(userEntry);
        startMain([item], item.clientId);
        // The fast fork races the main call on one question, with the user's words as its last
        // message. Skipped when a countdown is already marked.
        if (!app.startMark) d.start.push({ kind: "model", purpose: "fast", model: app.models.classifier, tools: "none", forItems: [item.id], ask: ASK.fast });
        break;
      }

      case "outcome": {
        const timer = app.timers[item.handle];
        if (timer?.inRoutine) {
          // The routine says what's next itself (its announcement arrives as a line).
          push({ role: "outcome", handle: item.handle, result: item.result, itemId: item.id });
          break;
        }
        const ready = state.held.find((h) => h.item.kind === "result" && h.item.purpose === "followUp" && h.item.handle === item.handle);
        if (ready) {
          const r = ready.item as Extract<Item, { kind: "result" }>;
          push({ role: "outcome", handle: item.handle, result: item.result, itemId: item.id });
          push({ role: "line", text: r.answer.text, source: "app", itemId: r.id });
          break;
        }
        // No line written ahead: the coach answers the outcome, after any call in flight.
        if (main()) d.hold.push({ itemId: item.id, until: state.now + 60_000 });
        else {
          push({ role: "outcome", handle: item.handle, result: item.result, itemId: item.id });
          startMain([item]);
        }
        break;
      }

      case "wake": {
        const timer = app.timers[item.handle];
        if (timer && !timer.inRoutine && !app.routine) d.start.push({ kind: "model", purpose: "followUp", model: app.models.strong, tools: "none", forItems: [item.id], handle: item.handle, ask: ASK.followUp });
        d.drop.push(item.id);
        break;
      }

      case "result": {
        const tokens = item.tokens.input + item.tokens.output;
        // A held follow-up given back after its countdown's time: the countdown ended some other
        // way (stopped, extended), so the line no longer fits.
        if (item.purpose === "followUp" && item.expired) {
          d.drop.push(item.id);
          d.wasted += tokens;
          break;
        }
        const r = state.running.find((x) => x.effect === item.effect) ?? (item.held ? heldResult(item) : undefined);
        if (r) finished.add(r.effect);
        if (!r || cancelled.has(r.effect)) {
          d.drop.push(item.id);
          d.wasted += tokens;
          break;
        }
        if (r.purpose === "fast") {
          const call = item.answer.calls[0]?.name;
          d.drop.push(item.id);
          const m = main();
          if (call === "finishedThis" && app.routine?.status === "waiting" && !app.routine.ownClock) {
            d.writes.push("routineNext");
            break;
          }
          // One clock: if the main call already started a countdown or a mark exists, nothing.
          if (call !== "startingNow" || app.routine || app.startMark || app.clockStarted || clockInBatch) break;
          d.writes.push("startMark");
          // "Starting." only before the reply begins; after, it comes out of order.
          if (!spokeInBatch && (!m || m.streamedChars === 0)) push({ role: "line", text: ACK, source: "app" });
          break;
        }
        if (r.purpose === "followUp") {
          // Kept until the countdown's outcome arrives. Stale if they said anything since.
          if (userSince(r.startedAt)) {
            d.drop.push(item.id);
            d.wasted += tokens;
          } else d.hold.push({ itemId: item.id, until: (app.timers[r.handle!]?.endsAt ?? state.now) + 5_000 });
          break;
        }
        if (r.purpose === "next") {
          const final = inbox.find((i) => i.kind === "user" && i.draftId === r.draftId) ?? state.held.find((h) => h.item.kind === "user" && (h.item as any).draftId === r.draftId)?.item;
          if (final && r.at === head && same((r.assumes[0] as any).text, (final as any).text)) {
            push({ role: "adopt", effect: r.effect, at: r.at, assumes: r.assumes, strict: true });
            // Its words are in now: drop the final message that was waiting for it.
            d.drop.push(final.id);
            afterAnswer(d, item.answer);
          } else if (!final && !item.expired) d.hold.push({ itemId: item.id, until: state.now + 3_000 });
          else {
            d.drop.push(item.id);
            d.wasted += tokens;
          }
          break;
        }
        // The main call. If words or an outcome got in since it started (a second main call
        // racing it, say), its answer was written without them: dropped, and the newer one stands.
        if (!onlyLinesSince(r.at)) {
          d.drop.push(item.id);
          d.wasted += tokens;
          break;
        }
        push({ role: "adopt", effect: r.effect, at: r.at, assumes: [], strict: false });
        if (item.answer.text.trim()) spokeInBatch = true;
        if (item.answer.calls.some((c) => c.name === "startTimer" || c.name === "startStopwatch")) clockInBatch = true;
        afterAnswer(d, item.answer);
        break;
      }
    }
  }
  return d;

  /**
   * A held result's effect has finished, so it's no longer in `running`. Rebuilt from the
   * result's tags; a held "next" result needs its draft, which `state.forks` keeps.
   */
  function heldResult(item: Extract<Item, { kind: "result" }>): Running | undefined {
    return state.finished.find((r) => r.effect === item.effect);
  }

  /** After an answer: another model call only when its tools need one. */
  function afterAnswer(d: Decision, a: Answer) {
    // A countdown long enough to write its follow-up ahead asks to be woken for it. Not in a
    // routine: the routine says what's next.
    for (const c of a.calls) {
      const seconds = (c.input as any)?.seconds;
      if (c.name === "startTimer" && !app.routine && typeof seconds === "number" && seconds * 1000 > PREPARE_AHEAD_MS + 2_000)
        d.start.push({ kind: "wake", at: state.now + seconds * 1000 - PREPARE_AHEAD_MS, reason: "prepareFollowUp", handle: c.id });
    }
    if (!a.calls.length) return;
    if (a.text.trim() && a.calls.every((c) => QUIET.has(c.name))) return;
    startMain([]);
  }
}

// ---------- decide: what the engine calls ----------

/**
 * Inside advance. Reads the coach's state, applies the rules, and writes the start mark and the
 * routine's next step here, so whichever of the fast fork and the main call is decided first,
 * the other sees it (one clock).
 */
export async function decide(ctx: MutationCtx, state: State, inbox: Item[]): Promise<Decision> {
  const userId = state.userId as Id<"users">;
  const app = await readApp(ctx, userId, state, inbox);
  const { writes, ...d } = rules(state, app, inbox);
  for (const w of writes) {
    if (w === "startMark") await ctx.runMutation(internal.training.startMark, { userId });
    if (w === "routineNext") {
      const run = await ctx.runQuery(internal.routineRun.activeRunOf, { userId });
      if (run) await control(ctx, userId, "next", { item: run.item + 1 });
    }
  }
  return d;
}

async function readApp(ctx: MutationCtx, userId: Id<"users">, state: State, inbox: Item[]): Promise<App> {
  const [user, run, activities, timerRows] = await Promise.all([
    ctx.db.get(userId),
    ctx.runQuery(internal.routineRun.activeRunOf, { userId }),
    openActivities(ctx, userId),
    ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running")).collect(),
  ]);
  const S = settingsFor(user);
  // Jev's pick for each message in this batch, saved under its clientId while it was
  // transcribed (hear.ts, conversation.setOpener).
  const jev: App["jev"] = {};
  for (const i of [...inbox, ...state.held.map((h) => h.item)]) {
    if (i.kind !== "user" && i.kind !== "draft") continue;
    const o = await ctx.db.query("openers").withIndex("by_client", (q) => q.eq("clientId", i.clientId)).first();
    if (o?.route) jev[i.clientId] = { strong: o.route.strong, p: o.route.p };
  }
  const mark = (await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "pending")).first()) ?? null;
  const lastUser = [...state.recent].reverse().find((e) => e.role === "user")?.at ?? 0;
  const timers: App["timers"] = {};
  for (const t of timerRows) if (t.handle) timers[t.handle.toolCallId] = { endsAt: t.endsAt, inRoutine: !!t.runId };
  return {
    routine: run ? { status: run.status === "waiting" ? "waiting" : run.status === "paused" ? "paused" : "countdown", ownClock: activities.length > 0 } : null,
    startMark: mark ? { at: mark.startedAt } : null,
    jev,
    models: { fast: S.fast, strong: S.strong ?? S.fast, classifier: process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-5.5" },
    timers,
    clockStarted: timerRows.some((t) => t.startedAt > lastUser) || activities.some((a) => a.startedAt > lastUser),
  };
}

// ---------- NEEDS: what decide reads or does that the engine doesn't have ----------
//
// 1. Running effects with purpose, `at`, model, the items they answer, and `assumes` (entries a
//    fork's prompt had after the log at `at`). Adopting appends `assumes` and the answer
//    together, only if the head is still `at`.
// 2. The main call's progress: how many characters have streamed (streamedChars), so "Starting."
//    and the barge-in merge can tell whether the coach has begun talking. If the real playback
//    position turns out to matter, web/src/talk.ts would report played({ threadId, n, from })
//    when each sentence's audio starts (it has x-start and the moment it began), and the engine
//    would keep the highest `from` per call as playedChars.
// 3. App reads and writes in the decision's transaction. Done: decide gets the app's ctx and
//    reads and writes its own tables (readApp, and the writes above).
// 4. Wake-ups: an effect that puts an item in the inbox at a time (the follow-up, 15 s before a
//    countdown ends). Today the timer workflow would have to post it.
// 5. App lines as their own role ("line"), rendered in prompts as said by the app, and an
//    outcome that's posted without being delivered (no model call, no status call needed).
// 6. Per-effect model, tool mode (run, propose, none), and a one-off instruction (`ask`) for
//    forks; per-call tool lists (lookAtCamera only for some users) and provider options.
// 7. Token counts on each result, for what dropped forks cost.
// 8. The clientId and draftId on user items, and the draft items themselves.
// 9. The last answer's open calls, so "no follow-up call" can wait for its tools.
// 10. Held items visible to decide (state.held), so a result can find the words it waits for
//     and an outcome can find the line written for it.
// 11. An effect's tags (purpose, handle) copied onto its result, and the effect itself kept
//     (state.finished) while decide holds its result.
// 12. Two adoption checks: strict (the head is still `at`) for forks, and lines-only (nothing
//     but app lines since `at`) for the main call. With only the strict check, every timer cue
//     or "Starting." recorded during a main call would make its answer impossible to adopt.
