// The coach as a @convex-dev/agent Agent. One thread per user holds the conversation.
//
// Two kinds of tools:
// - Read-only (howTo, findExercises, getHistory, getBests) have `execute` and run inside a
//   generation, so the model can look things up and keep going.
// - Writes (logging sets, timers, workouts...) have NO `execute`. The model proposes them, the
//   generation stops, and the turn workflow applies each one in a mutation that also saves its
//   result to the thread (convex/turns.ts). That makes every write exactly-once.

import { picturesAllowed } from "./device";
import { LIMIT_REPLY } from "./voices";
import { Agent, createTool, isStepCount, ModelCallRefusedError } from "@convex-dev/agent";
import type { LanguageModelMiddleware } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, type ActionCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { speakReply, speakText } from "./coach";
import { currentState, INSTRUCTIONS } from "./coachPrompt";
import { readRequest } from "./xray";
import { isBudgetLimit, metered } from "./budget";
import { keyedCalls, type CallLog } from "./modelCalls";
import { askFinished, routed, type Route } from "./router";
import { envSettings, settingsFor, thinkingOff, vSettings, type Settings } from "./settings";

// Sonnet 5.5 at low effort answers in ~1.5s on the coach prompt; Opus 5.5 always reasons and
// takes ~4.5s, too slow between sets. Override with COACH_MODEL / COACH_EFFORT.
// COACH_THINKING=off: a model that thinks first goes from its thoughts straight to its tool
// calls, saying nothing, so every write cost a second call for the words (on Sonnet 5.5,
// @ai-sdk/anthropic sends "off" as between_tools thinking, which skips the thinking up front).
export const DEFAULT_MODEL = envSettings().fast;

/**
 * Where a spoken sentence ends in `text`, or -1. A sentence is at least 12 characters, so
 * "OK." or "Mr." doesn't become a clip of its own.
 */
