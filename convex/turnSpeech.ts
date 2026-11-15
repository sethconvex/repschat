// What a turn will say, recorded before it's needed.
//
// The model says its reply in the same response as its tool calls (coachPrompt.ts). That reply
// is recorded right away (`prepare`), while the workflow applies the writes, so the audio is
// usually ready by the time they're done. Whichever finishes last, the last write or the
// recording, posts the reply (`postIfReady`). If a write fails, the reply is never posted: the
// next model call is told those words weren't said (agent.ts, `unsaid`) and answers again.
//
// Writes can add a line of their own, said right after the reply ("New best: your longest
// plank yet."), for facts only the write knows. Those are recorded ahead the same way and
// posted after the reply, as app lines, so the model's thread has them too (appLines.ts).

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { postAppLine } from "./appLines";
import { speakText } from "./coach";
import { computeState, outcomeOf } from "./turns";
import { recordTrace } from "./xray";

const rowsOf = (ctx: MutationCtx, turnId: Id<"turns">) =>
  ctx.db.query("turnSpeech").withIndex("by_turn", (q) => q.eq("turnId", turnId)).collect();

async function add(ctx: MutationCtx, t: Doc<"turns">, kind: "reply" | "after" | "case", text: string, speak: boolean) {
  const rows = await rowsOf(ctx, t._id);
  if (rows.some((r) => r.kind === kind && r.text === text)) return;
  const id = await ctx.db.insert("turnSpeech", { turnId: t._id, userId: t.userId, kind, text, status: speak ? "recording" : "ready", at: Date.now() });
  if (speak) await ctx.scheduler.runAfter(0, internal.turnSpeech.record, { id });
}

/** The model just said its reply along with tool calls: record it while the writes run. */
export const prepare = internalMutation({
  args: { turnId: v.id("turns"), speak: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { turnId, speak }) => {
    const t = await ctx.db.get(turnId);
    if (!t || t.replied) return null;
    const { text } = await outcomeOf(ctx, t.threadId, t.promptMessageId, t.joinedIds);
    if (text) await add(ctx, t, "reply", text, speak !== false);
    return null;
  },
});

/** A sayIf case, recorded in case it's the one said. */
export async function addCaseLine(ctx: MutationCtx, t: Doc<"turns">, text: string) {
  await add(ctx, t, "case", text, true);
}

/** A line a write adds after the reply. */
export async function addAfterLine(ctx: MutationCtx, t: Doc<"turns">, text: string) {
  await add(ctx, t, "after", text, true);
}

export const get = internalQuery({
  args: { id: v.id("turnSpeech") },
  handler: async (ctx, { id }) => await ctx.db.get(id),
});

/** The recording for this turn's reply, if one was made ahead. */
export const forReply = internalQuery({
  args: { turnId: v.id("turns"), text: v.string() },
  handler: async (ctx, { turnId, text }) =>
    (await ctx.db.query("turnSpeech").withIndex("by_turn", (q) => q.eq("turnId", turnId)).collect()).find((r) => r.kind !== "after" && r.text === text) ?? null,
});

