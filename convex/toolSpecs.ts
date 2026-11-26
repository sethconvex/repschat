// What the coach's model is told about each tool: its description and input, in zod, which
// keeps a description on every field. convex/inbox/coach.ts turns each into an engine tool
// (`tool` from @convex-dev/agent/log) whose Convex kind says what running it does.

import { z } from "zod";

type Spec = { description: string; inputSchema: z.ZodObject<any> };
const spec = (s: Spec) => s;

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

/** Which logged set: as "Done so far" or "Previous 14 days" lists them. Leave all out for the most recent set. */
const whichSet = {
  setOf: z.string().optional().describe("The exercise whose set it is, as \"Done so far\" or \"Previous 14 days\" names it"),
  number: z.number().optional().describe("Which of that exercise's sets that day, counting from 1 in the order listed; leave out for its latest"),
  day: z.string().optional().describe("The day it was logged, as \"Previous 14 days\" lists it (YYYY-MM-DD); leave out for the workout under way, or today if none"),
};

/** Tools that change something. */
export const writeTools = {
  startStopwatch: spec({
    description: "Start an open-ended stopwatch for an exercise the user is starting now (plank, run, hold). Stopping it logs the duration.",
    inputSchema: z.object({ exercise: z.string() }),
  }),
  stopStopwatch: spec({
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
  }),
  startTimer: spec({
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
  }),
  sayIf: spec({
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
  }),
  keepGoing: spec({
    description:
      "They're carrying on past the countdown (\"I'm going to keep holding\", \"let me see how long I can go\"), while it runs or just after it ended: it becomes an open stopwatch from when the countdown started, so the set is the whole hold. \"Done\" then stops it (stopStopwatch, or routine next in a routine).",
    inputSchema: z.object({}),
  }),
  extendTimer: spec({
    description: "Add time to (or take time off) the running countdown: 'add fifteen seconds', 'ten more seconds'. Negative to shorten.",
    inputSchema: z.object({ seconds: z.number() }),
  }),
  switchSides: spec({
    description:
      "End this side of the running per-side countdown now and start the other side's full time (\"that's it on this side\", \"I only did a minute on that side\"). The side ended keeps the time they held. In a routine, this is how the step's first side ends early; routine next would end both sides.",
    inputSchema: z.object({}),
  }),
  cancelTimers: spec({
    description: "Stop all running countdown timers.",
    inputSchema: z.object({}),
  }),
  logSet: spec({
    description: "Log one or more identical sets the user did. Starts a workout if none is open.",
    inputSchema: z.object({
      exercise: z.string().describe("Exercise name, e.g. 'Squat', 'Push-up'"),
      count: z.number().optional().describe("Number of identical sets, default 1"),
      ...setFields,
    }),
  }),
  repeatLastSet: spec({
    description: "Log the same set again ('same again', 'one more like that').",
    inputSchema: z.object({ count: z.number().optional() }),
  }),
  editSet: spec({
    description: "Change or add details on a logged set, including one a timer or stopwatch logged: reps done in a timed set, a corrected weight, a different exercise.",
    inputSchema: z.object({
      ...whichSet,
      change: z
        .object({ exercise: z.string().optional().describe("A different exercise"), ...setFields })
        .describe("Only what the user changed or added. Every detail left out stays as logged."),
    }),
  }),
  removeSet: spec({
    description: "Delete a logged set the user says was wrong or didn't happen.",
    inputSchema: z.object(whichSet),
  }),
  startWorkout: spec({
    description: "Begin a workout, optionally with a focus ('core', 'legs') or a saved routine.",
    inputSchema: z.object({ focus: z.string().optional(), routineName: z.string().optional() }),
  }),
  endWorkout: spec({
    description: "Finish the current workout. It is saved to history and to Apple Health.",
    inputSchema: z.object({
      title: z.string().describe("Two to four words, e.g. 'Core and mobility'"),
      summary: z.string().describe("One sentence"),
    }),
  }),
  addExercise: spec({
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
  }),
  saveRoutine: spec({
    description: "Save or replace a named routine the user can start later (or share with shareRoutine). It shows under your reply as a card they can edit.",
    inputSchema: z.object({
      name: z.string(),
      replaces: z.string().optional().describe("The name of a saved routine this one replaces, when the name changes (a rename, a misspelled name fixed). That routine is removed."),
      focus: z.string().optional(),
      items: z.array(
        zRoutineItem,
      ),
    }),
  }),
  showRoutines: spec({
    description: "Show saved routines under your reply as cards the user can read and edit, when they want to see or change them. The cards list every step, so your words don't need to.",
    inputSchema: z.object({
      names: z.array(z.string()).optional().describe("The routines to show; leave out for all of them"),
    }),
  }),
  shareWorkout: spec({
    description:
      "Make a link to an overview of a workout they did (each exercise and its sets as logged, the routine and how long it took), when they want to send it to their trainer or anyone (\"send my trainer an overview of today's session\"). A button to send it appears under your reply; the user sends it. For a routine for someone to do, use shareRoutine instead.",
    inputSchema: z.object({
      toName: z.string().optional().describe("Who it's for, by first name, only if they said it"),
      note: z.string().optional().describe("Anything they asked to tell them with it, in their words (\"the side plank felt hard on my left shoulder\")"),
      day: z.string().optional().describe("The workout's day (YYYY-MM-DD) as \"Previous 14 days\" lists it; leave out for the latest workout"),
    }),
  }),
  trainerLink: spec({
    description:
      "A link for the user's own trainer or physical therapist to set the week's assignments, or turn such links off. The trainer writes the assignments on the page, and they arrive in this chat as a routine. A button to send it appears under your reply; the user sends it.",
    inputSchema: z.object({
      action: z.enum(["make", "turnOff"]),
      trainerName: z.string().optional().describe("The trainer's first name, only if the user said it"),
      draftRoutine: z.string().optional().describe("For make: a saved routine for the trainer to check and correct before it's final, such as one you drafted from their session. Leave out for a blank page."),
    }),
  }),
  shareRoutine: spec({
    description:
      "Make a link to a routine for a friend to do, when they want to send or share one. For a new routine, call saveRoutine and then this in the same response. The friend opens the link, sees who it's from, and their coach greets them by name and runs it. A button to send it appears under your reply; the user sends it.",
    inputSchema: z.object({
      routineName: z.string(),
      friendName: z.string().optional().describe("The friend's first name, only if they said it. Leave it out otherwise; the greeting then has no name."),
      fromName: z.string().describe("The user's own first name, from what they've told you; ask if you don't know it."),
      called: z.string().optional().describe("What the greeting calls it: \"morning movement\" in \"made this little morning movement for you\". Default: the routine's name."),
    }),
  }),
  runRoutine: spec({
    description:
      "Run a routine start to finish: a saved one by name, or steps given here for exercises done back to back (\"hollow body for ten seconds, then side lunges for two minutes\"), which aren't saved. The app announces each step, runs its countdown (switching sides), logs it, and moves on by itself. Steps with no time wait for the user to say done.",
    inputSchema: z.object({
      routineName: z.string().optional().describe("A saved routine; leave out when giving steps"),
      steps: z.array(zRoutineItem).optional().describe("Steps to run without saving them, in order"),
    }),
  }),
  routine: spec({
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
  }),
  adjustRoutineStep: spec({
    description:
      "Change the routine step they're on, for this run: its time, reps, sets, sides, cues, or the rest between its sets (\"make it thirty seconds a side\", \"just two sets\", \"no rest between these\"). A new time or rep count starts the set over; a new rest applies from the next set.",
    // Every field of a step but the exercise, so a change the user asks for always has a field.
    inputSchema: zRoutineItem.omit({ exercise: true }),
  }),
  logBodyWeight: spec({
    description: "Record the user's body weight. Also saved to Apple Health.",
    inputSchema: z.object({
      weight: z.number(),
      unit: z.enum(["lb", "kg"]),
      confirmed: z.boolean().optional().describe("They confirmed a weight far from their last one"),
    }),
  }),
  fixPicture: spec({
    description: "Draw a new picture of an exercise when the user says the one on their screen is wrong. It replaces that picture for everyone, in about half a minute.",
    inputSchema: z.object({
      exercise: z.string(),
      problem: z.string().describe("What's wrong with the picture, as the user put it: \"that's a side plank, not a plank\""),
    }),
  }),
  remember: spec({
    description: "Keep something the user told you about themselves (their name, an injury, a preference) for every later conversation.",
    inputSchema: z.object({
      fact: z.string().describe("One short fact in the third person, e.g. \"Their name is Seth\", \"Left knee hurts on deep squats\""),
      replaces: z.string().optional().describe("A word from an older fact this one replaces, e.g. \"name\""),
    }),
  }),
  forget: spec({
    description: "Forget something remembered about the user, when they say it's wrong or no longer true.",
    inputSchema: z.object({ about: z.string().describe("A word or phrase from the fact") }),
  }),
  removeBodyWeight: spec({
    description: "Delete a body weight the user says was wrong, here and in Apple Health.",
    inputSchema: z.object({ weight: z.number(), unit: z.enum(["lb", "kg"]) }),
  }),
  setGoal: spec({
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
  }),
  updateGoal: spec({
    description: "Mark a goal reached or dropped, by its wording in the current state.",
    inputSchema: z.object({ goal: z.string(), status: z.enum(["done", "dropped"]) }),
  }),  camera: spec({
    description:
      "Turn the phone's camera on or off, or switch between the front camera (the screen faces them, so they can see themselves) and the back camera (wider, sharper, but the screen faces away). The camera is how you watch their form.",
    inputSchema: z.object({
      on: z.boolean().optional().describe("Leave out to only switch cameras"),
      camera: z.enum(["front", "back"]).optional(),
    }),
  }),
  display: spec({
    description:
      "Change how the app draws things, when they ask (\"make the timer bigger\", \"full screen timers\", \"show the chat with the camera\").",
    inputSchema: z.object({
      timerStyle: z.enum(["row", "ring", "giant"]).optional().describe("row: one line; ring: a circle; giant: digits across a room"),
      fullScreenTimers: z.boolean().optional().describe("A timed exercise takes over the whole screen while it runs"),
      transcriptWithCamera: z.boolean().optional().describe("Show the conversation under the camera picture"),
    }),
  }),
};

