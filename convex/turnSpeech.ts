// What a turn will say, recorded before it's needed.
//
// The model says its reply in the same response as its tool calls (coachPrompt.ts). That reply
// is recorded right away (`prepare`), while the workflow applies the writes, so the audio is
// usually ready by the time they're done. Whichever finishes last, the last write or the
// recording, posts the reply (`postIfReady`). If a write fails, the reply is never posted: the
// next model call is told those words weren't said (agent.ts, `unsaid`) and answers again.
//
// Streaming: the model's words arrive a sentence at a time (agent.ts). Each sentence goes into
// the turn's reply message as a part the moment it's written (`streamPart`) and is recorded
// right away (`partRecorded`), so the phone starts on the first sentence while the model is
// still writing the rest. Those words are said: a later model call isn't told they went unsaid.
// The reply is finished (`saveReply`) once the writes are done, as before.
//
// An app that says so (`audioByPhone`) fetches each sentence's audio itself the moment the
// sentence shows up (http.ts, /speech): the words go to ElevenLabs and the audio straight back
// to the phone, and are stored afterwards (`keepPart`). Only saved sentences can be fetched,
// so the coach never says anything its thread doesn't hold.
//
// Writes can add a line of their own, said right after the reply ("New best: your longest
// plank yet."), for facts only the write knows. Those are recorded ahead the same way and
// posted after the reply, as app lines, so the model's thread has them too (appLines.ts).

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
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

/**
 * One sentence of the model's reply, as it's written. Adds it to the turn's reply message
 * (made on the first one). Returns where it went, for its recording, or null when the turn has
 * already replied.
 */
export const streamPart = internalMutation({
  args: { turnId: v.id("turns"), text: v.string(), speak: v.boolean(), model: v.optional(v.string()) },
  returns: v.union(v.null(), v.object({ messageId: v.id("messages"), index: v.number(), byPhone: v.boolean() })),
  handler: async (ctx, { turnId, text, speak, model }) => {
    const t = await ctx.db.get(turnId);
    if (!t || t.replied || t.dropped || t.superseded) return null;
    // The app fetches this sentence's audio as soon as it sees it (http.ts, /speech). If it
    // hasn't asked in a few seconds (backgrounded, offline), the server records it as before.
    // Otherwise the server records it now (agent.ts), and a request from the app waits for that.
    const byPhone = speak && !!t.audioByPhone;
    const part = { text, ready: !speak, ...(speak && !byPhone ? { claimed: true } : {}) };
    const streamed = [...(t.streamed ?? []), text];
    const m = t.streamMessageId ? await ctx.db.get(t.streamMessageId) : null;
    let where: { messageId: Id<"messages">; index: number };
    if (m) {
      const parts = [...(m.parts ?? []), part];
      await ctx.db.patch(m._id, { text: parts.map((p) => p.text).join(" "), parts });
      await ctx.db.patch(turnId, { streamed });
      where = { messageId: m._id, index: parts.length - 1 };
    } else {
      const messageId = await ctx.db.insert("messages", { userId: t.userId, role: "coach", replyTo: t.replyTo, text, parts: [part], streaming: true, at: Date.now(), ...(model ? { model } : {}) });
      await ctx.db.patch(turnId, { streamMessageId: messageId, streamed });
      where = { messageId, index: 0 };
    }
    if (byPhone) await ctx.scheduler.runAfter(PHONE_GRACE_MS, internal.turnSpeech.recordPart, where);
    return { ...where, byPhone };
  },
});

const PHONE_GRACE_MS = 4000;

/**
 * Start a streamed sentence's recording, once. `userId`: only that user's sentence (the app's
 * request). "go": record it now, the caller holds it. "ready": done already. "wait": someone
 * else is recording it. Null: no such sentence for this user.
 */
