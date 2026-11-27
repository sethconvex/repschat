// The turn rules' cases (tests/handlers.test.ts) against the real engine: the thread build's
// `advance` runs handlers.ts through convex/inbox/rules.ts on the real coach backend, with a
// scripted model (tests/harness.ts). Each case checks what the model was sent, how many calls
// started, and what the thread shows.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { threadOf } from "../convex/inbox/public";
import { call, newUser, pumpUntil, say, scripted, settle, setup, type T } from "./harness";

const STRONG = "anthropic/claude-sonnet-5.5";
const HAIKU = "anthropic/claude-haiku-5.5";
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("COACH_STRONG_MODEL", STRONG);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function start(t: T) {
  const userId = await newUser(t);
  const threadId = await t.run(async (ctx) => await threadOf(ctx as any, userId));
  return { userId, threadId };
}
// Partial words go as an event under the final words' id (public.ts, sendPartial).
const words = (t: T, threadId: string, text: string, o: { id?: string; partial?: boolean } = {}) =>
  t.mutation(async (ctx) => {
    const id = o.id ?? crypto.randomUUID();
    return o.partial
      ? await coach.queue(ctx, threadId, { event: { type: "partial", id, text }, id: `partial:${id}:${text}` })
      : await coach.streamText(ctx, { threadId }, { prompt: text, id });
  });
const event = (t: T, threadId: string, { event: type, ...fields }: { event: string; [k: string]: any }) =>
  t.mutation(async (ctx) => await coach.queue(ctx, threadId, { event: { type, ...fields } }));
async function shown(t: T, threadId: string) {
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 100));
  return page.page.flatMap((m: any) => m.parts.filter((p: any) => p.type === "text").map((p: any) => `${m.role}: ${p.text}`));
}
const pending = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "pending")).collect()).length);

describe("the fast classifier and the main call", () => {
  test("a message's reply races both models, and Jev's pick for it answers, with the system prompt and the app state", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    await t.run(async (ctx) => void (await ctx.db.insert("openers", { userId, clientId: "m1", route: { strong: true, p: 0.9 }, closed: true })));
    // A lookup's result needs a call after it, which runs on the model the pick chose.
    model.set([[call("c1", "getBests", {})], [say("Hold it.")]]);
    await words(t, threadId, "my shoulder hurts on overhead press", { id: "m1" });
    await settle(t);
    expect(model.state.models).toEqual([`${HAIKU}|${STRONG}`, STRONG]);
    // Each race entry's own options reach its model's call (rules.ts, optionsFor): thinking is
    // off for Sonnet by default (settings.ts) and on for Haiku.
    expect(model.state.options.map((o) => [o.model, (o.providerOptions as any)?.anthropic?.thinking?.type ?? "on"])).toEqual([
      [HAIKU, "on"],
      [STRONG, "disabled"],
      [STRONG, "disabled"],
    ]);
    expect(model.sent(0).at(-1)).toBe("user: <app_state>");
    expect(model.sent(0)[0]).toMatch(/^system: /);
  });

  test("main first, with a countdown: a late 'starting' makes no second clock and no 'Starting.'", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([[say("Thirty seconds. Go."), call("c1", "startTimer", { seconds: 30, exercise: "Plank" })]]);
    await words(t, threadId, "go", { id: "go" });
    await pumpUntil(async () => model.calls === 1 && (await shown(t, threadId)).length === 2, "answered");
    await event(t, threadId, { event: "starting", clientId: "go" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending(t, userId)).toBe(0);
    expect(await shown(t, threadId)).not.toContain("assistant: Starting.");
  });

  test("'starting' after an answer with no clock: a silent mark, and the turn that doesn't use it drops it", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([[say("Ready when you are.")], [say("How long?")]]);
    await words(t, threadId, "ok", { id: "ok" });
    await settle(t);
    await event(t, threadId, { event: "starting", clientId: "ok" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending(t, userId)).toBe(1);
    expect(await shown(t, threadId)).not.toContain("assistant: Starting.");
    await words(t, threadId, "a plank");
    await settle(t);
    expect(await pending(t, userId)).toBe(0);
    expect(model.calls).toBe(2);
  });
});

