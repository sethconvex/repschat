// What a coach turn runs with: the models, their thinking, effort, and how Jev routes between
// them. Read from the deployment's env, unless the user has settings pinned (test accounts and
// the latency suite, convex/latency.ts), so a run measures the code with the same settings.
import { v, type Infer } from "convex/values";

export const vSettings = v.object({
  // Answers every turn Jev doesn't send on.
  fast: v.string(),
  fastThinkingOff: v.boolean(),
  // Answers the turns Jev calls hard. Null: no routing, the fast model answers everything.
  strong: v.union(v.string(), v.null()),
  // Sonnet 5.5 can't disable thinking; "off" is sent as between_tools (convex/router.ts).
  strongThinkingOff: v.boolean(),
  effort: v.string(),
  // Jev's question (router.ts, SETUPS) and the probability at or above which a turn goes strong.
  jevSetup: v.string(),
  jevThreshold: v.number(),
});
export type Settings = Infer<typeof vSettings>;

export function envSettings(): Settings {
  const fast = process.env.COACH_MODEL ?? "anthropic/claude-haiku-5.5";
  const strong = process.env.COACH_STRONG_MODEL ?? null;
  return {
    fast,
    fastThinkingOff: process.env.COACH_THINKING === "off",
    strong: strong && strong !== fast ? strong : null,
    strongThinkingOff: process.env.COACH_STRONG_THINKING !== "on",
    effort: process.env.COACH_EFFORT ?? "low",
    jevSetup: process.env.COACH_JEV_SETUP ?? "context",
    jevThreshold: Number(process.env.COACH_JEV_THRESHOLD ?? 0.65),
  };
}

/** A user's settings: pinned ones whole, else the env with their own model (no routing) if set. */
export function settingsFor(user: { coachSettings?: Settings; coachModel?: string; coachThinkingOff?: boolean } | null): Settings {
  if (user?.coachSettings) return user.coachSettings;
  const env = envSettings();
  return user?.coachModel ? { ...env, fast: user.coachModel, fastThinkingOff: user.coachThinkingOff ?? false, strong: null } : env;
}

export const thinkingOff = { thinking: { type: "disabled" as const } };
