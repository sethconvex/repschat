// A link to one workout for the user's trainer or anyone else: "send an overview of today's
// session to my trainer". The coach's shareWorkout tool saves what the workout holds now (its
// focus, routine, and each exercise's sets) with a note in the user's words, and a button under
// its reply sends the link. /session/<token> (web/src/Session.tsx) shows that copy and nothing
// else of their account. Before this the coach had only routine links, and on 2026-11-26 sent
// the trainer a link to the routine instead of the session.

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, query, type QueryCtx } from "./_generated/server";
import { dayLabel, describeSet, localDay } from "./training";
import { durationWords } from "./units";

const SITE = process.env.SITE_URL ?? "https://reps.chat";
const LIFETIME_MS = 60 * 24 * 60 * 60 * 1000;

async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const clean = (s: string | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** The workout to share: the one on `day` (the user's YYYY-MM-DD), else the latest with sets. */
async function workoutFor(ctx: QueryCtx, userId: Id<"users">, day: string | undefined, offset: number | undefined) {
  const recent = await ctx.db.query("workouts").withIndex("by_user_started", (q) => q.eq("userId", userId)).order("desc").take(30);
  for (const w of recent) {
    if (day && localDay(w.startedAt, offset) !== day) continue;
    const sets = await ctx.db.query("sets").withIndex("by_workout", (q) => q.eq("workoutId", w._id)).collect();
    if (sets.length) return { workout: w, sets };
  }
  return null;
}

/**
 * Each exercise once, in the order first done, with its sets. A left side followed by the same
 * right side is one set: "Side plank: 1 min each side, 45 sec each side".
 */
function exerciseLines(sets: Doc<"sets">[]) {
  const groups = new Map<string, Doc<"sets">[]>();
  for (const s of [...sets].sort((a, b) => a.at - b.at)) groups.set(s.exercise, [...(groups.get(s.exercise) ?? []), s]);
  const measure = (r: Doc<"sets">) => describeSet({ ...r, exercise: "", side: undefined }).trim();
  return [...groups].map(([exercise, rows]) => {
    const out: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const next = rows[i + 1];
      if (r.side === "left" && next?.side === "right" && measure(r) === measure(next)) {
        out.push(`${measure(r) || "done"} each side`);
        i++;
      } else out.push(describeSet({ ...r, exercise: "" }).trim() || "done");
    }
    return { exercise, sets: out };
  });
}

/** The coach's shareWorkout tool: save the workout's overview and put a send button under the reply. */
export const toolShareWorkout = internalMutation({
  args: {
    userId: v.id("users"),
    // The tool call the button belongs to (convex/inbox/tools.ts): the chat shows the button
    // under that call's reply.
    toolCallId: v.string(),
    toName: v.optional(v.string()),
    note: v.optional(v.string()),
    day: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { userId, toolCallId, toName, note, day }) => {
    const user = await ctx.db.get(userId);
    const found = await workoutFor(ctx, userId, day, user?.utcOffsetMin);
    if (!found) return `Failed: no workout with logged sets${day ? ` on ${day}` : ""} to share.`;
    const { workout, sets } = found;
    const routine = workout.routineId ? await ctx.db.get(workout.routineId) : null;
    const end = workout.endedAt ?? Math.max(...sets.map((s) => s.at));
    const name = (user?.facts ?? []).map((f) => f.match(/^Their name is ([\p{L}'-]+)/u)?.[1]).find(Boolean);
    const token = newToken();
    const to = clean(toName, 40);
    await ctx.db.insert("workoutShares", {
      userId,
      workoutId: workout._id,
      tokenHash: await sha256(token),
      expiresAt: Date.now() + LIFETIME_MS,
      ...(name ? { fromName: name } : {}),
      ...(to ? { toName: to } : {}),
      ...(clean(note, 1000) ? { note: clean(note, 1000) } : {}),
      day: new Date(workout.startedAt + (user?.utcOffsetMin ?? 0) * 60_000).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }),
      ...(workout.focus ? { focus: workout.focus } : {}),
      ...(routine ? { routineName: routine.name } : {}),
      ...(end - workout.startedAt >= 60_000 ? { length: durationWords(Math.round((end - workout.startedAt) / 60_000) * 60) } : {}),
      exercises: exerciseLines(sets),
    });
    const label = to ? `Send to ${to}` : "Send the overview";
    await ctx.db.insert("callShares", { toolCallId, url: `${SITE}/session/${token}`, label });
    const when = dayLabel(localDay(workout.startedAt, user?.utcOffsetMin), Date.now(), user?.utcOffsetMin);
    return `Made an overview of the workout from ${when}: ${exerciseLines(sets).length} exercises as logged now. A "${label}" button is under your reply; they send it themselves. Don't read the link out.`;
  },
});

async function findShare(ctx: QueryCtx, token: string): Promise<Doc<"workoutShares"> | null> {
  if (!/^[\w-]{20,64}$/.test(token)) return null;
  const hash = await sha256(token);
  const s = await ctx.db.query("workoutShares").withIndex("by_token", (q) => q.eq("tokenHash", hash)).first();
  return s && s.expiresAt > Date.now() ? s : null;
}

const vPage = v.object({
  fromName: v.union(v.string(), v.null()),
  toName: v.union(v.string(), v.null()),
  note: v.union(v.string(), v.null()),
  day: v.string(),
  focus: v.union(v.string(), v.null()),
  routineName: v.union(v.string(), v.null()),
  length: v.union(v.string(), v.null()),
  exercises: v.array(v.object({ exercise: v.string(), sets: v.array(v.string()) })),
});

/** The page at /session/<token>: the saved copy only, or null once it's expired or unknown. */
export const page = query({
  args: { token: v.string() },
  returns: v.union(v.null(), vPage),
  handler: async (ctx, { token }) => {
    const s = await findShare(ctx, token);
    if (!s) return null;
    return {
      fromName: s.fromName ?? null,
      toName: s.toName ?? null,
      note: s.note ?? null,
      day: s.day,
      focus: s.focus ?? null,
      routineName: s.routineName ?? null,
      length: s.length ?? null,
      exercises: s.exercises,
    };
  },
});

/** The link preview (convex/http.ts). */
export const card = internalQuery({
  args: { token: v.string() },
  returns: v.union(v.null(), v.object({ title: v.string(), description: v.string() })),
  handler: async (ctx, { token }) => {
    const s = await findShare(ctx, token);
    if (!s) return null;
    const who = s.fromName ? `${s.fromName}'s` : "A";
    return {
      title: `${who} workout, ${s.day}`,
      description: s.exercises.map((e) => e.exercise).slice(0, 6).join(", "),
    };
  },
});