// `on` drafts a reply to partial words and commits it when the final words match on letters and
// digits (handlers.ts). A line said in between doesn't make the draft stale.
describe("drafts of partial words", () => {
  test("partial words start a speculative reply; the same final words keep it: one call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ delay: 2_000, answer: [say("Ten pushups. Nice.")] }]);
    await words(t, threadId, "log ten pushups", { partial: true, id: "D" });
    await pumpUntil(async () => model.calls === 1, "draft reply starts");
    await words(t, threadId, "log ten pushups", { id: "D" });
    await settle(t);
    expect(model.calls).toBe(1);
    expect(await shown(t, threadId)).toEqual(["user: log ten pushups", "assistant: Ten pushups. Nice."]);
  });

  test("it finished before the final words: confirmed then, with no new call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([[say("Two minutes. Go."), call("c1", "startTimer", { seconds: 120, exercise: "Plank" })]]);
    await words(t, threadId, "start a two minute plank", { partial: true, id: "D" });
    await settle(t);
    expect(await shown(t, threadId)).toEqual([]);
    await words(t, threadId, "start a two minute plank", { id: "D" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(model.calls).toBe(1);
    expect((await shown(t, threadId)).slice(0, 2)).toEqual(["user: start a two minute plank", "assistant: Two minutes. Go."]);
  });

  test("a timer cue said in between leaves the draft good: one call, the cue before the words", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ delay: 2_000, answer: [say("About twenty seconds.")] }, [say("Ten seconds left.")]]);
    await words(t, threadId, "how long left", { partial: true, id: "D" });
    await pumpUntil(async () => model.calls === 1, "draft reply starts");
    await event(t, threadId, { event: "cue", text: "Ten seconds." });
    await words(t, threadId, "How long left?", { id: "D" });
    await settle(t);
    expect(model.calls).toBe(1);
    expect(await shown(t, threadId)).toEqual(["assistant: Ten seconds.", "user: How long left?", "assistant: About twenty seconds."]);
  });

  test("words said in between make it stale even once it finished: the words get their own call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([[say("About twenty seconds.")], [say("Ten seconds left.")]]);
    await words(t, threadId, "how long left", { partial: true, id: "D" });
    await settle(t);
    await words(t, threadId, "hey", { id: "E" });
    await words(t, threadId, "how long left", { id: "D" });
    await settle(t);
    expect(model.calls).toBe(2);
    expect(await shown(t, threadId)).not.toContain("assistant: About twenty seconds.");
  });

  test("newer partial words replace the speculative reply, and the final words keep the newer one", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ delay: 5_000, answer: [say("What's what?")] }, { delay: 1_000, answer: [say("Lunges next.")] }]);
    await words(t, threadId, "what's", { partial: true, id: "D" });
    await pumpUntil(async () => model.calls === 1, "first draft reply");
    await words(t, threadId, "what's next", { partial: true, id: "D" });
    await pumpUntil(async () => model.calls === 2, "second draft reply");
    await words(t, threadId, "what's next", { id: "D" });
    await settle(t);
    expect(model.calls).toBe(2);
    expect(await shown(t, threadId)).toEqual(["user: what's next", "assistant: Lunges next."]);
  });

  test("different final words: the speculative reply is cancelled and the words get a call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ delay: 5_000, answer: [say("Ten what?")] }, [say("Ten squats at 135, logged.")]]);
    await words(t, threadId, "log ten", { partial: true, id: "D" });
    await pumpUntil(async () => model.calls === 1, "draft reply");
    await words(t, threadId, "log ten squats at 135", { id: "D" });
    await settle(t);
    expect(model.calls).toBe(2);
    expect(await shown(t, threadId)).toEqual(["user: log ten squats at 135", "assistant: Ten squats at 135, logged."]);
  });
});

