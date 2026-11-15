// The coach as a @convex-dev/agent Agent. One thread per user holds the conversation.
//
// Two kinds of tools:
// - Read-only (howTo, findExercises, getHistory, getBests) have `execute` and run inside a
//   generation, so the model can look things up and keep going.
// - Writes (logging sets, timers, workouts...) have NO `execute`. The model proposes them, the
//   generation stops, and the turn workflow applies each one in a mutation that also saves its
//   result to the thread (convex/turns.ts). That makes every write exactly-once.

import { LIMIT_REPLY } from "./voices";
import { Agent, createTool, isStepCount, ModelCallRefusedError } from "@convex-dev/agent";
import type { LanguageModelMiddleware } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, type ActionCtx } from "./_generated/server";
import { speakReply } from "./coach";
import { currentState, INSTRUCTIONS } from "./coachPrompt";
import { readRequest } from "./xray";
import { isBudgetLimit, metered } from "./budget";
import { keyedCalls, type CallLog } from "./modelCalls";

// Sonnet 5.5 at low effort answers in ~1.5s on the coach prompt; Opus 5.5 always reasons and
// takes ~4.5s, too slow between sets. Override with COACH_MODEL / COACH_EFFORT.
const MODEL = process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5";
const EFFORT = process.env.COACH_EFFORT ?? "low";

const userOf = (ctx: { userId?: string }) => {
  if (!ctx.userId) throw new Error("coach tool called without a user");
  return ctx.userId as Id<"users">;
};

const setFields = {
  reps: z.number().optional().describe("Reps in each set"),
  weight: z.number().optional(),
  weightUnit: z.enum(["lb", "kg"]).optional(),
  durationSec: z.number().optional(),
  distance: z.number().optional(),
  distanceUnit: z.enum(["km", "mi", "m"]).optional(),
  rpe: z.number().optional().describe("Effort 1-10 if they said it"),
  side: z.enum(["left", "right"]).optional(),
  notes: z.string().optional(),
};

const done = z.string();
/** Which logged set: as "Done so far" lists them. Leave both out for the most recent set. */
const whichSet = {
  setOf: z.string().optional().describe("The exercise whose set it is, as \"Done so far\" names it"),
  number: z.number().optional().describe("Which of that exercise's sets today, counting from 1 in the order listed; leave out for its latest"),
};