/**
 * Tools the phone answers: each opens a device request (convex/device.ts), and its answer or
 * timeout is posted to the thread with `coach.complete`.
 */
export const waitTools = {
  lookAtCamera: spec({
    description:
      "Look at one picture from the phone's camera, from now or up to a minute ago, when the joint numbers in the state can't answer: form details like a rounded back or head position, what's in view, equipment. The phone asks the user out loud and with an Allow card, and sends nothing unless they say yes, so your reply only says what you'd like to look at, in a few words. Returns the picture, or that they said no.",
    inputSchema: z.object({
      secondsAgo: z.number().min(0).max(60).optional().describe("When to look, in seconds before the user's last words; leave out for the moment they spoke"),
      question: z.string().describe("What you're looking for, e.g. \"Does their lower back round at the bottom of the squat?\""),
    }),
  }),
  readHeartRate: spec({
    description:
      "Read the user's latest heart rate from Apple Health on their phone, when the current state has no live heart rate from their watch. The phone has to answer, so this can take a few seconds or time out.",
    inputSchema: z.object({}),
  }),
};

export type WriteTool = keyof typeof writeTools;

/** Read-only lookups. */
export const readTools = {
  howTo: spec({
    description: "Show the user a picture of an exercise on their screen, and look up how to do it and its form cues.",
    inputSchema: z.object({ exercise: z.string() }),
  }),
  findExercises: spec({
    description: "List library exercises, optionally filtered by category or muscle (core, legs, push, pull, full body, cardio, mobility, glutes...) and equipment.",
    inputSchema: z.object({ category: z.string().optional(), equipment: z.string().optional() }),
  }),
  getHistory: spec({
    description: "Read the user's logged sets grouped by day, newest first.",
    inputSchema: z.object({ days: z.number().describe("How many days back"), exercise: z.string().optional() }),
  }),
  getBests: spec({
    description: "Personal bests for one exercise: heaviest, most reps, longest, estimated one-rep max.",
    inputSchema: z.object({ exercise: z.string() }),
  }),
};