function sentenceEnd(text: string, first = false): number {
  const re = /[.!?]["”')\]]*\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) if (m.index >= 11) return m.index + m[0].length;
  // The reply's first words are what the user waits for: a long first sentence goes out at its
  // first clause break, so its audio is made (and heard) sooner.
  if (first) {
    const clause = /[,;:—–]\s+/g;
    while ((m = clause.exec(text))) if (m.index >= 12) return m.index + m[0].length;
  }
  return -1;
}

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

/** One step of a routine (schema.ts, vRoutineItem), for saveRoutine and runRoutine. */
const zRoutineItem = z.object({
  exercise: z.string().describe("Any movement, in the library or not."),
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
  cues: z.array(z.string()).optional().describe("How to do it, a few words each (\"Ribs down.\"), as their trainer or they said it. Said during the step."),
});

const done = z.string();
/** Which logged set: as "Done so far" or "Previous 14 days" lists them. Leave all out for the most recent set. */
const whichSet = {
  setOf: z.string().optional().describe("The exercise whose set it is, as \"Done so far\" or \"Previous 14 days\" names it"),
  number: z.number().optional().describe("Which of that exercise's sets that day, counting from 1 in the order listed; leave out for its latest"),
  day: z.string().optional().describe("The day it was logged, as \"Previous 14 days\" lists it (YYYY-MM-DD); leave out for the workout under way, or today if none"),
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
    description: "Start a countdown timer on the user's phone: one at a time. Exercises done back to back go to runRoutine as steps, which times each after the one before.",
    inputSchema: z.object({
      seconds: z.number(),
      exercise: z
        .string()
        .optional()
        .describe("What the countdown times (plank, wall sit, a stretch, a hold, slow breathing); the set is logged automatically when it ends or is stopped. Leave out only for rest between sets."),
      continues: z
        .boolean()
        .optional()
        .describe("True only for more time on the hold that just ended (\"fifteen more seconds\" right after the plank). Its time is added to that set instead of making a new one."),
      perSide: z
        .boolean()
        .optional()
        .describe("For \"X per side\": `seconds` is one side. One countdown runs both sides, says \"Switch sides.\" halfway, and logs a set per side. For one side alone (\"now my other side\"), leave it out: `seconds` is that side's time."),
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
  switchSides: createTool({
    description:
      "End this side of the running per-side countdown now and start the other side's full time (\"that's it on this side\", \"I only did a minute on that side\"). The side ended keeps the time they held. In a routine, this is how the step's first side ends early; routine next would end both sides.",
    inputSchema: z.object({}),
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
    inputSchema: z.object({
      ...whichSet,
      change: z
        .object({ exercise: z.string().optional().describe("A different exercise"), ...setFields })
        .describe("Only what the user changed or added. Every detail left out stays as logged."),
    }),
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
    description: "Save or replace a named routine the user can start later (or share with shareRoutine). It shows under your reply as a card they can edit.",
    inputSchema: z.object({
      name: z.string(),
      replaces: z.string().optional().describe("The name of a saved routine this one replaces, when the name changes (a rename, a misspelled name fixed). That routine is removed."),
      focus: z.string().optional(),
      items: z.array(
        zRoutineItem,
      ),
    }),
    outputSchema: done,
  }),
  showRoutines: createTool({
    description: "Show saved routines under your reply as cards the user can read and edit, when they want to see or change them. The cards list every step, so your words don't need to.",
    inputSchema: z.object({
      names: z.array(z.string()).optional().describe("The routines to show; leave out for all of them"),
    }),
    outputSchema: done,
  }),
  trainerLink: createTool({
    description:
      "A link for the user's own trainer or physical therapist to set the week's assignments, or turn such links off. The trainer writes the assignments on the page, and they arrive in this chat as a routine. A button to send it appears under your reply; the user sends it.",
    inputSchema: z.object({
      action: z.enum(["make", "turnOff"]),
      trainerName: z.string().optional().describe("The trainer's first name, only if the user said it"),
      draftRoutine: z.string().optional().describe("For make: a saved routine for the trainer to check and correct before it's final, such as one you drafted from their session. Leave out for a blank page."),
    }),
    outputSchema: done,
  }),
  shareWorkout: createTool({
    description:
      "Make a link to an overview of a workout they did (each exercise and its sets as logged, the routine and how long it took), when they want to send it to their trainer or anyone (\"send my trainer an overview of today's session\"). A button to send it appears under your reply; the user sends it. For a routine for someone to do, use shareRoutine instead.",
    inputSchema: z.object({
      toName: z.string().optional().describe("Who it's for, by first name, only if they said it"),
      note: z.string().optional().describe("Anything they asked to tell them with it, in their words (\"the side plank felt hard on my left shoulder\")"),
      day: z.string().optional().describe("The workout's day (YYYY-MM-DD) as \"Previous 14 days\" lists it; leave out for the latest workout"),
    }),
    outputSchema: done,
  }),
  shareRoutine: createTool({
    description:
      "Make a link to a routine for a friend to do, when they want to send or share one. For a new routine, call saveRoutine and then this in the same response. The friend opens the link, sees who it's from, and their coach greets them by name and runs it. A button to send it appears under your reply; the user sends it.",
    inputSchema: z.object({
      routineName: z.string(),
      friendName: z.string().optional().describe("The friend's first name, only if they said it. Leave it out otherwise; the greeting then has no name."),
      fromName: z.string().describe("The user's own first name, from what they've told you; ask if you don't know it."),
      called: z.string().optional().describe("What the greeting calls it: \"morning movement\" in \"made this little morning movement for you\". Default: the routine's name."),
    }),
    outputSchema: done,
  }),
  runRoutine: createTool({
    description:
      "Run a routine start to finish: a saved one by name, or steps given here for exercises done back to back (\"hollow body for ten seconds, then side lunges for two minutes\"), which aren't saved. The app announces each step, runs its countdown (switching sides), logs it, and moves on by itself. Steps with no time wait for the user to say done.",
    inputSchema: z.object({
      routineName: z.string().optional().describe("A saved routine; leave out when giving steps"),
      steps: z.array(zRoutineItem).optional().describe("Steps to run without saving them, in order"),
    }),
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
      did: z
        .object({ durationSec: z.number().optional(), reps: z.number().optional() })
        .optional()
        .describe("For next: what they said they did on this set (\"a minute on each side\": durationSec 60), logged in place of the countdown's time. Per side for a per-side step. Leave out when they didn't say."),
    }),
    outputSchema: done,
  }),
  adjustRoutineStep: createTool({
    description:
      "Change the routine step they're on, for this run: its time, reps, sets, sides, cues, or the rest between its sets (\"make it thirty seconds a side\", \"just two sets\", \"no rest between these\"). A new time or rep count starts the set over; a new rest applies from the next set.",
    // Every field of a step but the exercise, so a change the user asks for always has a field.
    inputSchema: zRoutineItem.omit({ exercise: true }),
    outputSchema: done,
  }),
  logBodyWeight: createTool({
    description: "Record the user's body weight. Also saved to Apple Health.",
    inputSchema: z.object({
      weight: z.number(),
      unit: z.enum(["lb", "kg"]),
      confirmed: z.boolean().optional().describe("They confirmed a weight far from their last one"),
    }),
    outputSchema: done,
  }),
  fixPicture: createTool({
    description: "Draw a new picture of an exercise when the user says the one on their screen is wrong. It replaces that picture for everyone, in about half a minute.",
    inputSchema: z.object({
      exercise: z.string(),
      problem: z.string().describe("What's wrong with the picture, as the user put it: \"that's a side plank, not a plank\""),
    }),
    outputSchema: done,
  }),
  remember: createTool({
    description: "Keep something the user told you about themselves (their name, an injury, a preference) for every later conversation.",
    inputSchema: z.object({
      fact: z.string().describe("One short fact in the third person, e.g. \"Their name is Seth\", \"Left knee hurts on deep squats\""),
      replaces: z.string().optional().describe("A word from an older fact this one replaces, e.g. \"name\""),
    }),
    outputSchema: done,
  }),
  forget: createTool({
    description: "Forget something remembered about the user, when they say it's wrong or no longer true.",
    inputSchema: z.object({ about: z.string().describe("A word or phrase from the fact") }),
    outputSchema: done,
  }),
  removeBodyWeight: createTool({
    description: "Delete a body weight the user says was wrong, here and in Apple Health.",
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
  lookAtCamera: createTool({
    description:
      "Look at one picture from the phone's camera, from now or up to a minute ago, when the joint numbers in the state can't answer: form details like a rounded back or head position, what's in view, equipment. The phone asks the user out loud and with an Allow card, and sends nothing unless they say yes, so your reply only says what you'd like to look at, in a few words. Returns the picture, or that they said no.",
    inputSchema: z.object({
      secondsAgo: z.number().min(0).max(60).optional().describe("When to look, in seconds before the user's last words; leave out for the moment they spoke"),
      question: z.string().describe("What you're looking for, e.g. \"Does their lower back round at the bottom of the squat?\""),
    }),
    outputSchema: done,
  }),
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
export const readTools = {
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

/** The coach's tools as a replay offers them: the same names and inputs, never run (convex/evals.ts). */
export const replayTools = Object.fromEntries(
  Object.entries(agentOptions.tools).map(([name, t]: [string, any]) => [name, { description: t.description, inputSchema: t.inputSchema }]),
);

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
    wrapStream: async (o) => {
      try {
        return await m.wrapStream!(o);
      } catch (e) {
        if (isBudgetLimit(e)) throw new ModelCallRefusedError("Over the AI budget", { data: (e as ConvexError<any>).data, cause: e });
        throw e;
      }
    },
  };
}

/**
 * Marks the end of the thread's history for Anthropic's prompt cache, alongside the mark on the
 * system prompt (which covers the tools before it). The app state is sent last and changes every
 * call, so the mark goes on the message before it: the next call, and the next step of this
 * one, read everything up to there from the cache and send only what's new. The history window
 * keeps its start for several turns so that prefix stays the same (turns.ts, historySize).
 * Without an app state (the planner), the mark goes on the last message, so each step of a
 * tool loop reads the one before it from the cache.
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

/**
 * The context with each tool result moved up to just after the assistant message that called
 * the tool. Something said while a turn runs is saved when it's said, which can be between a
 * call and its result (turns.ts, beginGeneration). The provider wants the result right after the
 * call, and the model should read the line as said after what the tools did.
 */
export function toolResultsAfterCalls<M extends { role: string; content: unknown }>(messages: M[]): M[] {
  type Part = { type?: string; toolCallId?: string };
  const parts = (m: M): Part[] => (Array.isArray(m.content) ? (m.content as Part[]) : []);
  const callIds = (m: M) => (m.role === "assistant" ? parts(m).flatMap((p) => (p.type === "tool-call" && p.toolCallId ? [p.toolCallId] : [])) : []);
  const answers = (m: M, ids: Set<string>) => m.role === "tool" && parts(m).some((p) => p.type === "tool-result" && ids.has(p.toolCallId ?? ""));
  const out = [...messages];
  for (let i = 0; i < out.length; i++) {
    const ids = new Set(callIds(out[i]!));
    if (!ids.size) continue;
    // Results already right after the call stay; any found further on move up behind them.
    let at = i + 1;
    while (at < out.length && answers(out[at]!, ids)) at++;
    for (let j = at + 1; j < out.length; j++) {
      if (!answers(out[j]!, ids)) continue;
      const [result] = out.splice(j, 1);
      out.splice(at++, 0, result!);
    }
  }
  return out;
}

export const generate = internalAction({
  args: { turnId: v.id("turns"), speak: v.optional(v.boolean()), localTime: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => runGeneration(ctx, args),
});

/**
 * The phone starts its turn's first model call itself, right after `say` returns, instead of
 * waiting for the scheduler to run `generate` (150 to 250ms). The workflow still runs its own
 * generate step, which finds this one holding the turn and goes on from what it did.
 */
export const start = action({
  args: { messageId: v.id("messages"), speak: v.optional(v.boolean()), localTime: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { messageId, ...args }): Promise<null> => {
    // Typed for a different convex version than this one, so the action ctx is passed as any.
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    const turnId = await ctx.runQuery(internal.turns.turnOfMessage, { messageId, userId });
    if (!turnId) return null;
    return await runGeneration(ctx, { turnId, ...args });
  },
});

/**
 * What the app calls when the user says something: saves it (conversation.say) and makes the
 * turn's first model call, in one round trip. The app finds its message by `clientId` and the
 * reply by that message, so it doesn't wait for this to return.
 */
export const talk = action({
  // `audio: "phone"`: the app fetches each streamed sentence's audio itself (http.ts, /speech).
  // `draft`: the user paused but may go on (conversation.ts, commitDraft and dropDraft).
  // `heardParts`: they talked over the reply in flight; how many of its sentences they heard.
  args: { text: v.string(), clientId: v.string(), speak: v.optional(v.boolean()), localTime: v.optional(v.string()), audio: v.optional(v.literal("phone")), draft: v.optional(v.boolean()), heardParts: v.optional(v.union(v.number(), v.int64())) },
  // Not null: the app's "result not needed" decoder takes any JSON value but fails on null.
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    // Typed for a different convex version than this one, so the action ctx is passed as any.
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await talkFor(ctx, userId, args);
  },
});

/** `talk` for a given user, for tests (drafts, talking over a reply): the phone's exact path. */
export const talkAs = internalAction({
  args: { userId: v.id("users"), text: v.string(), clientId: v.string(), speak: v.optional(v.boolean()), localTime: v.optional(v.string()), audio: v.optional(v.literal("phone")), draft: v.optional(v.boolean()), heardParts: v.optional(v.union(v.number(), v.int64())) },
  returns: v.boolean(),
  handler: async (ctx, { userId, ...args }): Promise<boolean> => await talkFor(ctx, userId, args),
});

async function talkFor(
  ctx: ActionCtx,
  userId: Id<"users">,
  { text, clientId, speak, localTime, audio, draft, heardParts: heard }: { text: string; clientId: string; speak?: boolean; localTime?: string; audio?: "phone"; draft?: boolean; heardParts?: number | bigint },
): Promise<boolean> {
  {
    // The phone's Swift Int arrives as an int64.
    const heardParts = heard === undefined ? undefined : Number(heard);
    const said = await ctx.runMutation(internal.conversation.sayAndBegin, {
      userId,
      text,
      clientId,
      stream: true,
      starts: true,
      ...(audio === "phone" ? { audioByPhone: true } : {}),
      ...(draft ? { draft } : {}),
      ...(heardParts !== undefined ? { heardParts } : {}),
      ...(speak !== undefined ? { speak } : {}),
      ...(localTime ? { localTime } : {}),
    });
    if (said.turnId) await runGeneration(ctx, { turnId: said.turnId, speak, localTime, began: said.began as Began | { busy: true } | null });
    return true;
  }
}

/**
 * Jev's probability that the user has finished speaking, from the words heard before a short
 * pause (router.ts, askFinished). The app decides how long to keep waiting from it.
 */
export const heardAll = action({
  // `clientId`: the draft these words were sent as. With it, the interjection is only returned
  // if it's kept for that draft's turn before its prompt is built (conversation.setOpener), so
  // the reply knows it was said and the chat shows it.
  args: { text: v.string(), clientId: v.optional(v.string()) },
  // `sound`: what the phone says the moment the user is done, while the reply is made (router.ts).
  returns: v.object({ p: v.number(), ms: v.number(), sound: v.union(v.string(), v.null()) }),
  handler: async (ctx, { text, clientId }): Promise<{ p: number; ms: number; sound: string | null }> => {
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) throw new Error("Not signed in");
    return await judgeFor(ctx, userId, text, clientId);
  },
});

/** heardAll for a given user, from the CLI and tests. */
export const heardAllAs = internalAction({
  args: { userId: v.id("users"), text: v.string(), clientId: v.optional(v.string()) },
  returns: v.object({ p: v.number(), ms: v.number(), sound: v.union(v.string(), v.null()) }),
  handler: async (ctx, { userId, text, clientId }): Promise<{ p: number; ms: number; sound: string | null }> => judgeFor(ctx, userId, text, clientId),
});

/** `lines`: the recent chat lines Jev reads, if the caller started reading them already (hear.ts). */
export async function judgeFor(ctx: ActionCtx, userId: Id<"users">, text: string, clientId?: string, lines?: Promise<string[]>): Promise<{ p: number; ms: number; sound: string | null }> {
  {
    const recent: string[] = await (lines ?? ctx.runQuery(internal.conversation.recentLines, { userId }));
    const { p, ms, sound } = await askFinished(recent, text.slice(0, 400));
    if (!sound || !clientId) return { p, ms, sound };
    const kept: boolean = await ctx.runMutation(internal.conversation.setOpener, { userId, clientId, text: sound });
    return { p, ms, sound: kept ? sound : null };
  }
}

async function runGeneration(
  ctx: ActionCtx,
  { turnId, speak, localTime, began }: { turnId: Id<"turns">; speak?: boolean; localTime?: string; began?: Began | { busy: true } | null },
): Promise<null> {
  const actionAt = Date.now();
  // beginGeneration claims the turn's model call (talk claimed it already, with the words). If
  // another generate holds it, wait for that one, then the workflow reads the thread again and
  // goes on from what it did.
  const t: Began | { busy: true } | null = began !== undefined ? began : await ctx.runMutation(internal.turns.beginGeneration, { turnId });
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
}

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
  settings: Settings;
  streams: boolean;
  history: number;
};

async function generateOnce(
  ctx: ActionCtx,
  { turnId, speak, localTime, actionAt, t }: { turnId: Id<"turns">; speak?: boolean; localTime?: string; actionAt: number; t: Began },
): Promise<null> {
  {
    const begunAt = Date.now();
    let timed = false;
    const { userId, threadId, promptMessageId } = t;
    const S = t.settings;
    const MODEL = S.fast;
    const EFFORT = S.effort;
    const thinking = S.fastThinkingOff ? thinkingOff : {};
    // Settlements of streamed calls' costs, and the sentences' recordings: waited on before returning.
    const pending: Promise<unknown>[] = [];
    // A turn that waited (on the phone, say) starts again here, and the state is read afresh: it
    // then holds what this turn already logged, which must not read as something done earlier.
    const log: CallLog = [];
    // Fast model first, Jev picks the strong one for hard turns (convex/router.ts).
    const route: Route | null = S.strong && S.strong !== MODEL ? { fast: MODEL, strong: S.strong, strongThinkingOff: S.strongThinkingOff, setup: S.jevSetup, threshold: S.jevThreshold } : null;
    // While a routine runs, every reply has to fit its clock: which step, paused or not, when they
    // really started. Haiku got those wrong on 2026-11-24 (started a second timer beside the
    // routine's, answered "I'm starting now" with words and no restart), so the strong model
    // answers. "Done" on a step still moves on at once through the fast path (fast.ts).
    if (route && (await ctx.runQuery(internal.routineRun.activeRunOf, { userId }))) route.chosen = route.strong;
    const modelNow = () => route?.chosen ?? MODEL;
    const agent = new Agent(components.agent, {
      ...agentOptions,
      // A window that starts at the same message for several turns, so it stays cached (turns.ts, historySize).
      contextOptions: { ...agentOptions.contextOptions, recentMessages: t.history },
      contextHandler: async (_ctx, { allMessages }) => toolResultsAfterCalls(allMessages),
      languageModel: convexGateway.messages(MODEL),
      // Built for each step. Saved answers first: a reused answer is never metered (or charged) again.
      languageModelMiddleware: (_ctx, call) => [
        cachedHistory,
        keyedCalls(ctx, { prefix: `${promptMessageId}:g${t.generation}`, stepNumber: call.stepNumber, model: MODEL, turnId, userId, log }),
        refusingOverBudget(metered(ctx, { userId, model: modelNow(), action: "coach turn", pending })),
        ...(route ? [routed(route)] : []),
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
          label: `Model → ${calls.length ? calls.join(", ") : "reply"}${reused ? " (saved answer reused, no new call)" : ""}${route && i === 0 && route.jevMs !== undefined ? ` · Jev ${route.p?.toFixed(2) ?? "no answer"} in ${route.jevMs}ms → ${modelNow().split("/").pop()}` : ""}`,
          ms: step.durationMs ?? 0,
          detail: JSON.stringify({
            model: modelNow(),
            ...(route && i === 0 ? { route: { jevProbabilityHard: route.p, jevMs: route.jevMs, error: route.error, raced: route.raced } } : {}),
            effort: EFFORT,
            settings: S,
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
    // Each sentence is said as soon as it's written (convex/turnSpeech.ts, streamPart). The
    // workflow reads the thread when this returns, so it waits for every step to be saved.
    // The state for the first model call, read while agent.streamText reads the thread
    // (turns.begin leaves it out); contextMessage waits for it. Later steps read it again.
    let prefetched: Promise<any> | null = ctx.runQuery(internal.training.coachContext, { userId, since: t.startedAt });
    prefetched.catch(() => {});
    // What the app said since the user spoke; the first call adds its opener (contextMessage).
    let spoken = t.spoken;
    // The first call's opener (turns.ts, takeFirstOpener), claimed here rather than when the
    // words were saved, so Jev's pick, sent alongside the words, has longer to arrive. It runs
    // while agent.streamText reads the thread, and contextMessage waits for it.
    const claim = t.generation === 0 ? ctx.runMutation(internal.turns.takeFirstOpener, { turnId }).catch(() => null) : null;
    // Jev's model pick, made while the words were transcribed (hear.ts), is this turn's model:
    // the page paces the opener by it, so the turn mustn't pick again. A routine's rule (above)
    // still wins. contextMessage waits for the claim, so this is set before the first model call.
    void claim?.then((o) => {
      if (!route || route.chosen || !o?.route) return;
      route.chosen = o.route.strong ? route.strong : route.fast;
      route.p = o.route.p;
      route.jevMs = 0;
    });
    let firstOpener: Promise<string | null> | null = claim ? claim.then((o) => o?.text ?? null) : null;
    let stepsSaved = 0;
    let firstWordsAt: number | null = null;
    const voice = speak === false ? null : await ctx.runQuery(internal.users.voiceOf, { userId });
    // A dropped draft or a talked-over reply stops the request mid-stream: an action can't be
    // stopped from outside, so it checks its turn while it streams (turns.stillWanted).
    const stop = new AbortController();
    const watch = setInterval(() => {
      ctx.runQuery(internal.turns.stillWanted, { turnId }).then(
        (wanted) => {
          if (!wanted && !stop.signal.aborted) stop.abort();
        },
        () => {},
      );
    }, 150);
    try {
      const result = await agent.streamText(
        ctx,
        { userId, threadId },
        {
          abortSignal: stop.signal,
          onStepFinish: () => {
            stepsSaved++;
          },
          promptMessageId,
          // lookAtCamera only for users whose pictures may be looked at, so the tools and the
          // state's camera line (pose.ts, poseLine) say the same thing.
          ...(picturesAllowed(userId) ? {} : { activeTools: Object.keys(agentOptions.tools).filter((n) => n !== "lookAtCamera") as any }),
          providerOptions: { anthropic: { effort: EFFORT, ...thinking } },
          // Keep the exact request for the X-ray.
          include: { requestBody: true },
          // The same on every call, and marked for Anthropic's prompt cache (tools and this prompt).
          instructions: { role: "system", content: INSTRUCTIONS, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
          // Read again before every model call and sent last, after this reply's own tool calls, so
          // it always shows what they did. The prompt above stays the same and can be cached.
          contextMessage: async () => {
            const c0 = Date.now();
            const opening = firstOpener;
            firstOpener = null;
            // The first call's state came with beginGeneration; later steps read it again.
            const c = await (prefetched ?? ctx.runQuery(internal.training.coachContext, { userId, since: t.startedAt }));
            prefetched = null;
            const opener = opening ? await opening : null;
            if (opener) spoken = [opener, ...spoken];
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
            // Sent as a user-role message, and the provider joins it to the user's own words when
            // it follows them, so the tags are what marks where the app's part begins and ends.
            const body = [
              currentState(c, localTime),
              t.markedAt === null ? "" : markNote(Date.now() - t.markedAt),
              spoken.length ? `Since they spoke, the app has said aloud: "${spoken.join(" ")}"` : "",
              t.unsaid.length ? `Never said aloud, so they haven't heard it: your earlier words in this reply ("${t.unsaid.join(" ")}"). Say what they need to hear now.` : "",
            ].filter(Boolean).join("\n");
            return `<app_state>\n${body}\n</app_state>`;
          },
        },
      );
      // Sentences go out in order, each as soon as it ends; the rest when the words stop (a tool
      // call follows, or the step ends).
      let said: Promise<void> = Promise.resolve();
      let buffer = "";
      // Whether this call has sent any words yet (sentenceEnd splits the first at a clause).
      let spokeAny = t.generation > 0;
      const flush = (all: boolean) => {
        if (!t.streams) return;
        for (;;) {
          const end = all ? buffer.length : sentenceEnd(buffer, !spokeAny);
          if (end <= 0) break;
          const text = buffer.slice(0, end).trim();
          buffer = buffer.slice(end);
          if (!text) continue;
          spokeAny = true;
          const next = said.then(() => ctx.runMutation(internal.turnSpeech.streamPart, { turnId, text, speak: speak !== false, model: modelNow() }));
          said = next.then(() => {});
          // Recordings run side by side; the parts' order is set by streamPart above.
          pending.push(
            next.then(async (where) => {
              // The app fetches it itself (http.ts, /speech), or turnSpeech.recordPart does.
              if (!where || speak === false || where.byPhone) return;
              const { byPhone: _, ...at } = where;
              const audioUrl = await speakText(ctx, text, voice, userId);
              await ctx.runMutation(internal.turnSpeech.partRecorded, { ...at, ...(audioUrl ? { audioUrl } : {}) });
              if (firstWordsAt === null) {
                firstWordsAt = Date.now();
                await ctx.runMutation(internal.xray.record, {
                  userId,
                  key: turnId,
                  kind: "speech",
                  label: "First sentence recorded (streamed)",
                  ms: firstWordsAt - t.startedAt,
                  detail: JSON.stringify({ text, audioUrl, how: "Said while the model was still writing the rest." }),
                });
              }
            }),
          );
          if (all) break;
        }
      };
      for await (const part of result.fullStream as AsyncIterable<any>) {
        if (part.type === "text-delta") {
          buffer += part.text ?? part.delta ?? "";
          flush(false);
        } else if (part.type === "tool-call" || part.type === "finish-step") flush(true);
        else if (part.type === "abort") break;
        else if (part.type === "error") throw part.error;
      }
      if (stop.signal.aborted) throw stop.signal.reason ?? new Error("aborted");
      flush(true);
      await said;
      const steps = await result.steps;
      for (let i = 0; stepsSaved < steps.length && i < 200; i++) await new Promise((r) => setTimeout(r, 10));
    } catch (e) {
      clearInterval(watch);
      // Dropped or talked over: nothing of this call is wanted. The workflow finishes a dropped
      // turn, and starts a new call for words said over the reply (turns.ts, `injected`). An
      // aborted stream never reports its usage, so its cost settlement never ends: wait a moment
      // for the recordings, not for that.
      if (stop.signal.aborted) {
        await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, 1000))]);
        await ctx.runMutation(internal.xray.record, { userId, key: turnId, kind: "note", label: "✂️ Model call aborted: they kept talking", ms: Date.now() - begunAt, detail: JSON.stringify({ how: "The draft was dropped or the reply was talked over, so the request was stopped mid-stream." }) });
        return null;
      }
      await Promise.allSettled(pending);
      // Over budget: the refused step saved nothing, so the turn gets a plain answer and doesn't retry.
      if (!ModelCallRefusedError.isInstance(e)) throw e;
      await ctx.runMutation(internal.turns.limited, { turnId, text: LIMIT_REPLY });
      return null;
    }
    clearInterval(watch);
    if (KEEP_WARM && route?.chosen === route?.strong && route) await scheduleWarm(ctx, userId, threadId);
    // A final answer (no tools to run): speak it now instead of waiting for another step.
    const s = await ctx.runQuery(internal.turns.state, { turnId });
    if (s.kind === "done") await speakReply(ctx, { turnId, speak });
    // Words with tool calls: record them while the writes run (convex/turnSpeech.ts).
    else if (s.kind === "needsTools" && s.pending.some((c) => c.spoke)) await ctx.runMutation(internal.turnSpeech.prepare, { turnId, speak });
    await Promise.allSettled(pending);
    return null;
  }
}

// ---------- keeping the strong model's cache warm ----------
//
// Jev sends only some turns to the strong model, so its prompt cache (5 minutes) is often gone
// by its next turn, and that turn sends the whole prompt uncached: about a second slower and
// 25 times the price of reading it from the cache. With COACH_KEEP_WARM=on, while the user is
// working out (a turn in the last 10 minutes), a one-token call reads the cache shortly before
// it would expire. The call sends exactly what a turn would (same prompt, tools, history and
// options, agent.ts), so it reads, and so refreshes, the same cache.
const KEEP_WARM = process.env.COACH_KEEP_WARM === "on";
const WARM_EVERY_MS = 270_000;
const ACTIVE_MS = 600_000;

async function scheduleWarm(ctx: ActionCtx, userId: Id<"users">, threadId: string) {
  const at = Date.now();
  await ctx.runMutation(internal.agent.strongCalled, { userId, at });
  await ctx.scheduler.runAfter(WARM_EVERY_MS, internal.agent.keepWarm, { userId, threadId, at });
}

export const strongCalled = internalMutation({
  args: { userId: v.id("users"), at: v.number() },
  returns: v.union(v.null(), v.object({ lastTurnAt: v.number(), calledAt: v.number(), settings: vSettings })),
  handler: async (ctx, { userId, at }) => {
    const u = await ctx.db.get(userId);
    if (!u) return null;
    if (at > (u.strongCalledAt ?? 0)) await ctx.db.patch(userId, { strongCalledAt: at });
    // When they last said something.
    const recent = await ctx.db.query("messages").withIndex("by_user_at", (q) => q.eq("userId", userId)).order("desc").take(20);
    return { lastTurnAt: recent.find((m) => m.role === "user")?.at ?? 0, calledAt: Math.max(at, u.strongCalledAt ?? 0), settings: settingsFor(u) };
  },
});

/**
 * One output token from the strong model, sent exactly as a turn would send it (same prompt,
 * tools, options and history), so it reads and refreshes the same prompt cache.
 */
async function warmStrong(ctx: ActionCtx, userId: Id<"users">, threadId: string, settings: Settings) {
  const STRONG_MODEL = settings.strong!;
  const history = await ctx.runMutation(internal.turns.historyNow, { threadId });
  const started = Date.now();
  let usage: any;
  try {
    const agent = new Agent(components.agent, {
      ...agentOptions,
      contextOptions: { ...agentOptions.contextOptions, recentMessages: history },
      languageModel: convexGateway.messages(STRONG_MODEL),
      languageModelMiddleware: [cachedHistory, metered(ctx, { userId, model: STRONG_MODEL, action: "keep cache warm" })],
      callSettings: { maxOutputTokens: 1 },
    });
    const r = await agent.generateText(
      ctx,
      { userId, threadId },
      {
        // The strong model's options in a turn (router.ts, forStrong).
        providerOptions: { anthropic: { effort: settings.effort, ...(settings.strongThinkingOff ? thinkingOff : {}) } },
        instructions: { role: "system", content: INSTRUCTIONS, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } },
        contextMessage: "<app_state>\nKeeping the cache warm; no reply is used.\n</app_state>",
        stopWhen: isStepCount(1),
        // Never run a tool: the same definitions, without execute.
        tools: replayTools as any,
      },
      { storageOptions: { saveMessages: "none" } },
    );
    usage = { ...tokenCounts(r.usage), sdk: r.usage, meta: (r as any).providerMetadata };
  } catch (e) {
    console.warn("warmStrong failed", e);
  }
  await ctx.runMutation(internal.xray.record, {
    userId,
    key: `warm:${userId}`,
    kind: "model",
    label: `Model → keep ${STRONG_MODEL.split("/").pop()} cache warm`,
    ms: Date.now() - started,
    detail: JSON.stringify({ model: STRONG_MODEL, usage, history }),
  });
  return usage;
}

export const keepWarm = internalAction({
  args: { userId: v.id("users"), threadId: v.string(), at: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, threadId, at }) => {
    if (!KEEP_WARM) return null;
    // Reads the state without changing it (an older `at` never moves strongCalledAt back).
    const s = await ctx.runMutation(internal.agent.strongCalled, { userId, at });
    // A later strong call refreshed the cache and planned its own warm-up; or the workout is over.
    if (!s?.settings.strong || s.calledAt > at || Date.now() - s.lastTurnAt > ACTIVE_MS) return null;
    await warmStrong(ctx, userId, threadId, s.settings);
    await scheduleWarm(ctx, userId, threadId);
    return null;
  },
});
