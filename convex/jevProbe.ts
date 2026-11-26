// How fast and how sensible Jev (the gateway's decision model) is at telling a quick coach turn
// from one that needs a stronger model. Run: npx convex run jevProbe:run
import { experimental_decide as decide } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { askFinished, askJev } from "./router";

const CASES = [
  "fifteen",
  "log twelve push-ups",
  "start a ninety second timer",
  "what's next",
  "actually make that ten not twelve",
  "plan me an upper body day, I did a lot of pushing yesterday and my left shoulder is sore",
  "why is my bench stalling, I've been at 185 for three weeks",
  "I just",
  "swap the deadlifts for something easier on my lower back and push the rest of the routine to tomorrow",
  "how many push-ups did I do this week compared to last week",
];

export const run = internalAction({
  args: {},
  handler: async () => {
    const out: string[] = [];
    for (const said of CASES) {
      const t0 = Date.now();
      const r = await decide({
        model: convexGateway.evaluationModel("typesafe/jev-1.13"),
        state: { recentTranscript: ["coach: Set three, go when ready."], userJustSaid: said },
        questions: {
          hard: {
            type: "boolean",
            instructions:
              "A voice workout coach answers this. A fast model handles logging sets, timers, simple edits and 'what's next'. Does answering well need careful reasoning: planning a workout, weighing injuries or history, comparing data over time, or changing several things at once?",
          },
        },
      });
      out.push(`${Date.now() - t0}ms  p=${r.answers.hard.probability.toFixed(2)}  "${said}"`);
    }
    return out;
  },
});

/** The live router's verdict (router.ts, askJev) on each phrase, after a one-line coach turn.
 * Run: npx convex run jevProbe:route '{"said":["plan me a quick stretch"]}' */
export const route = internalAction({
  args: { said: v.array(v.string()), coach: v.optional(v.string()) },
  handler: async (_ctx, { said, coach }) => {
    const out: string[] = [];
    for (const s of said) {
      const r = await askJev([{ role: "assistant", text: coach ?? "Tap the button and talk." }, { role: "user", text: s }]);
      out.push(`p=${r.p.toFixed(2)}  "${s}"`);
    }
    return out;
  },
});

/** Jev's "finished speaking?" (router.ts, askFinished) on each phrase, five times each, after `recent`.
 * Run: npx convex run jevProbe:finished '{"said":["Good morning."]}' */
export const finished = internalAction({
  args: { said: v.array(v.string()), recent: v.optional(v.array(v.string())), times: v.optional(v.number()) },
  handler: async (_ctx, { said, recent, times }) => {
    const out: string[] = [];
    for (const s of said) {
      const ps = await Promise.all(Array.from({ length: times ?? 5 }, () => askFinished(recent ?? [], s).then((r) => r.p)));
      out.push(`${ps.map((p) => p.toFixed(2)).join(" ")}  "${s}"`);
    }
    return out;
  },
});
