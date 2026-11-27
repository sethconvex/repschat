import { describe, expect, test } from "vitest";
import { raced } from "../convex/inbox/raced";

/** A model that counts its requests and streams `text`. */
function model(text: string) {
  const m = {
    requests: 0,
    specificationVersion: "v4",
    provider: "test",
    modelId: text,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      m.requests++;
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "text-delta", id: "t", delta: text });
            c.close();
          },
        }),
      };
    },
  };
  return m;
}

async function text(stream: ReadableStream<any>) {
  let out = "";
  for (const reader = stream.getReader(); ; ) {
    const r = await reader.read();
    if (r.done) return out;
    if (r.value.type === "text-delta") out += r.value.delta;
  }
}

describe("raced with waitFor", () => {
  test("a model in waitFor is never sent the prompt when the pick names another", async () => {
    const fast = model("fast"), strong = model("strong");
    const m = raced({ models: { fast, strong } as any, pick: async () => ({ name: "fast" }), fallback: "fast", timeoutMs: 1000, waitFor: ["strong"] });
    const r = await m.doStream({ prompt: [] } as any);
    expect(await text(r.stream)).toBe("fast");
    expect([fast.requests, strong.requests]).toEqual([1, 0]);
  });

  test("a model in waitFor is sent the prompt once the pick names it", async () => {
    const fast = model("fast"), strong = model("strong");
    const m = raced({ models: { fast, strong } as any, pick: async () => ({ name: "strong" }), fallback: "fast", timeoutMs: 1000, waitFor: ["strong"] });
    const r = await m.doStream({ prompt: [] } as any);
    expect(await text(r.stream)).toBe("strong");
    expect([fast.requests, strong.requests]).toEqual([1, 1]);
  });

  test("without waitFor every model starts at once", async () => {
    const fast = model("fast"), strong = model("strong");
    const m = raced({ models: { fast, strong } as any, pick: async () => ({ name: "fast" }), fallback: "fast", timeoutMs: 1000 });
    await text((await m.doStream({ prompt: [] } as any)).stream);
    expect([fast.requests, strong.requests]).toEqual([1, 1]);
  });
});
