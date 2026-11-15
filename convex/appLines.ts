// Everything the user hears from the coach is in the model's agent thread, in the order it was
// said. The model's replies get there by being generated. Everything else the app says on its
// own goes through here: a routine announcing its next step, timer cues ("Switch sides.",
// "Five.", "Time!"), form cues, timer follow-ups, the watchdog's nudge. If a line skipped the
// thread, the model would hear "Next: Child's pose" only through the state block, trust its
// own last reply about the side bend, and coach the wrong exercise.

import { listMessages, saveMessages } from "@convex-dev/agent";
import { components } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

/** Marks app lines in the thread, so a turn never takes one for its own reply (convex/turns.ts). */
export const APP_AGENT = "app";

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join(" ")
      : "";

/**
 * Put a line the app spoke into the thread. Lines in a row join one message ("Ten seconds.
 * Five. Four. Three. Two. One. Time! Next: Child's pose."), so a countdown doesn't push the
 * conversation out of the model's recent-messages window.
 */
export async function recordSpoken(ctx: MutationCtx, userId: Id<"users">, text: string) {
  const threadId = (await ctx.db.get(userId))?.threadId;
  if (!threadId) return;
  const last = (
    await listMessages(ctx, components.agent, { threadId, excludeToolMessages: false, paginationOpts: { cursor: null, numItems: 1 } })
  ).page[0];
  if (last && last.agentName === APP_AGENT && last.message?.role === "assistant") {
    await ctx.runMutation(components.agent.messages.updateMessage, {
      messageId: last._id,
      patch: { message: { role: "assistant", content: `${textOf(last.message.content)} ${text}` } },
    });
    return;
  }
  // Its own place after everything so far ("next"). Without it the line joins the latest turn
  // as one of its steps: between a tool call and its result, or after the prompt of a turn
  // still thinking, and the model rejects a conversation that ends with an assistant message.
  await saveMessages(ctx, components.agent, {
    threadId,
    userId,
    agentName: APP_AGENT,
    order: "next",
    messages: [{ role: "assistant", content: text }],
  });
}

/**
 * A line the coach starts on its own, unasked: a timer's follow-up, the watchdog's nudge. While
 * the user is waiting on a reply it isn't said at all: it would land between their words and
 * the answer, looking like the answer. The reply already knows what the line was about (the
 * timer ending is in its state). Returns null when it wasn't said.
 */
export async function postUnprompted(
  ctx: MutationCtx,
  userId: Id<"users">,
  line: { text: string; audioUrl?: string },
): Promise<Id<"messages"> | null> {
  const waiting = (
    await ctx.db
      .query("turns")
      .withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running"))
      .take(5)
  ).some((t) => !t.replied);
  if (waiting) return null;
  return await postAppLine(ctx, userId, line);
}

/** A line the app says on its own and shows in the chat. */
export async function postAppLine(
  ctx: MutationCtx,
  userId: Id<"users">,
  { text, audioUrl }: { text: string; audioUrl?: string },
): Promise<Id<"messages">> {
  const id = await ctx.db.insert("messages", { userId, role: "coach", text, ...(audioUrl ? { audioUrl } : {}), at: Date.now() });
  await recordSpoken(ctx, userId, text);
  return id;
}

/**
 * What the app said after the given thread message, newest last. A turn's model calls only see
 * the thread up to their own prompt, so a line spoken while the turn runs ("Starting." after the
 * start tone) is passed to the next model call this way.
 */
export async function spokenSince(ctx: QueryCtx | MutationCtx, threadId: string, messageId: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page++) {
    const res = await listMessages(ctx, components.agent, { threadId, excludeToolMessages: false, paginationOpts: { cursor, numItems: 20 } });
    for (const m of res.page) {
      if (m._id === messageId) return out.reverse();
      if (m.agentName === APP_AGENT) out.push(textOf(m.message?.content));
    }
    if (res.isDone) break;
    cursor = res.continueCursor;
  }
  return [];
}