export const claimPart = internalMutation({
  args: { messageId: v.string(), index: v.number(), userId: v.optional(v.id("users")) },
  returns: v.union(
    v.null(),
    v.object({ kind: v.literal("go"), text: v.string(), userId: v.id("users"), voice: v.union(v.string(), v.null()), turnId: v.optional(v.id("turns")), t0: v.optional(v.number()), savedAt: v.optional(v.number()) }),
    v.object({ kind: v.literal("ready"), text: v.string(), audioUrl: v.optional(v.string()) }),
    v.object({ kind: v.literal("wait"), text: v.string() }),
  ),
  handler: async (ctx, { messageId, index, userId }) => await claim(ctx, messageId, index, userId),
});

async function claim(ctx: MutationCtx, messageId: string, index: number, userId?: Id<"users">) {
  {
    const id = ctx.db.normalizeId("messages", messageId);
    const m = id ? await ctx.db.get(id) : null;
    if (!m || m.role !== "coach" || (userId && m.userId !== userId)) return null;
    const p = m.parts?.[index];
    if (!p) return null;
    if (p.ready) return { kind: "ready" as const, text: p.text, ...(p.audioUrl ? { audioUrl: p.audioUrl } : {}) };
    if (p.claimed) return { kind: "wait" as const, text: p.text };
    await ctx.db.patch(m._id, { parts: m.parts!.map((q, i) => (i === index ? { ...q, claimed: true } : q)) });
    // The words it answers, for the X-ray's timing; and the voice, read here to save a round trip.
    const asked = m.replyTo ? await ctx.db.get(m.replyTo) : null;
    const turn = asked?.turnId ? await ctx.db.get(asked.turnId) : null;
    const first = turn ? await ctx.db.get(turn.firstMessageId) : null;
    const voice = (await ctx.db.get(m.userId))?.voiceId ?? null;
    return { kind: "go" as const, text: p.text, userId: m.userId, voice, ...(turn ? { turnId: turn._id, t0: first?.at ?? turn.startedAt } : {}), ...(index === 0 ? { savedAt: m.at } : {}) };
  }
}

/**
 * Sentence `index` of the reply to the user's message `clientId` (http.ts, /speech): saved, not
 * yet, or never (the reply ended shorter, or isn't streamed).
 */
export const partFor = internalQuery({
  args: { userId: v.id("users"), clientId: v.string(), index: v.number(), waitedMs: v.number() },
  returns: v.union(
    v.object({ kind: v.literal("saved"), messageId: v.id("messages"), text: v.string(), voice: v.union(v.string(), v.null()), open: v.boolean() }),
    v.object({ kind: v.literal("pending") }),
    v.object({ kind: v.literal("none") }),
  ),
  handler: async (ctx, { userId, clientId, index, waitedMs }) => {
    const p = await findPart(ctx, userId, clientId, index, waitedMs);
    if (p.kind !== "saved") return p;
    // Its words and voice, so /speech can start the recording while it claims the sentence;
    // `open`: nobody has claimed or recorded it yet.
    const part = (await ctx.db.get(p.messageId))!.parts![index];
    const voice = (await ctx.db.get(userId))?.voiceId ?? null;
    return { ...p, text: part.text, voice, open: !part.ready && !part.claimed };
  },
});

async function findPart(ctx: QueryCtx, userId: Id<"users">, clientId: string, index: number, waitedMs: number) {
  {
    const recent = await ctx.db
      .query("messages")
      .withIndex("by_user_at", (q) => q.eq("userId", userId))
      .order("desc")
      .take(30);
    const said = recent.find((m) => m.role === "user" && m.clientId === clientId);
    // The words may not be saved yet (the app asks right as it sends them), or they were a draft
    // that was dropped or never started (conversation.ts).
    if (!said?.turnId) {
      const mark = await ctx.db.query("draftMarks").withIndex("by_client", (q) => q.eq("clientId", clientId)).first();
      if (mark && mark.kind !== "commit") return { kind: "none" as const };
      return { kind: waitedMs < 10_000 ? ("pending" as const) : ("none" as const) };
    }
    const t = await ctx.db.get(said.turnId);
    if (!t) return { kind: "none" as const };
    const m = t.streamMessageId ? await ctx.db.get(t.streamMessageId) : null;
    if (m?.parts?.[index]) return { kind: "saved" as const, messageId: m._id };
    // No more sentences come once the turn has replied or ended.
    if (t.replied || t.status !== "running" || !t.streams) return { kind: "none" as const };
    return { kind: "pending" as const };
  }
}

