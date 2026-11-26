// X-ray: for every coach message, what happened to make it. Each model call records the exact
// request sent to the provider (instructions with the state block, every context message, the
// tools offered) and what came back; writes record their input and result; speech its timing.

import { v } from "convex/values";
import { internalMutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { requireUserId } from "./users";

const MAX_CHARS = 400_000;

/** The provider's request body (Anthropic Messages format) as readable parts. */
export function readRequest(body: unknown): { system: string; messages: Array<{ role: string; text: string }>; tools: string[] } {
  let b: any = body;
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch {
      return { system: b, messages: [], tools: [] };
    }
  }
  if (!b || typeof b !== "object") return { system: "", messages: [], tools: [] };
  const textOf = (c: any): string => {
    if (typeof c === "string") return c;
    if (!Array.isArray(c)) return JSON.stringify(c ?? "");
    return c
      .map((p: any) => {
        switch (p?.type) {
          case "text":
            return p.text;
          case "tool_use":
            return `→ ${p.name}(${JSON.stringify(p.input ?? {})})`;
          case "tool_result":
            return `← ${textOf(p.content)}`;
          case "thinking":
            return p.thinking ? `(thinking) ${p.thinking}` : "(thinking)";
          case "redacted_thinking":
            return "(thinking, redacted)";
          default:
            return JSON.stringify(p);
        }
      })
      .join("\n");
  };
  const system = Array.isArray(b.system) ? b.system.map((s: any) => s.text ?? "").join("\n") : (b.system ?? "");
  const messages = (b.messages ?? []).map((m: any) => ({ role: String(m.role), text: textOf(m.content) }));
  const tools = (b.tools ?? []).map((t: any) => String(t.name ?? t.function?.name ?? "?"));
  return { system, messages, tools };
}

const vTrace = {
  userId: v.id("users"),
  key: v.string(),
  kind: v.union(v.literal("model"), v.literal("write"), v.literal("speech"), v.literal("note")),
  label: v.string(),
  ms: v.optional(v.number()),
  // JSON, so provider payloads with keys like "$schema" store fine.
  detail: v.string(),
};

export async function recordTrace(
  ctx: MutationCtx,
  t: { userId: Id<"users">; key: string; kind: "model" | "write" | "speech" | "note"; label: string; ms?: number; detail: unknown },
) {
  let detail = JSON.stringify(t.detail ?? null);
  if (detail.length > MAX_CHARS) detail = JSON.stringify({ truncated: true, head: detail.slice(0, MAX_CHARS) });
  await ctx.db.insert("traces", { ...t, detail, at: Date.now() });
}

export const record = internalMutation({
  args: vTrace,
  returns: v.null(),
  handler: async (ctx, t) => {
    await recordTrace(ctx, { ...t, detail: JSON.parse(t.detail) });
    return null;
  },
});

/** A camera look's pictures (camera.ts), while they're still kept: what the vision model saw. */
async function picturesOf(ctx: QueryCtx, detail: string): Promise<Array<{ url: string; secondsAgo: number }>> {
  if (!detail.includes('"pictures"')) return [];
  let d: any;
  try {
    d = JSON.parse(detail);
  } catch {
    return [];
  }
  const out = [];
  for (const p of Array.isArray(d?.pictures) ? d.pictures : []) {
    const url = await ctx.storage.getUrl(p.storageId);
    if (url) out.push({ url, secondsAgo: p.secondsAgo });
  }
  return out;
}

