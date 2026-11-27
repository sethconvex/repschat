// A long thread: 600 exchanges (1,200+ events), then a summary. Times the reads the app makes on
// every turn and checks what the model is sent. convex-test counts no rows or bytes; those come
// from the dev deployment's logs (PRESSURE-TEST.md).

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { newUser, say, scripted, settle, setup } from "./harness";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("600 exchanges, then a summary: the page read stays small, the prompt shrinks", async () => {
  const t = setup();
  const model = scripted();
  const userId = await newUser(t);
  const N = 600;
  model.set(Array.from({ length: N + 2 }, (_, i) => [say(`Answer ${i}.`)]));
  const pageMs: number[] = [];
  const turnMs: number[] = [];
  for (let i = 0; i < N; i++) {
    const s = performance.now();
    await t.mutation(internal.inbox.public.sendAs, { userId, text: `message ${i}`, clientMsgId: `m${i}` });
    await settle(t);
    turnMs.push(performance.now() - s);
    if (i % 100 === 0 || i === N - 1) {
      const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
      const p = performance.now();
      const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 30));
      pageMs.push(performance.now() - p);
      expect(page.page.length).toBeLessThanOrEqual(50);
    }
  }
  const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
  const before = model.sent(N - 1).length;
  await t.mutation(async (ctx) => await coach.summarize(ctx, { threadId, text: "They did 600 sets of talking." }));
  await t.mutation(internal.inbox.public.sendAs, { userId, text: "after the summary", clientMsgId: "last" });
  await settle(t);
  const after = model.sent(N).length;
  const avg = (a: number[]) => Math.round(a.slice(-50).reduce((x, y) => x + y, 0) / Math.min(50, a.length));
  process.stderr.write(
    JSON.stringify({ promptLinesBefore: before, promptLinesAfter: after, firstTurnsMs: avg(turnMs.slice(0, 50)), lastTurnsMs: avg(turnMs), pageMs: pageMs.map(Math.round) }) + "\n",
  );
  expect(after).toBeLessThan(10);
  expect(model.state.violations).toEqual([]);
}, 600_000);