describe("merging quick messages", () => {
  test("three messages in one advance make one model call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([[say("Going.")]]);
    await t.mutation(async (ctx) => {
      for (const w of ["wait", "stop", "ok go"]) await coach.streamText(ctx, { threadId }, { prompt: w, id: w });
    });
    await settle(t);
    expect(model.calls).toBe(1);
    expect(model.sent(0).filter((l) => l.startsWith("user:") && !l.includes("app_state"))).toEqual(["user: wait", "user: stop", "user: ok go"]);
  });

  test("'wait', 'stop', 'ok go' 300 ms apart: each restarts the reply, and one answer stands", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ delay: 2_000, answer: [say("A")] }, { delay: 2_000, answer: [say("B")] }, { delay: 2_000, answer: [say("Going.")] }]);
    for (const w of ["wait", "stop", "ok go"]) {
      await words(t, threadId, w);
      await vi.advanceTimersByTimeAsync(300);
    }
    await settle(t);
    expect(await shown(t, threadId)).toEqual(["user: wait", "user: stop", "user: ok go", "assistant: Going."]);
  });

  test("words after the coach began playing wait for its answer, then get the next call", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    model.set([{ perWordMs: 300, answer: [say("Squats first, three sets of eight, slow on the way down.")] }, [say("Then lunges.")]]);
    await words(t, threadId, "what's first");
    await pumpUntil(async () => model.calls === 1, "call starts");
    await vi.advanceTimersByTimeAsync(2_000);
    // The page reports the first sentence playing (talk.ts, played).
    expect(await t.mutation(async (ctx) => await coach.reportHeard(ctx, { threadId, chars: 1 }))).toBe(true);
    await words(t, threadId, "and then?");
    await settle(t);
    expect(model.calls).toBe(2);
    expect(await shown(t, threadId)).toEqual(["user: what's first", "assistant: Squats first, three sets of eight, slow on the way down.", "user: and then?", "assistant: Then lunges."]);
  });

  test("a stop event cuts the reply where they stopped listening", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([{ perWordMs: 200, answer: [say("Sixty seconds, hold it steady and breathe.")] }]);
    await words(t, threadId, "tell me");
    await pumpUntil(async () => model.calls === 1, "call starts");
    await vi.advanceTimersByTimeAsync(1_000);
    await t.mutation(internal.inbox.public.interruptAs, { userId, heard: 10 });
    await settle(t);
    expect(await shown(t, threadId)).toEqual(["user: tell me", "assistant: Sixty seco"]);
  });
});

describe("barge-in mid-answer", () => {
  // The coach streams "Squats first, three sets of eight, slow on the way down." one word every
  // 300 ms. The page reports the first sentence playing (talk.ts, played) and then, about half
  // way through it, that the user talked over it. Characters 0..HALF are what they heard.
  const ANSWER = "Squats first, three sets of eight, slow on the way down.";
  const HALF = "Squats first, three sets".length;
  const heardText = ANSWER.slice(0, HALF);

  async function bargeIn(stopWith: { heard?: number }) {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([{ perWordMs: 300, answer: [say(ANSWER)] }, [say("Twenty it is.")]]);
    await words(t, threadId, "what's first");
    await pumpUntil(async () => model.calls === 1, "call starts");
    await vi.advanceTimersByTimeAsync(3_000);
    await t.mutation(async (ctx) => await coach.reportHeard(ctx, { threadId, chars: 1 }));
    await t.mutation(async (ctx) => await coach.reportHeard(ctx, { threadId, chars: HALF }));
    await t.mutation(internal.inbox.public.interruptAs, { userId, ...stopWith });
    await words(t, threadId, "make it twenty");
    await settle(t);
    return { t, model, threadId };
  }

  test("the stop carries the heard position: the next prompt has exactly the heard words", async () => {
    const { t, model, threadId } = await bargeIn({ heard: HALF });
    expect(model.calls).toBe(2);
    const sent = model.sent(1).filter((l) => !l.startsWith("system") && !l.includes("app_state"));
    expect(sent).toEqual(["user: what's first", `assistant: ${heardText}`, "user: make it twenty"]);
    expect(await shown(t, threadId)).toEqual(["user: what's first", `assistant: ${heardText}`, "user: make it twenty", "assistant: Twenty it is."]);
  });

  test("a stop with no position uses the reported playback position", async () => {
    const { model } = await bargeIn({});
    expect(model.calls).toBe(2);
    const sent = model.sent(1).filter((l) => !l.startsWith("system") && !l.includes("app_state"));
    expect(sent).toEqual(["user: what's first", `assistant: ${heardText}`, "user: make it twenty"]);
  });
});