/** Write tools: proposed by the model, applied by the turn workflow. */
const writeTools = {
  startStopwatch: createTool({
    description: "Start an open-ended stopwatch for an exercise the user is starting now (plank, run, hold). Stopping it logs the duration.",
    inputSchema: z.object({ exercise: z.string() }),
    outputSchema: done,
  }),
  stopStopwatch: createTool({
    description: "Stop the running stopwatch and log the set with its duration.",
    inputSchema: z.object({
      exercise: z.string().optional().describe("Which one, if several are running"),
      reps: z.number().optional(),
      weight: z.number().optional(),
      weightUnit: z.enum(["lb", "kg"]).optional(),
      distance: z.number().optional(),
      distanceUnit: z.enum(["km", "mi", "m"]).optional(),
      notes: z.string().optional(),
    }),
    outputSchema: done,
  }),
  startTimer: createTool({
    description: "Start a countdown timer on the user's phone.",
    inputSchema: z.object({
      seconds: z.number(),
      exercise: z
        .string()
        .optional()
        .describe("What the countdown times (plank, wall sit, a stretch or hold); the set is logged automatically when it ends or is stopped. Leave out only for rest."),
      continues: z
        .boolean()
        .optional()
        .describe("True only for more time on the hold that just ended (\"fifteen more seconds\" right after the plank). Its time is added to that set instead of making a new one."),
      perSide: z
        .boolean()
        .optional()
        .describe("For \"X per side\": `seconds` is one side. One countdown runs both sides, says \"Switch sides.\" halfway, and logs a set per side."),
    }),
    outputSchema: done,
  }),
  sayIf: createTool({
    description:
      "Alongside tool calls whose result changes what you'd say: what to say for each result. The app checks the results as they come in and says the first case that matches instead of your words, with no second response from you. Cases are checked in order. when: failed (that call failed), ok (it worked), best (a set it logged beats every earlier one), above or below `value` (readHeartRate's bpm). Your own words stay what's said when no case matches.",
    inputSchema: z.object({
      cases: z
        .array(
          z.object({
            tool: z.string().describe("The tool whose result this checks"),
            when: z.enum(["failed", "ok", "best", "above", "below"]),
            value: z.number().optional(),
            say: z.string(),
          }),
        )
        .min(1)
        .max(4),
    }),
    outputSchema: done,
  }),
  keepGoing: createTool({
    description:
      "They're carrying on past the countdown (\"I'm going to keep holding\", \"let me see how long I can go\"), while it runs or just after it ended: it becomes an open stopwatch from when the countdown started, so the set is the whole hold. \"Done\" then stops it (stopStopwatch, or routine next in a routine).",
    inputSchema: z.object({}),
    outputSchema: done,
  }),
  extendTimer: createTool({
    description: "Add time to (or take time off) the running countdown: 'add fifteen seconds', 'ten more seconds'. Negative to shorten.",
    inputSchema: z.object({ seconds: z.number() }),
    outputSchema: done,
  }),
  cancelTimers: createTool({
    description: "Stop all running countdown timers.",
    inputSchema: z.object({}),
    outputSchema: done,
  }),
  logSet: createTool({
    description: "Log one or more identical sets the user did. Starts a workout if none is open.",
    inputSchema: z.object({
      exercise: z.string().describe("Exercise name, e.g. 'Squat', 'Push-up'"),
      count: z.number().optional().describe("Number of identical sets, default 1"),
      ...setFields,
    }),
    outputSchema: done,
  }),
  repeatLastSet: createTool({
    description: "Log the same set again ('same again', 'one more like that').",
    inputSchema: z.object({ count: z.number().optional() }),
    outputSchema: done,
  }),
  editSet: createTool({
    description: "Change or add details on a logged set, including one a timer or stopwatch logged: reps done in a timed set, a corrected weight, a different exercise.",
    inputSchema: z.object({ ...whichSet, exercise: z.string().optional().describe("Only to change which exercise it was"), ...setFields }),
    outputSchema: done,
  }),
  removeSet: createTool({
    description: "Delete a logged set the user says was wrong or didn't happen.",
    inputSchema: z.object(whichSet),
    outputSchema: done,
  }),
  startWorkout: createTool({
    description: "Begin a workout, optionally with a focus ('core', 'legs') or a saved routine.",
    inputSchema: z.object({ focus: z.string().optional(), routineName: z.string().optional() }),
    outputSchema: done,
  }),
  endWorkout: createTool({
    description: "Finish the current workout. It is saved to history and to Apple Health.",
    inputSchema: z.object({
      title: z.string().describe("Two to four words, e.g. 'Core and mobility'"),
      summary: z.string().describe("One sentence"),
    }),
    outputSchema: done,
  }),
  addExercise: createTool({
    description: "Add an exercise to the user's library.",
    inputSchema: z.object({
      name: z.string(),
      category: z.string(),
      measure: z.enum(["reps", "time", "distance"]),
      equipment: z.string().optional(),
      muscles: z.array(z.string()),
      howTo: z.string(),
      cues: z.array(z.string()),
    }),
    outputSchema: done,
  }),
  saveRoutine: createTool({
    description: "Save or replace a named routine the user can start later.",
    inputSchema: z.object({
      name: z.string(),
      focus: z.string().optional(),
      items: z.array(
        z.object({
          exercise: z.string(),
          sets: z.number().optional(),
          reps: z.number().optional(),
          weight: z.number().optional(),
          weightUnit: z.string().optional(),
          durationSec: z.number().optional(),
          distance: z.number().optional(),
          distanceUnit: z.string().optional(),
          restSec: z.number().optional(),
          perSide: z.boolean().optional().describe("\"One minute per side\": durationSec is one side (or reps per side). Don't double the sets for sides."),
          notes: z.string().optional(),
        }),
      ),
    }),
    outputSchema: done,
  }),
  runRoutine: createTool({
    description:
      "Run a saved routine start to finish. The app announces each step, runs its countdown (switching sides), logs it, and moves on by itself. Steps with no time wait for the user to say done.",
    inputSchema: z.object({ routineName: z.string() }),
    outputSchema: done,
  }),
  routine: createTool({
    description:
      "Control the running routine. next: they finished this step (\"done\") or want to move on, logging it. skip: move on without logging. pause / resume. restart: start this set over now (\"wait, I'm starting now\"). goTo: jump to any step and set, done or still to come, and carry on from there (\"let me do plank set two again\"). stop: end the routine. A set they ask for (restart, goTo, resume) starts right away, without the rest between sets.",
    inputSchema: z.object({
      action: z.enum(["next", "skip", "pause", "resume", "restart", "goTo", "stop"]),
      step: z.number().optional().describe("For next and skip: the step number they're on now, from the current state"),
      to: z.number().optional().describe("For goTo: the step number to go to"),
      set: z.number().optional().describe("For goTo: which set of that step, from 1; leave out for its first set"),
    }),
    outputSchema: done,
  }),
  adjustRoutineStep: createTool({
    description: "Change the current routine step for this run (\"make it thirty seconds a side\", \"just two sets\"). The set starts over with the change.",
    inputSchema: z.object({
      durationSec: z.number().optional().describe("Per side if the step is per side"),
      reps: z.number().optional(),
      sets: z.number().optional(),
      perSide: z.boolean().optional(),
    }),
    outputSchema: done,
  }),
  logBodyWeight: createTool({
    description: "Record the user's body weight. Also saved to Apple Health.",
    inputSchema: z.object({ weight: z.number(), unit: z.enum(["lb", "kg"]) }),
    outputSchema: done,
  }),
  setGoal: createTool({
    description:
      "Save something they're training toward (\"I want to do five pull-ups\", \"lose ten pounds by summer\", \"get better at silks\"), or change one, matched by its wording.",
    inputSchema: z.object({
      text: z.string().describe("The goal in a few words, as they'd say it"),
      why: z.string().optional().describe("Why it matters to them, if they said"),
      exercises: z.array(z.string()).optional().describe("Exercises that build toward it and that you'll track, including stepping stones (negatives and hangs for pull-ups)"),
      target: z
        .object({ metric: z.enum(["reps", "weight", "seconds", "bodyWeight"]), value: z.number(), unit: z.string().optional() })
        .optional()
        .describe("A number that means done, when there is one"),
      by: z.string().optional().describe("When, as they said it"),
    }),
    outputSchema: done,
  }),
  updateGoal: createTool({
    description: "Mark a goal reached or dropped, by its wording in the current state.",
    inputSchema: z.object({ goal: z.string(), status: z.enum(["done", "dropped"]) }),
    outputSchema: done,
  }),  camera: createTool({
    description:
      "Turn the phone's camera on or off, or switch between the front camera (the screen faces them, so they can see themselves) and the back camera (wider, sharper, but the screen faces away). The camera is how you watch their form.",
    inputSchema: z.object({
      on: z.boolean().optional().describe("Leave out to only switch cameras"),
      camera: z.enum(["front", "back"]).optional(),
    }),
    outputSchema: done,
  }),
  display: createTool({
    description:
      "Change how the app draws things, when they ask (\"make the timer bigger\", \"full screen timers\", \"show the chat with the camera\").",
    inputSchema: z.object({
      timerStyle: z.enum(["row", "ring", "giant"]).optional().describe("row: one line; ring: a circle; giant: digits across a room"),
      fullScreenTimers: z.boolean().optional().describe("A timed exercise takes over the whole screen while it runs"),
      transcriptWithCamera: z.boolean().optional().describe("Show the conversation under the camera picture"),
    }),
    outputSchema: done,
  }),
};

