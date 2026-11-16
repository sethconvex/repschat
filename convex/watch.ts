// Watch links: the user shares their current session with someone, who opens /watch/<token> on
// the web and sees it live. Off until the user makes a link; one link at a time; it lasts
// three hours and can be revoked.
//
// The watcher sees only: the display name the user chose, the camera's body measurements
// (numbers; no picture ever reaches the server), what they're doing now (exercise, set, reps),
// and the transcript since the session started. Nothing else from the account.
//
// The watcher can type a note. It goes through conversation.sayFor like anything the user says,
// labeled as the watcher's, so the coach can pass it on.
//
//   npx convex run watch:createFor '{"userId": "..."}'     a link for testing

import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { sayFor } from "./conversation";
import { vPoseMeasures } from "./poseShape";
import { activeRun } from "./routineRun";
import { currentFor, describeSet } from "./training";
import { requireUserId } from "./users";

const LIFETIME_MS = 3 * 60 * 60 * 1000;
// A workout open longer than this isn't "the current session": the transcript starts at the link.
const SESSION_MAX_MS = 6 * 60 * 60 * 1000;
const POSE_FRESH_MS = 10_000;
const NOTE_MAX = 280;
const NAME_MAX = 40;
const NOTE_EVERY_MS = 10_000;
const NOTES_PER_LINK = 40;

/** SHA-256, hex. Tokens are kept only as this, so reading the table doesn't give live links. */
async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 32 random bytes, base64url. Made in an action: randomness in a mutation is seeded. */
function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A name as it's shown and put in the coach's thread: one short line, no brackets. */
const cleanName = (s: string | undefined, fallback: string) => {
  const t = (s ?? "").replace(/[\u0000-\u001f<>[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  return t || fallback;
};

/** The live link for a token, or null if it's unknown, revoked or expired. */
async function liveShare(ctx: QueryCtx, token: string): Promise<Doc<"watchShares"> | null> {
  if (token.length < 30 || token.length > 100) return null;
  const tokenHash = await sha256(token);
  const share = await ctx.db
    .query("watchShares")
    .withIndex("by_token", (q) => q.eq("tokenHash", tokenHash))
    .unique();
  if (!share || share.revokedAt !== undefined || share.expiresAt <= Date.now()) return null;
  return share;
}

// ---------- making and ending links (the user) ----------

const vMade = v.object({ token: v.string(), expiresAt: v.number() });

async function make(ctx: ActionCtx, userId: Id<"users">, displayName?: string): Promise<{ token: string; expiresAt: number }> {
  const token = newToken();
  const expiresAt: number = await ctx.runMutation(internal.watch.insertShare, {
    userId,
    tokenHash: await sha256(token),
    displayName: cleanName(displayName, "Athlete"),
  });
  return { token, expiresAt };
}

/** A link for the current session. The app keeps the token; the server can't show it again. */
export const create = action({
  args: { displayName: v.optional(v.string()) },
  returns: vMade,
  handler: async (ctx, { displayName }) => {
    // Typed for a different convex version than this one, so the action ctx is passed as any.
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await make(ctx, userId, displayName);
  },
});

/** For testing from the CLI. */
export const createFor = internalAction({
  args: { userId: v.id("users"), displayName: v.optional(v.string()) },
  returns: vMade,
  handler: async (ctx, { userId, displayName }) => await make(ctx, userId, displayName),
});

/** Ends the user's other links and makes this one. Returns when it expires. */
export const insertShare = internalMutation({
  args: { userId: v.id("users"), tokenHash: v.string(), displayName: v.string() },
  returns: v.number(),
  handler: async (ctx, { userId, tokenHash, displayName }) => {
    const now = Date.now();
    await revokeAll(ctx, userId, now);
    const { workout } = await currentFor(ctx, userId);
    const since = workout && now - workout.startedAt < SESSION_MAX_MS ? workout.startedAt : now;
    const expiresAt = now + LIFETIME_MS;
    await ctx.db.insert("watchShares", { userId, tokenHash, displayName, since, createdAt: now, expiresAt, notes: 0 });
    return expiresAt;
  },
});

async function revokeAll(ctx: { db: any }, userId: Id<"users">, now: number) {
  const recent: Doc<"watchShares">[] = await ctx.db
    .query("watchShares")
    .withIndex("by_user_created", (q: any) => q.eq("userId", userId).gte("createdAt", now - LIFETIME_MS))
    .take(50);
  let n = 0;
  for (const s of recent)
    if (s.revokedAt === undefined && s.expiresAt > now) {
      await ctx.db.patch(s._id, { revokedAt: now });
      n++;
    }
  return n;
}

/** Stop sharing: every live link of the user stops working at once. */
export const revoke = mutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => await revokeAll(ctx, await requireUserId(ctx), Date.now()),
});

/** The user's live link, for the app's "sharing until 9:40" (not the token). */
export const mine = query({
  args: {},
  returns: v.union(v.null(), v.object({ displayName: v.string(), expiresAt: v.number(), notes: v.number() })),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const now = Date.now();
    const s = (
      await ctx.db
        .query("watchShares")
        .withIndex("by_user_created", (q) => q.eq("userId", userId).gte("createdAt", now - LIFETIME_MS))
        .order("desc")
        .take(10)
    ).find((s) => s.revokedAt === undefined && s.expiresAt > now);
    return s ? { displayName: s.displayName, expiresAt: s.expiresAt, notes: s.notes } : null;
  },
});

