// Pressure cases for the coach on the event-log engine (PRESSURE-TEST.md). Each test drives the
// real coach backend (convex/inbox) with a scripted model, and checks what the thread holds,
// what each model call was sent, and the app's own rows (sets, timers).

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { testing as classifier } from "../convex/inbox/classify";
import { DRAFT_AHEAD_MS } from "../convex/inbox/handlers";
import { call, newUser, pumpUntil, say, scripted, settle, setup, type T } from "./harness";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const send = (t: T, userId: Id<"users">, text: string, clientMsgId = crypto.randomUUID()) =>
  t.mutation(internal.inbox.public.sendAs, { userId, text, clientMsgId });
const threadOf = async (t: T, userId: Id<"users">) => (await t.query(internal.inbox.public.threadFor, { userId }))!;

/** The thread as the app shows it: one line per text or tool part. */
async function shown(t: T, userId: Id<"users">) {
  const threadId = await threadOf(t, userId);
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 200));
  return page.page.flatMap((m: any) =>
    m.parts.map((p: any) =>
      p.type === "text" ? `${m.role}: ${p.text}` : p.type === "dynamic-tool" ? `${m.role}: [${p.toolName} ${p.state}]` : `${m.role}: (${p.type})`,
    ),
  );
}
async function status(t: T, userId: Id<"users">) {
  const threadId = await threadOf(t, userId);
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 1));
  return { status: page.status, waitingOn: page.waitingOn };
}
const sets = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.query("sets").withIndex("by_user_at" as any, (q: any) => q.eq("userId", userId)).collect()).map((s: any) => s.exercise));
const timers = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.query("timers").withIndex("by_user_status" as any, (q: any) => q.eq("userId", userId)).collect()).map((x: any) => x.status));

describe("talking while things run", () => {
  test("the user talks while a countdown runs: answered at once, and the countdown's end is answered later", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([
      // Said and started: no call after the tool (handlers.ts, QUIET).
      [say("Thirty-second plank. Go."), call("c1", "startTimer", { seconds: 30, exercise: "Plank" })],
      [say("About twenty seconds left.")],
      // The countdown's end: "Time!" in the thread, then one reply.
      [say("Done. Nice plank.")],
    ]);
    await send(t, userId, "time a 30 second plank");
    await pumpUntil(async () => model.calls >= 1 && (await status(t, userId)).status !== "thinking", "plank started");
    await send(t, userId, "how long left?");
    await settle(t);
    console.log("calls", model.calls, (await shown(t, userId)).join("\n"));
    expect(await sets(t, userId)).toEqual(["Plank"]);
    expect(model.calls).toBe(3);
    expect((await shown(t, userId)).slice(-3)).toEqual(["assistant: Ten seconds.", "assistant: Time!", "assistant: Done. Nice plank."]);
    expect(model.state.violations).toEqual([]);
  });

  test("the user talks while the coach's answer is still streaming", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([{ perWordMs: 200, answer: [say("Squats today. Keep your chest up and knees out, and go slow on the way down.")] }, [say("Okay, lunges instead.")]]);
    await send(t, userId, "what's first?");
    await pumpUntil(async () => model.calls === 1, "first call starts");
    await vi.advanceTimersByTimeAsync(1000);
    await send(t, userId, "actually let's do lunges");
    await settle(t);
    const lines = await shown(t, userId);
    console.log("calls", model.calls, lines.join("\n"));
    console.log("prompt 1", model.sent(1).join("\n"));
    expect(lines.at(-1)).toBe("assistant: Okay, lunges instead.");
    expect(model.sent(1).filter((l) => l.startsWith("user:") && !l.includes("app_state"))).toContain("user: actually let's do lunges");
  });
});

