import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "edge-runtime",
    testTimeout: 120_000,
    // afterEach hooks in the order registered: the harness's drain (tests/harness.ts) before each file switches back to real timers.
    sequence: { hooks: "list" },
    server: {
      deps: {
        // The components' /test entry points use import.meta.glob, which needs vite to load them.
        inline: ["convex-helpers", "@convex-dev/workpool", "@convex-dev/workflow", "@convex-dev/agent", "@convex-dev/ai-budget", "@convex-dev/sharded-counter", "@convex-dev/rate-limiter", "@convex-dev/batch-worker"],
      },
    },
  },
});
