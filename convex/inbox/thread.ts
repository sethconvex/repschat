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

/** A message's tool calls, as `dynamic-tool` parts. */
export const toolParts = (m: AgentUIMessage) => m.parts.flatMap((p) => (p.type === "dynamic-tool" ? [p] : []));