export const record = internalAction({
  args: { id: v.id("turnSpeech") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.runQuery(internal.turnSpeech.get, { id });
    if (!row) return null;
    const voice = await ctx.runQuery(internal.users.voiceOf, { userId: row.userId });
    const started = Date.now();
    const audioUrl = await speakText(ctx, row.text, voice, row.userId);
    await ctx.runMutation(internal.turnSpeech.recorded, { id, ms: Date.now() - started, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});

export const recorded = internalMutation({
  args: { id: v.id("turnSpeech"), ms: v.number(), audioUrl: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { id, ms, audioUrl }) => {
    const row = await ctx.db.get(id);
    if (!row) return null;
    await ctx.db.patch(id, { status: audioUrl ? "ready" : "failed", ...(audioUrl ? { audioUrl } : {}) });
    await recordTrace(ctx, {
      userId: row.userId,
      key: row.turnId,
      kind: "speech",
      label: `${row.kind === "reply" ? "Reply" : row.kind === "case" ? "Case" : "Line after the reply"} recorded ahead${audioUrl ? "" : " (failed, phone voice)"}`,
      ms,
      detail: { text: row.text, audioUrl, how: "Recorded while the writes ran, so it's ready when they're done." },
    });
    if (row.kind !== "after") await postIfReady(ctx, row.turnId);
    else await postAfterLines(ctx, row.turnId);
    return null;
  },
});

/** Post the reply recorded ahead once the turn is done, its writes went through, and the audio is ready. */
export async function postIfReady(ctx: MutationCtx, turnId: Id<"turns">) {
  const t = await ctx.db.get(turnId);
  if (!t || t.replied) return;
  if ((await computeState(ctx, t)).kind !== "done") return;
  const o = await outcomeOf(ctx, t.threadId, t.promptMessageId, t.joinedIds);
  const row = (await rowsOf(ctx, turnId)).find((r) => r.kind !== "after" && r.text === o.text && r.status !== "recording");
  if (!row) return;
  const posted = await ctx.runMutation(internal.training.saveReply, {
    turnId,
    replyTo: t.replyTo,
    text: o.text,
    actions: o.actions,
    ...(o.shows.length ? { shows: o.shows } : {}),
    ...(row.audioUrl ? { audioUrl: row.audioUrl } : {}),
    ...(o.fromCase ? { fromCase: o.fromCase } : {}),
  });
  if (posted) {
    await recordTrace(ctx, {
      userId: t.userId,
      key: turnId,
      kind: "note",
      label: "Reply posted: writes done and its recording ready",
      detail: { text: o.text, how: "One model call: the reply came with the tool calls and was recorded while they ran." },
    });
  }
}

/** Lines writes added, said after the reply, in order. Each waits for its recording. */
export async function postAfterLines(ctx: MutationCtx, turnId: Id<"turns">) {
  const t = await ctx.db.get(turnId);
  if (!t?.replied) return;
  const rows = (await rowsOf(ctx, turnId)).filter((r) => r.kind === "after" && !r.posted).sort((a, b) => a.at - b.at);
  for (const r of rows) {
    if (r.status === "recording") return; // keep the order: the rest follow when it's ready
    await postAppLine(ctx, t.userId, { text: r.text, ...(r.audioUrl ? { audioUrl: r.audioUrl } : {}) });
    await ctx.db.patch(r._id, { posted: true });
  }
}

/**
 * A line for a set that beats every earlier one of its exercise, by what that exercise is
 * measured in. Needs a few earlier sets, so a first try isn't a "best".
 */
export async function bestLine(ctx: MutationCtx, s: Doc<"sets">): Promise<string | null> {
  const prior = await ctx.db
    .query("sets")
    .withIndex("by_user_exercise", (q) => q.eq("userId", s.userId).eq("exercise", s.exercise).lt("at", s.at))
    .order("desc")
    .take(2000);
  if (prior.length < 2) return null;
  const top = (f: (p: Doc<"sets">) => number | undefined) => {
    const xs = prior.map(f).filter((x): x is number => x !== undefined);
    return xs.length >= 2 ? Math.max(...xs) : undefined;
  };
  const name = s.exercise.toLowerCase();
  const beats = (x: number | undefined, best: number | undefined) => x !== undefined && best !== undefined && x > best;
  if (beats(s.weight, top((p) => (!p.weightUnit || !s.weightUnit || p.weightUnit === s.weightUnit ? p.weight : undefined)))) return `New best: your heaviest ${name} yet.`;
  if (!s.side && beats(s.durationSec, top((p) => (p.side ? undefined : p.durationSec)))) return `New best: your longest ${name} yet.`;
  if (beats(s.distance, top((p) => p.distance))) return `New best: your longest ${name} distance yet.`;
  if (beats(s.reps, top((p) => ((p.weight ?? 0) >= (s.weight ?? 0) ? p.reps : undefined))))
    return s.weight ? `New best: the most ${name} reps you've done at that weight.` : `New best: the most ${name} reps you've done in a set.`;
  return null;
}
