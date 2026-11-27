// Requests to the phone, with a timeout: the coach's lookAtCamera and readHeartRate handle tools
// (convex/inbox/handles.ts, askPhone) open one. The phone sees it (live query), reads Apple
// Health or asks to send pictures, and answers. A scheduled timeout answers for it if it
// doesn't. Whichever comes first wins; the other does nothing, because both check and change
// the request in one transaction. The outcome goes to the coach's thread with coach.complete.

import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { postAppLine } from "./appLines";
import { cueClip } from "./coach";
import { LOOK_ASK } from "./voices";
import { requireUserId } from "./users";
import { recordTrace } from "./xray";
import { describe as describeHeartRate, FRESH_MS, latestHeartRate } from "./heartRate";
import { phoneOutcome, postHandleOutcome, requestState } from "./inbox/handles";

const TIMEOUT_MS = 30_000;

const PROMPTS: Record<string, string> = {
  readHeartRate: "Coach is asking for your heart rate",
  lookAtCamera: "Coach is asking to look at your camera",
};

/** Users whose coach may ask to see camera pictures (lookAtCamera): COACH_PHOTO_USERS, comma-separated IDs. */
export function picturesAllowed(userId: string) {
  return (process.env.COACH_PHOTO_USERS ?? "").split(",").map((s) => s.trim()).includes(userId);
}

// After the user says yes, how long the phone has to send the pictures and the server to look.
const WORKING_MS = 60_000;

/** Opens a request for a coach tool call (inbox/handles.ts, askPhone). Returns when it started. */
export const request = internalMutation({
  args: { userId: v.id("users"), threadId: v.string(), toolCallId: v.string(), kind: v.string(), input: v.optional(v.any()) },
  returns: v.number(),
  handler: async (ctx, { userId, threadId, toolCallId, kind, input }) => {
    const existing = await ctx.db
      .query("deviceRequests")
      .withIndex("by_toolCall", (q) => q.eq("toolCallId", toolCallId))
      .first();
    if (existing) return existing.at;
    const t = { userId };
    const at = Date.now();
    // A look's moment counts back from the user's last words in this turn, not from the tool
    // call: drafts, a held turn and the model's own time put the call seconds after they spoke,
    // and the phone then sent a picture of them already moving on.
    if (kind === "lookAtCamera") {
      // When the words this reply answers arrived (inbox/rules.ts, writeTurn).
      const turn = threadId ? await ctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique() : null;
      const saidAt = turn?.at !== undefined && turn.at > at - 120_000 ? turn.at : at;
      const ago = typeof input?.secondsAgo === "number" ? Math.min(60, Math.max(0, input.secondsAgo)) : 0;
      input = { ...(input ?? {}), atMs: saidAt - ago * 1000 };
    }
    const requestId = await ctx.db.insert("deviceRequests", {
      userId: t.userId,
      threadId,
      toolCallId,
      kind,
      ...(input !== undefined ? { input } : {}),
      status: "waiting",
      at,
      expiresAt: at + TIMEOUT_MS,
    });
    if (kind === "lookAtCamera" && !picturesAllowed(t.userId)) {
      const r = (await ctx.db.get(requestId))!;
      await settle(ctx, r, "answered", "Looking at camera pictures isn't turned on for this user. Coach from the joint numbers in the state instead.");
      return at;
    }
    // The app asks out loud, beside the Allow card, so the model's reply only says it'd like
    // to look. When the model asked itself, the ask and what it saw ran together in one reply.
    if (kind === "lookAtCamera") await ctx.scheduler.runAfter(0, internal.device.askToLook, { requestId });
    // A fresh reading from the watch answers now; the workflow keeps the event until it waits.
    const hr = kind === "readHeartRate" ? await latestHeartRate(ctx, t.userId) : null;
    if (hr && at - hr.at < FRESH_MS) {
      const r = (await ctx.db.get(requestId))!;
      await settle(ctx, r, "answered", `Heart rate: ${describeHeartRate(hr, at)}.`);
      return at;
    }
    await ctx.scheduler.runAfter(TIMEOUT_MS, internal.device.expire, { requestId });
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

export const vPicture = v.object({ data: v.string(), mediaType: v.string() });

/**
 * The request's outcome, posted to the coach's thread (handles.ts, postHandleOutcome). `picture`
 * is dropped: the outcome is text, so the model can't be shown the picture itself, only what
 * camera.ts saw in it (PRESSURE-TEST.md).
 */
async function settle(ctx: MutationCtx, r: Doc<"deviceRequests">, status: "answered" | "timedOut", text: string, _picture?: Infer<typeof vPicture>) {
  await ctx.db.patch(r._id, { status, answer: text });
  const now = { ...r, status, answer: text };
  if (!r.threadId) return;
  await postHandleOutcome(ctx, {
    threadId: r.threadId,
    toolCallId: r.toolCallId,
    tool: r.kind,
    status: "phoneRequestStatus",
    handle: { requestId: r.toolCallId },
    result: requestState(now),
  });
  await phoneOutcome(ctx, now);
}

/** Answer every waiting request of this kind for the user (a reading arrived from the watch). */
export async function answerWaiting(ctx: MutationCtx, userId: Doc<"deviceRequests">["userId"], kind: string, text: string) {
  const rows = await ctx.db
    .query("deviceRequests")
    .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "waiting"))
    .take(10);
  for (const r of rows) if (r.kind === kind) await settle(ctx, r, "answered", text);
}

/**
 * The user said yes to showing the coach camera pictures (camera.ts): the request stops timing
 * out on the 30-second clock while the phone sends them, and gets a longer one of its own.
 */
export const allow = mutation({
  args: { requestId: v.id("deviceRequests") },
  returns: v.boolean(),
  handler: async (ctx, { requestId }) => allowFor(ctx, await requireUserId(ctx), requestId),
});

export const allowAs = internalMutation({
  args: { userId: v.id("users"), requestId: v.id("deviceRequests") },
  returns: v.boolean(),
  handler: async (ctx, { userId, requestId }) => allowFor(ctx, userId, requestId),
});

async function allowFor(ctx: MutationCtx, userId: Id<"users">, requestId: Id<"deviceRequests">): Promise<boolean> {
  {
    const r = await ctx.db.get(requestId);
    if (!r || r.userId !== userId) throw new Error("Not found");
    if (r.status !== "waiting" || r.kind !== "lookAtCamera") return false;
    await ctx.db.patch(r._id, { status: "working", expiresAt: Date.now() + WORKING_MS });
    await ctx.scheduler.runAfter(WORKING_MS, internal.device.expire, { requestId });
    return true;
  }
}

/** What the server found in the pictures (camera.ts, look), as the tool's result. */
export const answer = internalMutation({
  args: { requestId: v.id("deviceRequests"), text: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { requestId, text }) => {
    const r = await ctx.db.get(requestId);
    if (!r || r.status !== "working") return false;
    await settle(ctx, r, "answered", text.slice(0, 2000));
    return true;
  },
});

/** A camera look's answer: the picture itself, for the coach to see (camera.ts). */
export const answerLook = internalMutation({
  args: { requestId: v.id("deviceRequests"), text: v.string(), picture: vPicture },
  returns: v.boolean(),
  handler: async (ctx, { requestId, text, picture }) => {
    const r = await ctx.db.get(requestId);
    if (!r || r.status !== "working") return false;
    await settle(ctx, r, "answered", text, picture);
    return true;
  },
});

/** A request the camera look may answer: this user's, allowed, and still open. */
export const forLook = internalQuery({
  args: { requestId: v.id("deviceRequests"), userId: v.id("users") },
  returns: v.union(v.null(), v.object({ input: v.any() })),
  handler: async (ctx, { requestId, userId }) => {
    const r = await ctx.db.get(requestId);
    if (!r || r.userId !== userId || r.kind !== "lookAtCamera" || r.status !== "working") return null;
    return { input: r.input ?? {} };
  },
});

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
    // A request the user allowed has its own, later timeout (allow); this one is for the wait.
    if (!r || (r.status !== "waiting" && r.status !== "working") || Date.now() < r.expiresAt - 1000) return null;
    await settle(
      ctx,
      r,
      "timedOut",
      r.status === "working"
        ? "The user allowed it, but the pictures didn't arrive in time. Tell the user you couldn't look."
        : r.kind === "lookAtCamera"
          ? "The user didn't answer whether you may look. Don't look; carry on without it."
          : `The phone didn't answer within ${TIMEOUT_MS / 1000} seconds. Tell the user you couldn't get it.`,
    );
    return null;
  },
});

