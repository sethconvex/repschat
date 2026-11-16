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