/**
 * Tools that wait for something outside the server: the turn's workflow pauses until the phone
 * answers or the wait times out (convex/device.ts).
 */
const waitTools = {
  readHeartRate: createTool({
    description:
      "Read the user's latest heart rate from Apple Health on their phone, when the current state has no live heart rate from their watch. The phone has to answer, so this can take a few seconds or time out.",
    inputSchema: z.object({}),
    outputSchema: done,
  }),
};

export type WriteTool = keyof typeof writeTools;
export const WRITE_TOOLS = new Set<string>(Object.keys(writeTools));
export const WAIT_TOOLS = new Set<string>(Object.keys(waitTools));
/** Tools the workflow runs (writes and waits), as opposed to lookups inside the model call. */
export const STEP_TOOLS = new Set<string>([...WRITE_TOOLS, ...WAIT_TOOLS]);

/** Read-only tools: run inside the generation. */
const readTools = {
  howTo: createTool({
    description: "Show the user a picture of an exercise on their screen, and look up how to do it and its form cues.",
    inputSchema: z.object({ exercise: z.string() }),
    execute: async (ctx, { exercise }): Promise<string> =>
      (await ctx.runQuery(internal.library.toolHowTo, { userId: userOf(ctx), exercise })) ??
      "Not in the library. Explain it from your own knowledge, then call addExercise.",
  }),
  findExercises: createTool({
    description: "List library exercises, optionally filtered by category or muscle (core, legs, push, pull, full body, cardio, mobility, glutes...) and equipment.",
    inputSchema: z.object({ category: z.string().optional(), equipment: z.string().optional() }),
    execute: async (ctx, args): Promise<string> =>
      await ctx.runQuery(internal.library.toolFindExercises, { userId: userOf(ctx), ...args }),
  }),
  getHistory: createTool({
    description: "Read the user's logged sets grouped by day, newest first.",
    inputSchema: z.object({ days: z.number().describe("How many days back"), exercise: z.string().optional() }),
    execute: async (ctx, args): Promise<string> =>
      await ctx.runQuery(internal.training.toolHistory, { userId: userOf(ctx), ...args }),
  }),
  getBests: createTool({
    description: "Personal bests for one exercise: heaviest, most reps, longest, estimated one-rep max.",
    inputSchema: z.object({ exercise: z.string() }),
    execute: async (ctx, { exercise }): Promise<string> =>
      await ctx.runQuery(internal.training.toolBests, { userId: userOf(ctx), exercise }),
  }),
};