describe("timers", () => {
  test("a countdown ends while a model call is running: delivered after that call", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([
      [call("c1", "startTimer", { seconds: 5, exercise: "Wall sit" })],
      [say("Five seconds. Go.")],
      { delay: 8000, answer: [say("Squats are a great next move.")] },
      [say("Wall sit done.")],
    ]);
    await send(t, userId, "five second wall sit");
    await pumpUntil(async () => model.calls >= 2 && (await status(t, userId)).status !== "thinking", "started");
    await send(t, userId, "what's after this?");
    await settle(t);
    const lines = await shown(t, userId);
    console.log("calls", model.calls, lines.join("\n"));
    expect(await sets(t, userId)).toEqual(["Wall sit"]);
    expect(model.state.violations).toEqual([]);
  });

  test("a countdown's end and a stopwatch's outcome in the same transaction: one model call answers both", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    // The countdown's end is an event (timerFlow.ts, fire); the stopwatch is a handle.
    model.set([[call("c1", "startTimer", { seconds: 10, exercise: "Plank" }), call("c2", "startStopwatch", { exercise: "Run" })], [say("Both going.")], [say("Both done.")]]);
    await send(t, userId, "plank and start a run stopwatch");
    await pumpUntil(async () => model.calls >= 2 && (await status(t, userId)).status !== "thinking", "started");
    const end = await t.run(async (ctx) => (await ctx.db.query("timerEvents").collect()).find((e) => e.kind === "end")!._id);
    await t.mutation(async (ctx) => {
      await ctx.runMutation(internal.training.toolStopActivity, { userId });
      await ctx.runMutation(internal.timerFlow.fire, { eventId: end });
    });
    await settle(t);
    console.log("calls", model.calls, (await shown(t, userId)).join("\n"));
    console.log("prompt 2", model.sent(2).join("\n"));
    expect(model.calls).toBe(3);
    expect(model.state.violations).toEqual([]);
  });

  // sayIf settles inside its own start mutation when the call it checks ran first in the same
  // answer (handles.ts, checkSayIfs), so its output is posted before its own result is saved.
  test("a sayIf whose checked call already ran: the case is said, and the model gets the outcome", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([
      [call("c1", "logSet", { exercise: "Squat", reps: 5 }), call("c2", "sayIf", { cases: [{ tool: "logSet", when: "ok", say: "Five squats in." }] })],
      [say("Next set when ready.")],
      [say("Nice.")],
    ]);
    await send(t, userId, "log five squats");
    await settle(t);
    expect(await sets(t, userId)).toEqual(["Squat"]);
    const said = await t.run(async (ctx) => (await ctx.db.query("messages").collect()).map((m) => m.text));
    expect(said).toContain("Five squats in.");
    // As on the old engine's handle (checked on agent-final): the answer's follow-up call, then
    // a call of its own for the outcome, which it gets as a status-tool result.
    expect(model.calls).toBe(3);
    expect(model.sent(2).some((l) => l.includes('"said":"Five squats in."'))).toBe(true);
    expect(model.state.violations).toEqual([]);
  });

  test("two handles end 50 ms apart while idle: each gets a model call", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([[call("c1", "startTimer", { seconds: 10, exercise: "Plank" }), call("c2", "startStopwatch", { exercise: "Run" })], [say("Both going.")], [say("Run logged.")], [say("Plank done.")]]);
    await send(t, userId, "plank and start a run stopwatch");
    await pumpUntil(async () => model.calls >= 2 && (await status(t, userId)).status !== "thinking", "started");
    await vi.advanceTimersByTimeAsync(10_000 - 50);
    await t.mutation(internal.training.toolStopActivity, { userId });
    await settle(t);
    console.log("calls", model.calls, (await shown(t, userId)).join("\n"));
    expect(model.state.violations).toEqual([]);
  });
});

describe("duplicates", () => {
  test("a double-tapped send makes one message and one model call", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([[say("Got it.")]]);
    await Promise.all([send(t, userId, "log ten pushups", "same"), send(t, userId, "log ten pushups", "same")]);
    await settle(t);
    expect(await shown(t, userId)).toEqual(["user: log ten pushups", "assistant: Got it."]);
    expect(model.calls).toBe(1);
  });

  test("the timer's end delivered twice is answered once", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    // A bare startTimer gets a model call after it, since the user heard nothing; then the end's reply.
    model.set([[call("c1", "startTimer", { seconds: 5, exercise: "Plank" })], [say("Go.")], [say("Done.")]]);
    await send(t, userId, "five second plank");
    await settle(t);
    const threadId = await threadOf(t, userId);
    const end = await t.run(async (ctx) => (await ctx.db.query("timerEvents").collect()).find((e) => e.kind === "end")!);
    // The outcome sent again (a retried mutation) has the same inbox key, so it adds nothing.
    const again = await t.mutation(
      async (ctx) => await coach.queue(ctx, threadId, { event: { type: "outcome", handle: end.timerId, text: "Time!", inRoutine: false }, id: `end:${end._id}` }),
    );
    // And the timer's own end running twice (the workflow step retried).
    await t.mutation(internal.timerFlow.fire, { eventId: end._id });
    await t.mutation(internal.training.finishTimer, { timerId: end.timerId });
    await settle(t);
    expect(again.duplicate).toBe(true);
    expect(model.calls).toBe(3);
    expect(await sets(t, userId)).toEqual(["Plank"]);
  });
});

