import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { coach } from "../convex/inbox/coach";
import { latestMessages } from "../convex/inbox/thread";
import { newUser, say, scripted, settle, setup } from "./harness";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("a message gets one answer", async () => {
  const t = setup();
  const model = scripted();
  model.set([[say("Nice. Ready when you are.")]]);
  const userId = await newUser(t);
  await t.mutation(internal.inbox.public.sendAs, { userId, text: "hi coach", clientMsgId: "m1" });
  await settle(t);
  const threadId = (await t.query(internal.inbox.public.threadFor, { userId }))!;
  const page = await t.query(async (ctx) => await latestMessages(ctx, threadId, 30));
  expect(page.page.map((m) => [m.role, m.parts.map((p: any) => p.text ?? p.type).join("")])).toEqual([
    ["user", "hi coach"],
    ["assistant", "Nice. Ready when you are."],
  ]);
  expect(model.calls).toBe(1);
  expect(model.state.violations).toEqual([]);
});
