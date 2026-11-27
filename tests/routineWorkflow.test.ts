// A whole routine through the routine workflow (convex/inbox/routineWorkflow.ts), with fake
// timers: lines in order, pause and resume in the middle of a hold, "done" on a reps step, and
// stop. Lines go to spokenLines until the thread engine's coach.send replaces it.

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeFunctionReference } from "convex/server";
import type { Id } from "../convex/_generated/dataModel";
import { internal } from "../convex/_generated/api";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { threadOf } from "../convex/inbox/public";
import { newUser, setup, type T } from "./harness";

/** A user with a thread: the routine's lines go there. */
async function userWithThread(t: T) {
  const userId = await newUser(t);
  await t.run(async (ctx) => void (await threadOf(ctx as any, userId)));
  return userId;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const fn = (name: string) => makeFunctionReference<"mutation">(`inbox/routineWorkflow:${name}`) as any;

async function newRun(t: T, userId: Id<"users">, items: any[]) {
  return await t.run(async (ctx) =>
    ctx.db.insert("routineRuns", { userId, name: "Test", items, status: "preparing", item: 0, set: 0, lines: [], startedAt: Date.now() }),
  );
}
/** The lines the app said, as the coach's thread has them (appLines.ts, recordSpoken; handlers.ts, "cue"). */
async function lines(t: T, userId: Id<"users">) {
  const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 100));
  return page.page.flatMap((m: any) => (m.role === "assistant" ? m.parts.filter((p: any) => p.type === "text").map((p: any) => p.text) : []));
}
const sets = (t: T, userId: Id<"users">) =>
  t.run(async (ctx) => (await ctx.db.query("sets").collect()).filter((s) => s.userId === userId).map((s) => `${s.exercise}${s.durationSec ? ` ${s.durationSec}s` : ""}${s.reps ? ` x${s.reps}` : ""}`));
const run = (t: T, runId: Id<"routineRuns">) => t.run(async (ctx) => (await ctx.db.get(runId))!);

/** Moves fake time in 250 ms steps, letting scheduled functions and the workflow run. */
async function wait(ms: number) {
  for (let left = ms; left > 0; left -= 250) await vi.advanceTimersByTimeAsync(Math.min(250, left));
}
async function until(t: T, done: () => Promise<boolean>, what: string, maxMs = 120_000) {
  for (let e = 0; e <= maxMs; e += 250) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(250);
  }
  throw new Error(`${what} didn't happen within ${maxMs} ms`);
}

test("a whole routine: holds with rests, a pause mid-hold, then a reps step ended by 'done'", async () => {
  const t = setup();
  const userId = await userWithThread(t);
  const runId = await newRun(t, userId, [
    { exercise: "Plank", durationSec: 30, sets: 2, restSec: 15 },
    { exercise: "Push-up", reps: 10 },
  ]);
  await t.mutation(fn("start"), { runId });
  await until(t, async () => (await run(t, runId)).status === "running", "first hold starts");

  // Ten seconds into the first hold, pause for a minute: nothing moves on.
  await wait(10_000);
  expect(await t.mutation(fn("pause"), { runId })).toBe(true);
  await wait(60_000);
  expect((await run(t, runId)).status).toBe("paused");
  expect(await lines(t, userId)).toEqual(["First up: Plank.", "Paused."]);

  // Resume: the hold finishes its last twenty seconds, then the rest, the second set, the rest.
  expect(await t.mutation(fn("resume"), { runId })).toBe(true);
  await until(t, async () => (await run(t, runId)).status === "waiting", "the reps step waits for done", 200_000);
  expect(await lines(t, userId)).toEqual([
    "First up: Plank.",
    "Paused.",
    "Resuming.",
    "Rest 15 seconds.",
    "Set 2 of 2.",
    "Rest 15 seconds.",
    "Next: Push-up. Say done when you finish.",
  ]);

  // "Done", twice (the classifier and the button): the step ends once.
  expect(await t.mutation(fn("endStep"), { runId, how: "done" })).toBe(true);
  expect(await t.mutation(fn("endStep"), { runId, how: "done" })).toBe(false);
  await until(t, async () => (await run(t, runId)).status === "done", "the routine finishes");
  expect((await lines(t, userId)).at(-1)).toBe("That's the whole routine. Nice work.");
  // The first hold logs the thirty seconds held, not the minute it was paused.
  expect(await sets(t, userId)).toEqual(["Plank 30s", "Plank 30s", "Push-up x10"]);
}, 300_000);

test("stop in the middle: no more steps, and the step isn't logged", async () => {
  const t = setup();
  const userId = await userWithThread(t);
  const runId = await newRun(t, userId, [{ exercise: "Wall sit", durationSec: 45, sets: 3, restSec: 20 }]);
  await t.mutation(fn("start"), { runId });
  await until(t, async () => (await run(t, runId)).status === "running", "first hold starts");
  await wait(5_000);
  expect(await t.mutation(fn("endStep"), { runId, how: "stop" })).toBe(true);
  await until(t, async () => (await run(t, runId)).status === "stopped", "the routine stops");
  await wait(120_000);
  expect(await lines(t, userId)).toEqual(["First up: Wall sit.", "Routine stopped."]);
  expect(await sets(t, userId)).toEqual([]);
}, 300_000);

test("a reps step nobody finishes moves on after the wait, without logging it", async () => {
  const t = setup();
  const userId = await userWithThread(t);
  const runId = await newRun(t, userId, [{ exercise: "Squat", reps: 12 }, { exercise: "Plank", durationSec: 20 }]);
  await t.mutation(fn("start"), { runId });
  await until(t, async () => (await run(t, runId)).status === "done", "the routine finishes", 12 * 60_000);
  expect(await lines(t, userId)).toEqual(["First up: Squat. Say done when you finish.", "Next: Plank.", "That's the whole routine. Nice work."]);
  expect(await sets(t, userId)).toEqual(["Plank 20s"]);
}, 300_000);
