// Anthropic prompt-cache marks for the coach's model calls (inbox/model.ts).

import type { LanguageModelMiddleware } from "ai";

/**
 * Marks the end of the thread's history for Anthropic's prompt cache, alongside the mark on the
 * system prompt (which covers the tools before it). The app state is sent last and changes every
 * call, so the mark goes on the message before it: the next call reads everything up to there
 * from the cache and sends only what's new. The engine's prompts only ever grow at the end
 * until a summary, so the prefix stays the same from call to call.
 */
export const cachedHistory: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const prompt = params.prompt as any[];
    const isState = (m: any) => m.role === "user" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "text" && p.text.startsWith("<app_state>"));
    const stateAt = prompt.findLastIndex(isState);
    let i = (stateAt === -1 ? prompt.length : stateAt) - 1;
    // Not an assistant message: one can end in a thinking block, which can't be marked.
    while (i >= 0 && prompt[i].role !== "user" && prompt[i].role !== "tool") i--;
    if (i < 0) return params;
    const m = prompt[i];
    const marked = [...prompt];
    marked[i] = { ...m, providerOptions: { ...m.providerOptions, anthropic: { ...m.providerOptions?.anthropic, cacheControl: { type: "ephemeral" } } } };
    return { ...params, prompt: marked } as typeof params;
  },
};
