// Lines the app says on its own: a routine announcing its next step, timer cues ("Switch
// sides.", "Time!"), form cues, the watchdog's nudge, a sayIf case. Each goes to the coach's
// thread as a `cue` event, which handlers.ts says into the thread (thread.say), so the model
// reads it where it happened.

import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { coach } from "./inbox/coach";

/** A line the app spoke goes into the coach's thread. */
export async function recordSpoken(ctx: MutationCtx, userId: Id<"users">, text: string) {
  const threadId = (await ctx.db.get(userId))?.logThreadId;
  if (threadId) await coach.queue(ctx, threadId, { event: { type: "cue", text } });
}

/**
 * A line the coach starts on its own, unasked: a timer's follow-up, the watchdog's nudge. While
 * the user is waiting on a reply it isn't said at all: it would land between their words and
 * the answer, looking like the answer. Returns null when it wasn't said.
 */
export async function postUnprompted(
  ctx: MutationCtx,
  userId: Id<"users">,
  line: { text: string; audioUrl?: string },
): Promise<Id<"messages"> | null> {
  const threadId = (await ctx.db.get(userId))?.logThreadId;
  if (threadId) {
    const page = await coach.listUIMessages(ctx, { threadId, paginationOpts: { numItems: 1, cursor: null } });
    if (page.status === "thinking" || page.status === "running") return null;
  }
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