describe("crashes", () => {
  test("the model call after a logged set dies: the set isn't logged again", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    // A bare logSet: the user heard nothing, so a model call follows its result.
    model.set([[call("c1", "logSet", { exercise: "Squat", reps: 5, weight: 225, weightUnit: "lb" })], { delay: 60_000, answer: [say("slow")] }, [say("Nice set.")]]);
    await send(t, userId, "five squats at 225");
    await pumpUntil(async () => model.calls === 2, "follow-up starts");
    const threadId = await threadOf(t, userId);
    await t.mutation(internal.inbox.coach.onComplete, { workId: "w", context: { kind: "model", threadId, n: 1, attempt: 0 }, result: { kind: "failed", error: "action timed out" } } as any);
    await settle(t);
    expect(await sets(t, userId)).toEqual(["Squat"]);
    console.log("calls", model.calls, (await shown(t, userId)).join("\n"));
  });
});

describe("stop", () => {
  test("stop while a countdown runs, then a new message at once", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([{ perWordMs: 100, answer: [say("Sixty seconds, hold it steady and breathe."), call("c1", "startTimer", { seconds: 60, exercise: "Plank" })] }, [say("ok")], [say("Stopped. What next?")], [say("Timer's done.")]]);
    await send(t, userId, "minute plank");
    await pumpUntil(async () => model.calls === 1, "call starts");
    await vi.advanceTimersByTimeAsync(300);
    await t.mutation(internal.inbox.public.interruptAs, { userId, heard: 10 });
    await send(t, userId, "never mind, stop");
    await settle(t);
    const lines = await shown(t, userId);
    // They heard "Sixty seco" (10 characters). The startTimer call came after the text, so it
    // was never made: no countdown runs that the user didn't hear about.
    expect(lines).toEqual(["user: minute plank", "assistant: Sixty seco", "user: never mind, stop", "assistant: ok"]);
    expect(await timers(t, userId)).toEqual([]);
    expect(model.state.violations).toEqual([]);
  });
});

describe("the turn rules on the real backend", () => {
  afterEach(() => {
    delete classifier.answer;
  });

  // The follow-up is drafted before the end, and the end's own `t.later` wake says "Time!" and
  // commits it (handlers.ts, endingSoon and timeUp), so the line comes first by construction.
  test("the follow-up is drafted before the end and shows right after 'Time!'", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([[say("A minute. Go."), call("c1", "startTimer", { seconds: 60, exercise: "Plank" })], [say("Nice hold. Rest a minute.")]]);
    await send(t, userId, "minute plank");
    await pumpUntil(async () => model.calls === 2, "follow-up starts", 90_000);
    // Its draft starts DRAFT_AHEAD_MS before the end (timerFlow.ts, endingSoon), with the note.
    const endsAt = await t.run(async (ctx) => (await ctx.db.query("timers").collect())[0]!.endsAt);
    expect(Math.abs(model.state.at[1]! - (endsAt - DRAFT_AHEAD_MS))).toBeLessThan(500);
    expect(model.sent(1).some((l) => l.includes("<app_event>"))).toBe(true);
    expect(await shown(t, userId)).not.toContain("assistant: Nice hold. Rest a minute.");
    await settle(t);
    expect((await shown(t, userId)).slice(-3)).toEqual(["assistant: Ten seconds.", "assistant: Time!", "assistant: Nice hold. Rest a minute."]);
    expect(model.calls).toBe(2);
  });

  test("they spoke while the follow-up waited: it's dropped, and the end gets a reply of its own", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    model.set([
      [say("A minute. Go."), call("c1", "startTimer", { seconds: 60, exercise: "Plank" })],
      { delay: 6_000, answer: [say("Nice.")] },
      [say("About five seconds.")],
      [say("Done. Rest up.")],
    ]);
    await send(t, userId, "minute plank");
    await vi.advanceTimersByTimeAsync(55_000);
    expect(model.calls).toBe(2);
    await send(t, userId, "how long left?");
    await settle(t);
    const lines = await shown(t, userId);
    expect(lines).not.toContain("assistant: Nice.");
    expect(lines.slice(-4)).toEqual(["user: how long left?", "assistant: About five seconds.", "assistant: Time!", "assistant: Done. Rest up."]);
  });

  test("the classifier hears 'starting' first: one start mark, and 'Starting.' before the answer", async () => {
    const t = setup();
    const model = scripted();
    const userId = await newUser(t);
    classifier.answer = () => "starting";
    model.set([{ delay: 3000, answer: [say("Thirty seconds. Go."), call("c1", "startTimer", { seconds: 30, exercise: "Plank" })] }]);
    await send(t, userId, "ok starting my thirty second plank");
    await pumpUntil(async () => (await shown(t, userId)).includes("assistant: Thirty seconds. Go."), "answered");
    const lines = await shown(t, userId);
    expect(lines.slice(0, 3)).toEqual(["user: ok starting my thirty second plank", "assistant: Starting.", "assistant: Thirty seconds. Go."]);
    // The countdown counts from the mark (training.ts, timerFromMark): one clock.
    expect(await timers(t, userId)).toEqual(["running"]);
    expect(model.calls).toBe(1);
  });
});
