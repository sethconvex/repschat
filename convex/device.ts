// Tools that wait for the phone, with a timeout: a prototype of the proposal's
// `awaitEvent(name, { timeout })` and `pending({ event, timeout })` tools.
//
// The turn's workflow creates a request and waits for the event `device:<toolCallId>`. The
// phone sees the request (live query), reads Apple Health, and answers. A scheduled timeout
// answers for it if it doesn't. Whichever comes first wins; the other does nothing, because
// both check and change the request in one transaction.

import { sendEvent } from "@convex-dev/workflow";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./users";
import { recordTrace } from "./xray";
import { describe as describeHeartRate, FRESH_MS, latestHeartRate } from "./heartRate";

const TIMEOUT_MS = 30_000;

const PROMPTS: Record<string, string> = {
  readHeartRate: "Coach is asking for your heart rate",
};

/** Called by the turn's workflow. Returns when the wait started. */
export const request = internalMutation({
  args: { turnId: v.id("turns"), toolCallId: v.string(), kind: v.string(), workflowId: v.string() },
  returns: v.number(),
  handler: async (ctx, { turnId, toolCallId, kind, workflowId }) => {
    const existing = await ctx.db
      .query("deviceRequests")
      .withIndex("by_toolCall", (q) => q.eq("toolCallId", toolCallId))
      .first();
    if (existing) return existing.at;
    const t = await ctx.db.get(turnId);
    if (!t) throw new Error("turn not found");
    const at = Date.now();
    const requestId = await ctx.db.insert("deviceRequests", {
      userId: t.userId,
      turnId,
      workflowId,
      toolCallId,
      kind,
      status: "waiting",
      at,
      expiresAt: at + TIMEOUT_MS,
    });
    // A fresh reading from the watch answers now; the workflow keeps the event until it waits.
    const hr = kind === "readHeartRate" ? await latestHeartRate(ctx, t.userId) : null;
    if (hr && at - hr.at < FRESH_MS) {
      const r = (await ctx.db.get(requestId))!;
      await settle(ctx, r, "answered", `Heart rate: ${describeHeartRate(hr, at)}.`);
      await recordTrace(ctx, { userId: t.userId, key: turnId, kind: "note", label: "⌚ Answered from the watch's live heart rate", detail: { toolCallId, bpm: hr.bpm, agoMs: at - hr.at } });
      return at;
    }
    await ctx.scheduler.runAfter(TIMEOUT_MS, internal.device.expire, { requestId });
    await recordTrace(ctx, {
      userId: t.userId,
      key: turnId,
      kind: "note",
      label: `⏸ Waiting for the phone (${kind}), up to ${TIMEOUT_MS / 1000}s`,
      detail: {
        toolCallId,
        event: `device:${toolCallId}`,
        how: "The workflow is parked on awaitEvent. Nothing runs, nothing is billed, until the phone answers or the timeout fires.",
      },
    });
    // Wake the phone if it's in a pocket (no-op without APNs keys).
    await ctx.scheduler.runAfter(0, internal.pushSend.toUser, {
      userId: t.userId,
      title: "Coach",
      body: `${PROMPTS[kind] ?? "Coach needs your phone"}. Open Coach to answer.`,
      thread: "requests",
    });
    return at;
  },
});

async function settle(ctx: MutationCtx, r: Doc<"deviceRequests">, status: "answered" | "timedOut", text: string) {
  await ctx.db.patch(r._id, { status, answer: text });
  await sendEvent(ctx, components.workflow, {
    workflowId: r.workflowId as any,
    name: `device:${r.toolCallId}`,
    value: { text, at: Date.now() },
  });
}

/** Answer every waiting request of this kind for the user (a reading arrived from the watch). */
export async function answerWaiting(ctx: MutationCtx, userId: Doc<"deviceRequests">["userId"], kind: string, text: string) {
  const rows = await ctx.db
    .query("deviceRequests")
    .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "waiting"))
    .take(10);
  for (const r of rows) if (r.kind === kind) await settle(ctx, r, "answered", text);
}

/** The phone's answer. Too late (after the timeout) does nothing. */
export const respond = mutation({
  args: { requestId: v.id("deviceRequests"), answer: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { requestId, answer }) => {
    const userId = await requireUserId(ctx);
    const r = await ctx.db.get(requestId);
    if (!r || r.userId !== userId) throw new Error("Not found");
    if (r.status !== "waiting") return false;
    await settle(ctx, r, "answered", answer.slice(0, 500));
    return true;
  },
});

export const expire = internalMutation({
  args: { requestId: v.id("deviceRequests") },
  returns: v.null(),
  handler: async (ctx, { requestId }) => {
    const r = await ctx.db.get(requestId);
    if (!r || r.status !== "waiting") return null;
    await settle(ctx, r, "timedOut", `The phone didn't answer within ${TIMEOUT_MS / 1000} seconds. Tell the user you couldn't get it.`);
    await recordTrace(ctx, {
      userId: r.userId,
      key: r.turnId,
      kind: "note",
      label: "⏱ Timed out: the phone never answered",
      detail: { toolCallId: r.toolCallId, how: "A scheduled timeout sent the event instead. If the phone answers now, nothing happens." },
    });
    return null;
  },
});

/** What the phone is being asked for right now. */
export const pending = query({
  args: {},
  returns: v.array(v.object({ _id: v.id("deviceRequests"), kind: v.string(), at: v.number(), expiresAt: v.number() })),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("deviceRequests")
      .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "waiting"))
      .take(10);
    return rows.map(({ _id, kind, at, expiresAt }) => ({ _id, kind, at, expiresAt }));
  },
});