const agentOptions = {
  name: "Coach",
  tools: { ...readTools, ...writeTools, ...waitTools },
  // Read-only lookups can loop; a write call ends the generation on its own.
  stopWhen: isStepCount(6),
  contextOptions: { recentMessages: 40, excludeToolMessages: false },
  callSettings: { maxOutputTokens: 1024 },
};

/**
 * One generation for a turn. Non-streaming: the turn workflow re-reads the thread afterwards,
 * so everything the model did must be saved before this returns. Every model call is keyed
 * (convex/modelCalls.ts), so a retry after a crash reuses the answer instead of paying again.
 */
/**
 * metered(), but a call over the user's AI budget is refused the agent's way: it saves nothing
 * for that step and the generation throws ModelCallRefusedError, which gets a plain answer.
 */
function refusingOverBudget(m: LanguageModelMiddleware): LanguageModelMiddleware {
  return {
    ...m,
    wrapGenerate: async (o) => {
      try {
        return await m.wrapGenerate!(o);
      } catch (e) {
        if (isBudgetLimit(e)) throw new ModelCallRefusedError("Over the AI budget", { data: (e as ConvexError<any>).data, cause: e });
        throw e;
      }
    },
  };
}

/** The provider's usage as the X-ray shows it: totals, plus the cache split. */
function tokenCounts(u: any) {
  if (!u) return undefined;
  return {
    inputTokens: u.inputTokens?.total,
    outputTokens: u.outputTokens?.total,
    inputTokenDetails: { cacheReadTokens: u.inputTokens?.cacheRead, cacheWriteTokens: u.inputTokens?.cacheWrite, noCacheTokens: u.inputTokens?.noCache },
    raw: u.raw,
  };
}

