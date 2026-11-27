// Reading the coach's thread (inbox/coach.ts) on the server, for the app's own uses: Jev's recent
// lines, the classifier's context, the old builds' copies (legacy.ts), the latency runs. The page
// reads `public.listUIMessages` itself.

import type { AgentUIMessage, UIMessagesPage } from "@convex-dev/agent/log";
import type { QueryCtx } from "../_generated/server";
import { coach } from "./coach";

/**
 * The newest `numItems` messages, oldest first, without the answer that is streaming. The old
 * engine's `messages` left that answer to `streaming`, and every caller here reads only saved
 * messages; `listUIMessages` adds it to the newest page (`metadata.streaming`).
 */
export async function latestMessages(ctx: QueryCtx, threadId: string, numItems: number): Promise<UIMessagesPage> {
  const page = await coach.listUIMessages(ctx, { threadId, paginationOpts: { numItems, cursor: null } });
  return { ...page, page: page.page.filter((m) => !m.metadata?.streaming) };
}

/** A message's text parts, joined with `sep`. */
export const textOf = (m: AgentUIMessage, sep = "") =>
  m.parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .join(sep);

/**
 * The user's own words: a user message that isn't a record. handles.ts saves a handle's outcome
 * as a user record (`postHandleOutcome`), which the model reads and nobody said.
 */
export const isWords = (m: AgentUIMessage) => m.role === "user" && !m.metadata?.record;

/** A message's tool calls, as `dynamic-tool` parts. */
export const toolParts = (m: AgentUIMessage) => m.parts.flatMap((p) => (p.type === "dynamic-tool" ? [p] : []));

/**
 * The number of the thread's latest model call: the one streaming, or else the newest saved
 * answer's. The old engine's `text` with no call number returned that call; `readReply` with none
 * returns only a call that is streaming, so a finished one is read from the newest messages.
 */
export async function latestCallN(ctx: QueryCtx, threadId: string): Promise<number | null> {
  const live = await coach.readReply(ctx, { threadId });
  if (live) return live.n;
  const page = await latestMessages(ctx, threadId, 6);
  const ns = page.page.flatMap((m) => (m.role === "assistant" && m.metadata?.n !== undefined ? [m.metadata.n] : []));
  return ns.length ? Math.max(...ns) : null;
}
