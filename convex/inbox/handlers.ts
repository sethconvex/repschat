// The coach's turn rules on the engine's `onInput(t, input)` and `onStepEnd(t, step)`
// (@convex-dev/agent/log, AI SDK build 2ac6d258). The engine runs `onInput` once per input, in
// order, inside the transaction that writes the thread, and applies the calls on `t` after it
// returns. It saves every message itself, runs the tools, and starts the call after an answer's
// tool results. Each model call's answer goes to `onStepEnd` (`step`), not to `onInput`.
//
// These rules take a `Ctx` with the app's tables and no engine imports beyond types and guards,
// so tests/handlers.test.ts runs them against a fake `t`. convex/inbox/rules.ts builds the real
// Ctx. The race between models is not here: it is the model "race" (inbox/raced.ts).
//
// Inputs:
//   a message       the user's final words (web/src/talk.ts)
//   partial         the words so far at a pause, under the final words' id (public.sendPartial)
//   starting, finished   the fast classifier on the newest message (convex/inbox/classify.ts)
//   cue             a line the app said (a countdown's "Ten seconds.", a routine's announcement)
//   outcome         a countdown ended (timerFlow.ts, fire)
//   endingSoon      a countdown ends in DRAFT_AHEAD_MS: its follow-up is drafted (timerFlow.ts)
//   endMoved        that countdown's end moved or went away (timerFlow.ts, stopTimerFlow)
//   timeUp          the countdown's end (`t.later` from endingSoon): say the line, commit the draft
//   handleDone      a stopwatch, phone request or sayIf ended (handles.ts, postHandleOutcome)
//   a step          `onStep`: a model call's answer is in the thread; `more: false` ends the turn

import { isEvent, isMessage, type Input, type MessageInput, type ReplyOptions, type StepEnd, type T } from "@convex-dev/agent/log";

/** The part of the engine's `t` the rules use. */
export type Thread = Omit<T<unknown>, "ctx">;
export type { Input, MessageInput, ReplyOptions, StepEnd };

export type Event =
  | { event: "partial"; id: string; text: string }
  | { event: "starting"; clientId: string }
  | { event: "finished"; clientId: string; step?: number }
  | { event: "cue"; text: string }
  | { event: "outcome"; handle: string; text: string; inRoutine: boolean }
  | { event: "endingSoon"; handle: string; endsAt: number; line: string; note: string }
  | { event: "endMoved"; handle: string }
  | { event: "timeUp"; handle: string; line: string }
  | { event: "handleDone"; tool: string; handle: string };

/** The countdown whose follow-up is drafted, when it ends, and whether its end's line was said. */
export type Held = { handle: string; at: number; said?: boolean };

/** The app's tables, read and written inside `advance`'s transaction. */
export type Ctx = {
  routine(): { status: "countdown" | "waiting" | "paused"; ownClock: boolean } | null;
  startMark(): boolean;
  /** A countdown or stopwatch started after this time. */
  clockSince(at: number): boolean;
  /** A turn's reply: the model "race" (Haiku and Sonnet with Jev's pick), or Sonnet alone in a routine. */
  replyOptions(): ReplyOptions;
  /** The reply for a countdown's follow-up: Sonnet alone. */
  followUpOptions(): ReplyOptions;
  held(): Held | null;
  setHeld(h: Held | null): void;
  /**
   * The words the reply answers now: their client id, which the race's pick reads (raced.ts),
   * and whether a draft of their partial words became the reply (`kept`, for the latency runs).
   */
  setTurn(clientId: string, kept?: boolean): void;
  /** Marks the moment they started (training.ts, markStart): the start tone, then `ack` if given. */
  setStartMark(ack: string | null): void;
  /** The turn ended without starting a clock: the mark goes (it would start the next countdown). */
  dropStartMark(): void;
  /** Moves the routine on from `step` (1-based), if it's still there (routineRun.ts, control). */
  routineDone(step?: number): void;
  /** ctx.scheduler.runAfter(0, ...) for the fast classifier. */
  classify(msg: MessageInput): void;
};

export const ACK = "Starting.";
/** A reply whose model call started within this, and hasn't played anything, restarts with new words. */
const MERGE_MS = 1_500;
/** How long before a countdown's end its follow-up is drafted (timerFlow.ts, endingSoon). */
export const DRAFT_AHEAD_MS = 8_000;

/** The draft of countdown `handle`'s follow-up. */
export const followUpKey = (handle: string) => `followUp:${handle}`;

/** Two transcripts of the same speech: equal in letters and digits ("push-ups" and "pushups"). */
export const sameWords = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]/g, "") === b.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A model call's answer (the engine's `onStepEnd`). */
export function onStep(ctx: Ctx, step: StepEnd) {
  // A start mark is taken by the clock the coach starts (training.ts). If the turn ended
  // without one, the mark goes, or it would start the next countdown.
  if (!step.more && ctx.startMark()) ctx.dropStartMark();
}

