// Tools that wait for the phone, with a timeout: a prototype of the proposal's
// `awaitEvent(name, { timeout })` and `pending({ event, timeout })` tools.
//
// The turn's workflow creates a request and waits for the event `device:<toolCallId>`. The
// phone sees the request (live query), reads Apple Health, and answers. A scheduled timeout
// answers for it if it doesn't. Whichever comes first wins; the other does nothing, because
// both check and change the request in one transaction.

import { sendEvent } from "@convex-dev/workflow";
import { v, type Infer } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { postAppLine } from "./appLines";
import { cueClip } from "./coach";
import { LOOK_ASK } from "./voices";
import { requireUserId } from "./users";
import { recordTrace } from "./xray";
import { describe as describeHeartRate, FRESH_MS, latestHeartRate } from "./heartRate";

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

/** Called by the turn's workflow. Returns when the wait started. */
export const request = internalMutation({
  args: { turnId: v.id("turns"), toolCallId: v.string(), kind: v.string(), workflowId: v.string(), input: v.optional(v.any()) },
  returns: v.number(),
  handler: async (ctx, { turnId, toolCallId, kind, workflowId, input }) => {
    const existing = await ctx.db
      .query("deviceRequests")
      .withIndex("by_toolCall", (q) => q.eq("toolCallId", toolCallId))
      .first();
    if (existing) return existing.at;
    const t = await ctx.db.get(turnId);
    if (!t) throw new Error("turn not found");
    const at = Date.now();
    // A look's moment counts back from the user's last words in this turn, not from the tool
    // call: drafts, a held turn and the model's own time put the call seconds after they spoke,
    // and the phone then sent a picture of them already moving on.
    if (kind === "lookAtCamera") {
      const said = (await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", t.userId).gte("at", at - 120_000)).collect())
        .filter((m) => m.turnId === turnId && m.role === "user")
        .at(-1);
      const ago = typeof input?.secondsAgo === "number" ? Math.min(60, Math.max(0, input.secondsAgo)) : 0;
      input = { ...(input ?? {}), atMs: (said?.at ?? at) - ago * 1000 };
    }
    const requestId = await ctx.db.insert("deviceRequests", {
      userId: t.userId,
      turnId,
      workflowId,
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

export const vPicture = v.object({ data: v.string(), mediaType: v.string() });

async function settle(ctx: MutationCtx, r: Doc<"deviceRequests">, status: "answered" | "timedOut", text: string, picture?: Infer<typeof vPicture>) {
  await ctx.db.patch(r._id, { status, answer: text });
  await sendEvent(ctx, components.workflow, {
    workflowId: r.workflowId as any,
    name: `device:${r.toolCallId}`,
    value: { text, at: Date.now(), ...(picture ? { picture } : {}) },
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
    await recordTrace(ctx, { userId, key: r.turnId, kind: "note", label: "📷 The user allowed the coach to look", detail: { input: r.input } });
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
  returns: v.union(v.null(), v.object({ turnId: v.id("turns"), input: v.any() })),
  handler: async (ctx, { requestId, userId }) => {
    const r = await ctx.db.get(requestId);
    if (!r || r.userId !== userId || r.kind !== "lookAtCamera" || r.status !== "working") return null;
    return { turnId: r.turnId, input: r.input ?? {} };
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