describe("prompt shape", () => {
  test("a timer cue during a call with tool calls stays out from between a call and its result", async () => {
    const t = setup();
    const model = scripted();
    const { threadId } = await start(t);
    // A bare logSet: the user heard nothing, so a call follows its result.
    model.set([{ delay: 1_000, answer: [call("c1", "logSet", { exercise: "Squat", reps: 5 })] }, [say("Five squats, logged.")]]);
    await words(t, threadId, "log five squats");
    await pumpUntil(async () => model.calls === 1, "call starts");
    await event(t, threadId, { event: "cue", text: "Ten seconds." });
    await settle(t);
    expect(model.calls).toBe(2);
    expect(model.state.violations).toEqual([]);
  });
});

describe("the final words from an action (public.sendFinalAs, coach.send)", () => {
  test("the draft's call runs in the action and becomes the reply: one call, with the app state last", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([[say("Ten pushups. Nice.")]]);
    await t.action(internal.inbox.public.sendFinalAs, { userId, text: "log ten pushups", clientMsgId: "F" });
    await settle(t);
    expect(model.calls).toBe(1);
    expect(model.sent(0).at(-1)).toBe("user: <app_state>");
    expect(await shown(t, threadId)).toEqual(["user: log ten pushups", "assistant: Ten pushups. Nice."]);
  });

  test("a partial's draft with the same words is kept, and the action starts nothing more", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([{ delay: 2_000, answer: [say("Ten pushups. Nice.")] }]);
    await words(t, threadId, "log ten pushups", { partial: true, id: "F" });
    await pumpUntil(async () => model.calls === 1, "draft starts");
    // coach.send waits for the running draft under the same id to end, on a timer (engine build
    // 267d392c); with fake timers the clock is pumped while the action runs.
    let ended = false;
    const sending = t.action(internal.inbox.public.sendFinalAs, { userId, text: "log ten pushups", clientMsgId: "F" }).finally(() => (ended = true));
    await pumpUntil(async () => ended, "sendFinalAs ends");
    await sending;
    await settle(t);
    expect(model.calls).toBe(1);
    expect(await shown(t, threadId)).toEqual(["user: log ten pushups", "assistant: Ten pushups. Nice."]);
  });

  test("a partial's draft with other words is replaced by the action's", async () => {
    const t = setup();
    const model = scripted();
    const { userId, threadId } = await start(t);
    model.set([{ delay: 5_000, answer: [say("Ten what?")] }, [say("Ten squats at 135, logged.")]]);
    await words(t, threadId, "log ten", { partial: true, id: "F" });
    await pumpUntil(async () => model.calls === 1, "draft starts");
    await t.action(internal.inbox.public.sendFinalAs, { userId, text: "log ten squats at 135", clientMsgId: "F" });
    await settle(t);
    expect(model.calls).toBe(2);
    expect(await shown(t, threadId)).toEqual(["user: log ten squats at 135", "assistant: Ten squats at 135, logged."]);
  });
});