/** The X-ray's view of one step's model output (the provider's raw content). */
function stepOutput(result: any, responseMessages: any[]) {
  const content: any[] = result?.content ?? [];
  const lastAssistant = responseMessages.findLastIndex((m) => m.role === "assistant");
  const toolResults = responseMessages
    .slice(lastAssistant + 1)
    .flatMap((m) => (m.role === "tool" && Array.isArray(m.content) ? m.content : []))
    .filter((p: any) => p.type === "tool-result");
  const parse = (x: unknown) => {
    if (typeof x !== "string") return x;
    try {
      return JSON.parse(x);
    } catch {
      return x;
    }
  };
  return {
    text: content.filter((c) => c.type === "text").map((c) => c.text).join(""),
    reasoning: content.filter((c) => c.type === "reasoning").map((c) => c.text).join("") || null,
    toolCalls: content.filter((c) => c.type === "tool-call").map((c) => ({ tool: c.toolName, input: parse(c.input), id: c.toolCallId })),
    toolResults: toolResults.map((r: any) => ({ tool: r.toolName, output: r.output })),
    finishReason: result?.finishReason?.unified ?? result?.finishReason ?? null,
  };
}

/** The start mark, in the model's terms (convex/fast.ts). */
const markNote = (agoMs: number) =>
  `The app marked the moment they spoke (${Math.round(agoMs / 1000)}s ago), in case they're starting something. startTimer and startStopwatch both count from that mark. If they aren't starting anything, ignore it.`;

export const generate = internalAction({
  args: { turnId: v.id("turns"), speak: v.optional(v.boolean()), localTime: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { turnId, speak, localTime }): Promise<null> => {
    const actionAt = Date.now();
    // beginGeneration claims the turn's model call. If another generate holds it, wait for that
    // one, then the workflow reads the thread again and goes on from what it did.
    const t: Began | { busy: true } | null = await ctx.runMutation(internal.turns.beginGeneration, { turnId });
    if (!t) return null;
    if ("busy" in t) {
      while (Date.now() - actionAt < 60_000 && (await ctx.runQuery(internal.turns.generatingNow, { turnId }))) {
        await new Promise((r) => setTimeout(r, 100));
      }
      return null;
    }
    try {
      return await generateOnce(ctx, { turnId, speak, localTime, actionAt, t });
    } finally {
      await ctx.runMutation(internal.turns.releaseGeneration, { turnId });
    }
  },
});

/** What beginGeneration returns when it claimed the call. */
type Began = {
  userId: Id<"users">;
  threadId: string;
  promptMessageId: string;
  generation: number;
  markedAt: number | null;
  spoken: string[];
  startedAt: number;
  unsaid: string[];
};