/** What the phone is being asked for right now. */
export const pending = query({
  args: {},
  returns: v.array(v.object({ _id: v.id("deviceRequests"), kind: v.string(), at: v.number(), expiresAt: v.number(), input: v.optional(v.any()) })),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("deviceRequests")
      .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "waiting"))
      .take(10);
    return rows.map(({ _id, kind, at, expiresAt, input }) => ({ _id, kind, at, expiresAt, ...(input !== undefined ? { input } : {}) }));
  },
});

/** Say the camera ask (`LOOK_ASK`) in the user's voice while the look still waits for an answer. */
export const askToLook = internalAction({
  args: { requestId: v.id("deviceRequests") },
  returns: v.null(),
  handler: async (ctx, { requestId }) => {
    const userId = await ctx.runQuery(internal.device.waitingFor, { requestId });
    if (!userId) return null;
    const voiceId: string | null = await ctx.runQuery(internal.users.voiceOf, { userId });
    const audioUrl = await cueClip(ctx, voiceId, LOOK_ASK).catch(() => null);
    await ctx.runMutation(internal.device.postAsk, { requestId, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});

/** The user of a camera look still waiting for their yes, or null once it's answered. */
export const waitingFor = internalQuery({
  args: { requestId: v.id("deviceRequests") },
  returns: v.union(v.id("users"), v.null()),
  handler: async (ctx, { requestId }) => {
    const r = await ctx.db.get(requestId);
    return r?.status === "waiting" ? r.userId : null;
  },
});

export const postAsk = internalMutation({
  args: { requestId: v.id("deviceRequests"), audioUrl: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { requestId, audioUrl }) => {
    const r = await ctx.db.get(requestId);
    // Answered while the clip was made (they tapped Allow): nothing to ask.
    if (r?.status !== "waiting") return null;
    await postAppLine(ctx, r.userId, { text: LOOK_ASK, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});