export const partAudio = internalQuery({
  args: { messageId: v.id("messages"), index: v.number() },
  returns: v.union(v.null(), v.object({ ready: v.boolean(), audioUrl: v.optional(v.string()) })),
  handler: async (ctx, { messageId, index }) => {
    const p = (await ctx.db.get(messageId))?.parts?.[index];
    return p ? { ready: p.ready, ...(p.audioUrl ? { audioUrl: p.audioUrl } : {}) } : null;
  },
});

/** The app never asked for this sentence's audio: record it here, as before. */
export const recordPart = internalAction({
  args: { messageId: v.id("messages"), index: v.number() },
  returns: v.null(),
  handler: async (ctx, where) => {
    const c = await ctx.runMutation(internal.turnSpeech.claimPart, where);
    if (c?.kind !== "go") return null;
    const audioUrl = await speakText(ctx, c.text, c.voice, c.userId);
    await ctx.runMutation(internal.turnSpeech.partRecorded, { ...where, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});

/**
 * Keep the audio the app streamed (http.ts, /speech) as the sentence's recording, for other
 * devices and replays. `sentMs`: from the user's words to the audio leaving for the phone.
 */
export const keepPart = internalAction({
  args: { messageId: v.id("messages"), index: v.number(), audio: v.bytes(), turnId: v.optional(v.id("turns")), userId: v.id("users"), sentMs: v.optional(v.number()), ttsMs: v.number(), steps: v.optional(v.record(v.string(), v.number())) },
  returns: v.null(),
  handler: async (ctx, { messageId, index, audio, turnId, userId, sentMs, ttsMs, steps }) => {
    const id = await ctx.storage.store(new Blob([audio], { type: "audio/mpeg" }));
    const audioUrl = (await ctx.storage.getUrl(id)) ?? undefined;
    await ctx.runMutation(internal.turnSpeech.partRecorded, { messageId, index, ...(audioUrl ? { audioUrl } : {}) });
    if (turnId && index === 0) {
      await ctx.runMutation(internal.xray.record, {
        userId,
        key: turnId,
        kind: "speech",
        label: steps
          ? `First sentence: saved +${steps.saved ?? "?"}, phone asked +${steps.asked}, speech started +${steps.tts}, first audio +${steps.firstByte}`
          : `First sentence's audio sent straight to the phone (speech ${ttsMs}ms)`,
        ...(sentMs !== undefined ? { ms: sentMs } : {}),
        detail: JSON.stringify({ audioUrl, steps, how: "The app asked for it as soon as the sentence was saved; the audio went to it as it came, and was stored after." }),
      });
    }
    return null;
  },
});


/** A streamed sentence's recording is made (or failed: the phone reads it in its own voice). */
export const partRecorded = internalMutation({
  args: { messageId: v.id("messages"), index: v.number(), audioUrl: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { messageId, index, audioUrl }) => {
    const m = await ctx.db.get(messageId);
    if (!m?.parts?.[index]) return null;
    const parts = m.parts.map((p, i) => (i === index ? { ...p, ready: true, ...(audioUrl ? { audioUrl } : {}) } : p));
    await ctx.db.patch(messageId, { parts });
    return null;
  },
});

/** The model just said its reply along with tool calls: record it while the writes run. */
export const prepare = internalMutation({
  args: { turnId: v.id("turns"), speak: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { turnId, speak }) => {
    const t = await ctx.db.get(turnId);
    // A streamed reply is being recorded a sentence at a time already.
    if (!t || t.replied || t.streamMessageId) return null;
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
  // A streamed reply was heard already; only a case said after it needs its recording.
  if (!row && !(t.streamMessageId && !o.fromCase)) return;
  const posted = await ctx.runMutation(internal.training.saveReply, {
    turnId,
    replyTo: t.replyTo,
    text: o.text,
    actions: o.actions,
    ...(o.shows.length ? { shows: o.shows } : {}),
    ...(row?.audioUrl ? { audioUrl: row.audioUrl } : {}),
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