async function generateOnce(
  ctx: ActionCtx,
  { turnId, speak, localTime, actionAt, t }: { turnId: Id<"turns">; speak?: boolean; localTime?: string; actionAt: number; t: Began },
): Promise<null> {
  {
    const begunAt = Date.now();
    let timed = false;
    const { userId, threadId, promptMessageId } = t;
    // A turn that waited (on the phone, say) starts again here, and the state is read afresh: it
    // then holds what this turn already logged, which must not read as something done earlier.
    const log: CallLog = [];
    const agent = new Agent(components.agent, {
      ...agentOptions,
      languageModel: convexGateway.messages(MODEL),
      // Built for each step. Saved answers first: a reused answer is never metered (or charged) again.
      languageModelMiddleware: (_ctx, call) => [
        keyedCalls(ctx, { prefix: `${promptMessageId}:g${t.generation}`, stepNumber: call.stepNumber, model: MODEL, turnId, userId, log }),
        refusingOverBudget(metered(ctx, { userId, model: MODEL, action: "coach turn" })),
      ],
      // X-ray: each model step with exactly what was sent and what came back, once it's saved.
      rawRequestResponseHandler: async (_ctx, step) => {
        const i = step.stepNumber ?? 0;
        const output = stepOutput(log[i]?.result, (step.response as any).messages ?? []);
        const reused = log[i]?.reused ?? false;
        const calls = output.toolCalls.map((c) => c.tool);
        await ctx.runMutation(internal.xray.record, {
          userId,
          key: turnId,
          kind: "model",
          label: `Model → ${calls.length ? calls.join(", ") : "reply"}${reused ? " (saved answer reused, no new call)" : ""}`,
          ms: step.durationMs ?? 0,
          detail: JSON.stringify({
            model: MODEL,
            effort: EFFORT,
            key: log[i]?.key,
            reused,
            step: i,
            savedMessageIds: step.savedMessageIds,
            request: readRequest(step.request.body),
            response: output,
            usage: tokenCounts(log[i]?.result?.usage),
          }),
        });
      },
    });
    try {
      await agent.generateText(
        ctx,
        { userId, threadId },
        {
          promptMessageId,
          providerOptions: { anthropic: { effort: EFFORT } },
          // Keep the exact request for the X-ray.
          include: { requestBody: true },
          // The same on every call, and marked for Anthropic's prompt cache (tools and this prompt).
          instructions: { role: "system", content: INSTRUCTIONS, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
          // Read again before every model call and sent last, after this reply's own tool calls, so
          // it always shows what they did. The prompt above stays the same and can be cached.
          contextMessage: async () => {
            const c0 = Date.now();
            const c = await ctx.runQuery(internal.training.coachContext, { userId, since: t.startedAt });
            // Where the time before the first model call went.
            if (!timed && t.generation === 0) {
              timed = true;
              const done = Date.now();
              await ctx.runMutation(internal.xray.record, {
                userId,
                key: turnId,
                kind: "note",
                label: `⏱ Before the model: queue ${actionAt - t.startedAt}ms, begin ${begunAt - actionAt}ms, thread ${c0 - begunAt}ms, state ${done - c0}ms`,
                ms: done - t.startedAt,
                detail: JSON.stringify({ queue: actionAt - t.startedAt, begin: begunAt - actionAt, thread: c0 - begunAt, state: done - c0 }),
              });
            }
            return [
              "[From the app, not the user. Current state:]",
              currentState(c, localTime),
              t.markedAt === null ? "" : markNote(Date.now() - t.markedAt),
              t.spoken.length ? `Since they spoke, the app has said aloud: "${t.spoken.join(" ")}"` : "",
              t.unsaid.length ? `Never said aloud, so they haven't heard it: your earlier words in this reply ("${t.unsaid.join(" ")}"). Say what they need to hear now.` : "",
            ].filter(Boolean).join("\n");
          },
        },
      );
    } catch (e) {
      // Over budget: the refused step saved nothing, so the turn gets a plain answer and doesn't retry.
      if (!ModelCallRefusedError.isInstance(e)) throw e;
      await ctx.runMutation(internal.turns.limited, { turnId, text: LIMIT_REPLY });
      return null;
    }
    // A final answer (no tools to run): speak it now instead of waiting for another step.
    const s = await ctx.runQuery(internal.turns.state, { turnId });
    if (s.kind === "done") await speakReply(ctx, { turnId, speak });
    // Words with tool calls: record them while the writes run (convex/turnSpeech.ts).
    else if (s.kind === "needsTools" && s.pending.some((c) => c.spoke)) await ctx.runMutation(internal.turnSpeech.prepare, { turnId, speak });
    return null;
  }
}
