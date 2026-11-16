/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    lib: {
      cursor: FunctionReference<
        "query",
        "internal",
        { source: string },
        number,
        Name
      >;
      evalResults: FunctionReference<
        "query",
        "internal",
        { runId: string },
        Array<any>,
        Name
      >;
      evalRuns: FunctionReference<
        "query",
        "internal",
        { label?: string; limit?: number; suite: string },
        Array<any>,
        Name
      >;
      findings: FunctionReference<
        "query",
        "internal",
        {
          limit?: number;
          source: string;
          status?: "open" | "fixing" | "fixed" | "regressed" | "wontfix";
        },
        Array<any>,
        Name
      >;
      known: FunctionReference<
        "query",
        "internal",
        { limit?: number; source: string },
        Array<{
          fingerprint: string;
          kind: string;
          seen: number;
          status: string;
          title: string;
        }>,
        Name
      >;
      record: FunctionReference<
        "mutation",
        "internal",
        {
          findings: Array<{
            cause: string;
            examples: Array<{ at: number; itemId: string; quote: string }>;
            fingerprint: string;
            fix: string;
            kind: "error" | "slow" | "wasted" | "confusing" | "missed";
            severity: number;
            title: string;
          }>;
          from: number;
          inputTokens?: number;
          items: number;
          model: string;
          ms: number;
          outputTokens?: number;
          source: string;
          summary: string;
          to: number;
        },
        { newFindings: number; regressions: number; runId: string },
        Name
      >;
      recordEval: FunctionReference<
        "mutation",
        "internal",
        {
          judge: string;
          label: string;
          ms: number;
          note?: string;
          results: Array<{
            answers: Record<string, number>;
            caseId: string;
            ms?: number;
            output: string;
            pass: boolean;
            reasons?: string;
          }>;
          suite: string;
        },
        {
          passed: number;
          regressions: Array<string>;
          runId: string;
          scores: Record<string, number>;
        },
        Name
      >;
      runs: FunctionReference<
        "query",
        "internal",
        { limit?: number; source: string },
        Array<any>,
        Name
      >;
      setStatus: FunctionReference<
        "mutation",
        "internal",
        {
          fingerprint: string;
          note?: string;
          source: string;
          status: "open" | "fixing" | "fixed" | "regressed" | "wontfix";
        },
        null,
        Name
      >;
    };
  };
