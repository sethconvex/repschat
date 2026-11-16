// The coach looking at camera pictures (agent.ts, lookAtCamera). The phone keeps the last minute
// of small pictures while the camera is on. When the coach asks, the phone asks the user, and
// only after they say yes or tap Allow (device.ts, allow) does it upload the pictures asked for.
// One picture per look goes to the coach itself, as the tool's result, and stays in the
// conversation. Storage keeps it a week so the X-ray can show what the coach saw (xray.ts).

import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, type ActionCtx } from "./_generated/server";
import { requireUserId } from "./users";

const MAX_FRAMES = 8;

/** Where the phone uploads one picture, once the user has allowed it. */
export const uploadUrl = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    await requireUserId(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/** Only pictures just uploaded for this: a JPEG from the last two minutes, so no other file is read or deleted. */
export const freshPictures = internalQuery({
  args: { ids: v.array(v.id("_storage")) },
  returns: v.boolean(),
  handler: async (ctx, { ids }) => {
    for (const id of ids) {
      const f = await ctx.db.system.get(id);
      if (!f || f.contentType !== "image/jpeg" || Date.now() - f._creationTime > 120_000) return false;
    }
    return true;
  },
});

/**
 * The pictures the user allowed, with how many seconds before now each was taken. Hands the one
 * nearest the moment asked for to the waiting turn and deletes the rest.
 */
export const look = action({
  args: {
    requestId: v.id("deviceRequests"),
    frames: v.array(v.object({ storageId: v.id("_storage"), secondsAgo: v.number() })),
  },
  returns: v.boolean(),
  handler: async (ctx, { requestId, frames }): Promise<boolean> => {
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await lookFor(ctx, userId, requestId, frames);
  },
});

/** The same as the phone's call, for a given user: `npx convex run camera:lookAs` in tests. */
export const lookAs = internalAction({
  args: { userId: v.id("users"), requestId: v.id("deviceRequests"), frames: v.array(v.object({ storageId: v.id("_storage"), secondsAgo: v.number() })) },
  returns: v.boolean(),
  handler: async (ctx, { userId, requestId, frames }): Promise<boolean> => lookFor(ctx, userId, requestId, frames),
});

const KEEP_FOR_XRAY_MS = 7 * 24 * 60 * 60 * 1000;

/** A week after a look: delete its pictures. */
export const forget = internalMutation({
  args: { ids: v.array(v.id("_storage")) },
  returns: v.null(),
  handler: async (ctx, { ids }) => {
    for (const id of ids) if (await ctx.db.system.get(id)) await ctx.storage.delete(id);
    return null;
  },
});

async function lookFor(
  ctx: ActionCtx,
  userId: Id<"users">,
  requestId: Id<"deviceRequests">,
  frames: Array<{ storageId: Id<"_storage">; secondsAgo: number }>,
): Promise<boolean> {
  if (frames.length > MAX_FRAMES || !(await ctx.runQuery(internal.camera.freshPictures, { ids: frames.map((f) => f.storageId) }))) {
    throw new Error("Not pictures for this");
  }
  const r: { turnId: Id<"turns">; input: any } | null = await ctx.runQuery(internal.device.forLook, { requestId, userId });
  // One picture per look: the one nearest the moment asked for (device.ts sets atMs from when the
  // user spoke). An older phone sends several.
  const want = typeof r?.input?.atMs === "number" ? (Date.now() - r.input.atMs) / 1000 : typeof r?.input?.secondsAgo === "number" ? r.input.secondsAgo : 0;
  const chosen = r ? [...frames].sort((a, b) => Math.abs(a.secondsAgo - want) - Math.abs(b.secondsAgo - want))[0] : undefined;
  await Promise.allSettled(frames.filter((f) => f !== chosen).map((f) => ctx.storage.delete(f.storageId)));
  if (!r) return false;
  const blob = chosen ? await ctx.storage.get(chosen.storageId) : null;
  if (!chosen || !blob) return await ctx.runMutation(internal.device.answer, { requestId, text: "No picture arrived. Tell the user you couldn't look." });
  // The coach itself sees the picture, in the tool result (turns.ts saveWaitResult). Kept a week
  // in storage too, so the X-ray can show it.
  await ctx.scheduler.runAfter(KEEP_FOR_XRAY_MS, internal.camera.forget, { ids: [chosen.storageId] });
  await ctx.runMutation(internal.xray.record, {
    userId,
    key: r.turnId,
    kind: "note",
    label: `📷 Camera picture from ${chosen.secondsAgo.toFixed(0)}s ago`,
    detail: JSON.stringify({ input: r.input, pictures: [chosen], how: "This picture goes to the coach with the tool result and stays in the conversation. Storage keeps it a week for this X-ray." }),
  });
  const text = `A camera picture from ${chosen.secondsAgo.toFixed(0)} seconds ago. Green lines and white dots are the skeleton the phone tracked: the angle and distance numbers in the state come from it, so where the body in the picture disagrees with them, go by the picture.`;
  return await ctx.runMutation(internal.device.answerLook, { requestId, text, picture: { data: toBase64(new Uint8Array(await blob.arrayBuffer())), mediaType: "image/jpeg" } });
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