/** Everything recorded for the turn behind one message (a reply, or a timer follow-up). */
export const forMessage = query({
  args: { messageId: v.id("messages") },
  handler: async (ctx, { messageId }) => {
    const userId = await requireUserId(ctx);
    const m = await ctx.db.get(messageId);
    if (!m || m.userId !== userId) return null;
    const asked = m.replyTo ? await ctx.db.get(m.replyTo) : m.role === "user" ? m : null;
    // A turn's traces are keyed by the turn; a timer follow-up's by its own message.
    const turn = asked?.turnId ? await ctx.db.get(asked.turnId) : null;
    const first = turn ? await ctx.db.get(turn.firstMessageId) : null;
    const key = turn ? turn._id : asked ? asked._id : m._id;
    const startAt = first?.at ?? asked?.at ?? m.at;
    const traces = await ctx.db
      .query("traces")
      .withIndex("by_key", (q) => q.eq("key", key))
      .take(80);
    const said = turn
      ? (await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", startAt)).take(20))
          .filter((x) => x.turnId === turn._id)
          .map((x) => x.text)
      : asked
        ? [asked.text]
        : [];
    return {
      prompt: said.length ? said.join(" / ") : null,
      startAt,
      replyAt: m.role === "user" ? null : m.at,
      steps: await Promise.all(
        traces.map(async (t) => ({
          _id: t._id,
          kind: t.kind,
          label: t.label,
          at: t.at,
          offsetMs: t.at - startAt,
          ms: t.ms ?? null,
          detail: t.detail,
          pictures: await picturesOf(ctx, t.detail),
        })),
      ),
    };
  },
});

/** The traces of the coach's event-log thread (inbox/model.ts, timed): one key per thread. */
export const xrayKey = (threadId: string) => `thread:${threadId}`;

const letters = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The model calls behind answer `n` on the user's event-log thread (web/src/App.tsx,
 * ThreadMessage). A call records its number when it runs, but a draft runs before it has one (a
 * partial's draft, or the one sent with the final words) and becomes call `n` only if it's
 * kept, so a step also matches when its model text starts the answer's `text`.
 */
export const forCall = query({
  args: { n: v.number(), text: v.string() },
  handler: async (ctx, { n, text }) => {
    const userId = await requireUserId(ctx);
    const threadId = (await ctx.db.get(userId))?.logThreadId;
    if (!threadId) return null;
    const recent = await ctx.db
      .query("traces")
      .withIndex("by_key", (q) => q.eq("key", xrayKey(threadId)))
      .order("desc")
      .take(150);
    const answer = letters(text);
    const all = recent
      .filter((t) => t.userId === userId)
      .map((t) => {
        let d: any = {};
        try {
          d = JSON.parse(t.detail) ?? {};
        } catch {}
        return { t, d, from: (d.requestAt as number | undefined) ?? t.at };
      });
    // The draft whose text the answer is. Its Jev pick and the raced model that lost have no
    // text of their own: they're the steps with the draft's number that ran alongside it.
    const drafts = all.filter(({ d }) => {
      const said = letters(d.response?.text ?? "");
      return d.n !== n && said.length >= 12 && answer.includes(said.slice(0, 60));
    });
    const alongside = (s: (typeof all)[number]) =>
      drafts.some((k) => k.d.n === s.d.n && s.from >= k.from - 2_000 && s.from <= k.t.at);
    const steps = all.filter((s) => s.d.n === n || alongside(s)).reverse();
    if (!steps.length) return null;
    const startAt = Math.min(...steps.map(({ t, d }) => d.requestAt ?? t.at - (t.ms ?? 0)));
    return {
      prompt: null,
      startAt,
      replyAt: null,
      steps: steps.map(({ t, d }) => ({
        _id: t._id,
        kind: t.kind,
        label: t.label,
        at: t.at,
        offsetMs: (d.requestAt ?? t.at) - startAt,
        ms: t.ms ?? null,
        detail: t.detail,
        pictures: [],
      })),
    };
  },
});

/** The traces key of the note naming the model that answered the user's words `clientId` (inbox/model.ts, coachModel). */
export const replyModelKey = (clientId: string) => `reply:${clientId}`;

/**
 * The model that answered each of the user's words in `clientIds`, for the X-ray line under
 * them (web/src/App.tsx, Latency). The first note wins: later calls of the same turn (after
 * tool results) record again.
 */
export const replyModels = query({
  args: { clientIds: v.array(v.string()) },
  returns: v.record(v.string(), v.string()),
  handler: async (ctx, { clientIds }) => {
    const userId = await requireUserId(ctx);
    const out: Record<string, string> = {};
    for (const clientId of clientIds.slice(-40)) {
      const first = await ctx.db
        .query("traces")
        .withIndex("by_key", (q) => q.eq("key", replyModelKey(clientId)))
        .first();
      if (first && first.userId === userId) out[clientId] = first.label;
    }
    return out;
  },
});