// ---------- watching (anyone with the link) ----------

const vNow = v.object({
  // A routine step, a running countdown or stopwatch, or the last set: whichever is happening.
  exercise: v.union(v.string(), v.null()),
  set: v.union(v.number(), v.null()),
  sets: v.union(v.number(), v.null()),
  step: v.union(v.null(), v.object({ n: v.number(), of: v.number(), routine: v.string(), status: v.string() })),
  timer: v.union(v.null(), v.object({ label: v.string(), endsAt: v.number() })),
  stopwatchSince: v.union(v.number(), v.null()),
  setsToday: v.number(),
  lastSet: v.union(v.null(), v.object({ text: v.string(), at: v.number() })),
});

/** Everything but the camera: the camera changes every second, so it's its own query (pose). */
export const view = query({
  args: { token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      displayName: v.string(),
      expiresAt: v.number(),
      now: vNow,
      transcript: v.array(
        v.object({ role: v.union(v.literal("user"), v.literal("coach")), text: v.string(), at: v.number(), from: v.union(v.string(), v.null()) }),
      ),
    }),
  ),
  handler: async (ctx, { token }) => {
    const share = await liveShare(ctx, token);
    if (!share) return null;
    const { userId } = share;
    const cur = await currentFor(ctx, userId);
    const run = await activeRun(ctx, userId);
    const it = run?.items[run.item];
    const timer = cur.timers.find((t) => t.status === "running" && t.endsAt > Date.now()) ?? null;
    const watch = cur.activities[0] ?? null;
    const last = cur.sets.length ? cur.sets[cur.sets.length - 1] : null;
    const now = {
      exercise: it?.exercise ?? timer?.exercise ?? watch?.exercise ?? last?.exercise ?? null,
      set: it ? run!.set + 1 : null,
      sets: it ? (it.sets ?? 1) : null,
      step: run && it ? { n: run.item + 1, of: run.items.length, routine: run.name, status: run.status } : null,
      timer: timer ? { label: timer.label, endsAt: timer.endsAt } : null,
      stopwatchSince: watch?.startedAt ?? null,
      setsToday: cur.sets.length,
      lastSet: last ? { text: describeSet(last), at: last.at } : null,
    };
    const transcript = (
      await ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", share.since))
        .order("desc")
        .take(40)
    )
      .reverse()
      .map((m) => ({ role: m.role, text: m.text, at: m.at, from: m.from ?? null }));
    return { displayName: share.displayName, expiresAt: share.expiresAt, now, transcript };
  },
});

/** The camera's latest body measurements, while it's on and recent. Never the debug points. */
export const pose = query({
  args: { token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      at: v.number(),
      seen: v.boolean(),
      missing: v.array(v.string()),
      measures: vPoseMeasures,
      reps: v.union(v.null(), v.object({ signal: v.string(), count: v.number(), low: v.number(), high: v.number() })),
      lastSet: v.union(v.null(), v.object({ signal: v.string(), count: v.number() })),
    }),
  ),
  handler: async (ctx, { token }) => {
    const share = await liveShare(ctx, token);
    if (!share) return null;
    const row = await ctx.db
      .query("poseReadings")
      .withIndex("by_user", (q) => q.eq("userId", share.userId))
      .unique();
    // Readings from before the link was made aren't part of what was shared.
    if (!row?.on || !row.reading || row.at < share.createdAt || Date.now() - row.at > POSE_FRESH_MS) return null;
    const r = row.reading;
    return {
      at: row.at,
      seen: r.seen,
      missing: r.missing,
      measures: r.measures,
      reps: r.reps ? { signal: r.reps.signal, count: r.reps.count, low: r.reps.low, high: r.reps.high } : null,
      lastSet: r.lastSet ? { signal: r.lastSet.signal, count: r.lastSet.count } : null,
    };
  },
});

/**
 * A note from the watcher. It reaches the coach through the normal message path, as the
 * watcher's words, and the coach decides whether to pass it on.
 */
export const note = mutation({
  args: { token: v.string(), name: v.string(), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, name, text }) => {
    const share = await liveShare(ctx, token);
    if (!share) throw new ConvexError("This link has ended.");
    const body = text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
    if (!body) throw new ConvexError("Empty note.");
    const now = Date.now();
    if (share.lastNoteAt !== undefined && now - share.lastNoteAt < NOTE_EVERY_MS) throw new ConvexError("One note every ten seconds.");
    if (share.notes >= NOTES_PER_LINK) throw new ConvexError("This link has sent all the notes it can.");
    await ctx.db.patch(share._id, { notes: share.notes + 1, lastNoteAt: now });
    // Played the way the user's own app last asked for replies (streamed or whole).
    const lastTurn = await ctx.db
      .query("turns")
      .withIndex("by_user_status", (q) => q.eq("userId", share.userId).eq("status", "done"))
      .order("desc")
      .first();
    await sayFor(ctx, share.userId, { text: body, from: cleanName(name, "A friend"), stream: lastTurn?.streams ?? false });
    return null;
  },
});
