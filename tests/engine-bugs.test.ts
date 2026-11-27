// Engine bugs found by the coach port, as failing tests (PRESSURE-TEST.md). Each one passes
// once the engine is fixed. The engine in vendor/ isn't patched.

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { call, newUser, pumpUntil, say, scripted, settle, setup } from "./harness";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("a message sent while an answer streams is shown after that answer, where the next prompt has it", async () => {
  const t = setup();
  const model = scripted();
  const userId = await newUser(t);
  model.set([{ perWordMs: 200, answer: [say("Squats today. Keep your chest up and go slow.")] }, [say("Okay, lunges instead.")]]);
  await t.mutation(internal.inbox.public.sendAs, { userId, text: "what's first?", clientMsgId: "a" });
  await pumpUntil(async () => model.calls === 1, "first call starts");
  // Past the 1.5 s in which new words restart a reply that has played nothing (handlers.ts,
  // MERGE_MS), so the answer finishes and the words wait for it.
  await vi.advanceTimersByTimeAsync(1_700);
  await t.mutation(internal.inbox.public.sendAs, { userId, text: "actually lunges", clientMsgId: "b" });
  await settle(t);

  const prompt = model.sent(1).filter((l) => !l.startsWith("system:") && l !== "user: <app_state>");
  expect(prompt).toEqual(["user: what's first?", "assistant: Squats today. Keep your chest up and go slow.", "user: actually lunges"]);

  const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 30));
  const shown = page.page.map((m: any) => `${m.role}: ${m.parts.map((p: any) => p.text ?? "").join("")}`);
  // Fails on d920869a: the view puts "actually lunges" before the answer it interrupted.
  expect(shown).toEqual([...prompt, "assistant: Okay, lunges instead."]);
});

// Gap 14 on cb4e7d49: a follow-up held to show at the end (`t.reply({ at, early })`) showed
// before the end's "Time!" when the scheduler ran the end's wake late. On d970fa0c the end's own
// wake says "Time!" and commits the drafted follow-up (handlers.ts, timeUp), so a late scheduler
// only delays both. This delays every timer by LAG_MS to check that.
test("with the scheduler running late, 'Time!' still comes before the drafted follow-up", async () => {
  const LAG_MS = 40;
  const real = globalThis.setTimeout;
  const lagging = ((cb: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => real(cb, !ms ? ms : ms + LAG_MS, ...rest)) as typeof setTimeout;
  const t = setup();
  const model = scripted();
  const userId = await newUser(t);
  model.set([[say("A minute. Go."), call("c1", "startTimer", { seconds: 60, exercise: "Plank" })], [say("Nice hold. Rest a minute.")]]);
  await t.mutation(internal.inbox.public.sendAs, { userId, text: "minute plank", clientMsgId: "a" });
  globalThis.setTimeout = lagging;
  try {
    await pumpUntil(async () => model.calls === 2, "follow-up starts", 90_000);
    await settle(t);
  } finally {
    globalThis.setTimeout = real;
  }
  const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 30));
  const shown = page.page.map((m: any) => `${m.role}: ${m.parts.map((p: any) => p.text ?? "").join("")}`);
  expect(shown.slice(-3)).toEqual(["assistant: Ten seconds.", "assistant: Time!", "assistant: Nice hold. Rest a minute."]);
});