export async function on(ctx: Ctx, t: Thread, input: Input) {
  // An app event's fields are under `input.event`, named by `type`; the rules below read them
  // flat, by `event`, as `Event` lists them.
  if (isEvent(input)) {
    const { type, ...fields } = input.event;
    return onEvent(ctx, t, { ...fields, event: type } as unknown as Event);
  }
  // Tool outputs (`addToolOutput`) and finished drafts need no rule.
  if (!isMessage(input)) return;
  const msg = input;

  // New words before the end make the follow-up's draft stale (commit would refuse it): it
  // stops now, and the countdown's end gets a reply of its own (`outcome`).
  const h = ctx.held();
  if (h && !h.said) {
    t.drop(followUpKey(h.handle));
    ctx.setHeld(null);
  }
  // A draft under the words' id becomes the reply when its words match: a partial's (`partial`
  // below), or the one `public.sendFor` starts with the final words. `commit` refuses if anything
  // else was heard since the draft started.
  const draft = t.drafts.find((d) => d.key === msg.id);
  const kept = !!draft && sameWords(draft.user ?? "", msg.text) && !!t.commit(msg.id);
  if (draft && !kept) t.drop(msg.id);
  ctx.setTurn(msg.id, draft ? kept : undefined);
  if (!kept && t.replying) {
    // Words while the coach works. If it hasn't played anything and only just started, start
    // over with all the words in one call ("wait", "stop", "ok go"). Otherwise the engine adds
    // them after its answer, and the reply asked for here answers them.
    if (t.running && t.running.heard === 0 && t.now - t.running.since < MERGE_MS) t.truncate();
    t.reply(ctx.replyOptions());
    return;
  }
  if (!kept) t.reply(ctx.replyOptions());
  // The classifier races the reply on one question. Not when a start is already marked.
  if (!ctx.startMark()) ctx.classify(msg);
}

function onEvent(ctx: Ctx, t: Thread, e: Event) {
  switch (e.event) {
    case "partial": {
      // The words so far at a pause: a draft answers them while they finish. The same words
      // again keep the draft that runs. `draft` starts nothing while the coach is replying.
      if (t.drafts.some((d) => d.key === e.id && d.user === e.text)) return;
      ctx.setTurn(e.id);
      t.draft(e.id, { ...ctx.replyOptions(), user: e.text });
      return;
    }

    case "starting": {
      // One clock: nothing if a start is marked, a routine times this, or the reply already
      // started a countdown or stopwatch for these words.
      if (ctx.routine() || ctx.startMark() || ctx.clockSince(t.lastMessageAt ?? 0)) return;
      // "Starting." only before the coach answers out loud; after, it comes out of order.
      const answered = t.lastAnswerAt !== null && t.lastMessageAt !== null && t.lastAnswerAt > t.lastMessageAt;
      // The turn's last answer drops the mark if no clock took it (the answer input above).
      ctx.setStartMark(!answered && (t.running?.heard ?? 0) === 0 ? ACK : null);
      return;
    }

    case "finished": {
      const run = ctx.routine();
      // `step` is where the routine was when they said it: if the coach already moved it on
      // from there, this does nothing.
      if (run?.status === "waiting" && !run.ownClock) ctx.routineDone(e.step);
      return;
    }

    case "cue": {
      t.say(e.text);
      return;
    }

    case "endingSoon": {
      // The follow-up line is drafted now, so it's ready at the end. `draft` starts nothing
      // while the coach is replying; then the end gets a reply of its own (`outcome`).
      if (!t.draft(followUpKey(e.handle), { ...ctx.followUpOptions(), appState: e.note })) return;
      ctx.setHeld({ handle: e.handle, at: e.endsAt });
      t.later(Math.max(0, e.endsAt - t.now), { type: "timeUp", handle: e.handle, line: e.line }, { key: `timeUp:${e.handle}` });
      return;
    }

    case "timeUp": {
      // Words or a moved end since dropped the follow-up; the `outcome` says the line then.
      const h = ctx.held();
      if (h?.handle !== e.handle || h.said) return;
      ctx.setHeld({ ...h, said: true });
      // The line, then the line drafted ahead with no model wait. A `say` doesn't make the
      // draft stale. If the draft is gone (it failed), the end gets a model call.
      t.say(e.line);
      if (!t.commit(followUpKey(e.handle))) t.reply(ctx.followUpOptions());
      return;
    }

    case "endMoved": {
      const h = ctx.held();
      if (h?.handle !== e.handle || h.said) return;
      ctx.setHeld(null);
      t.drop(followUpKey(e.handle));
      return;
    }

    case "handleDone": {
      // A stopwatch, phone request or sayIf ended. handles.ts saved its outcome in the thread
      // (`postHandleOutcome`), and the coach answers it. The old engine started this call itself.
      t.reply(ctx.replyOptions());
      return;
    }

    case "outcome": {
      // The phone said the end ("Time!") from the countdown's own events. With a follow-up
      // drafted for it, `timeUp` says the line and commits the follow-up.
      if (!e.inRoutine && ctx.held()?.handle === e.handle) return;
      t.say(e.text);
      // In a routine, the routine says what's next.
      if (e.inRoutine) return;
      t.reply(ctx.replyOptions());
      return;
    }
  }
}
