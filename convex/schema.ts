import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { vSettings } from "./settings";
import { vPoseReading } from "./poseShape";
import { repFeatureFields, vRepFeatures, vRepSource } from "./repShape";
import { awayTables } from "./awaySchema";

export const vMeasure = v.union(v.literal("reps"), v.literal("time"), v.literal("distance"));

/** One prescribed exercise in a routine. */
export const vShare = v.object({ url: v.string(), label: v.string() });

export const vRoutineItem = v.object({
  exercise: v.string(),
  sets: v.optional(v.number()),
  reps: v.optional(v.number()),
  weight: v.optional(v.number()),
  weightUnit: v.optional(v.string()),
  durationSec: v.optional(v.number()),
  distance: v.optional(v.number()),
  distanceUnit: v.optional(v.string()),
  restSec: v.optional(v.number()),
  // durationSec is one side; the routine runner times both sides in one countdown.
  perSide: v.optional(v.boolean()),
  notes: v.optional(v.string()),
  // How to do it, a few words each ("Ribs down.", "Squeeze your glutes at the top."): what a
  // trainer told them. Said during the step's countdown instead of the library's (timerFlow.ts).
  cues: v.optional(v.array(v.string())),
});

/** The measurements of one set. Every field is optional: log what was said. */
export const setFields = {
  exercise: v.string(),
  reps: v.optional(v.number()),
  weight: v.optional(v.number()),
  weightUnit: v.optional(v.string()),
  durationSec: v.optional(v.number()),
  distance: v.optional(v.number()),
  distanceUnit: v.optional(v.string()),
  rpe: v.optional(v.number()),
  side: v.optional(v.string()),
  notes: v.optional(v.string()),
};

/** A handle tool call: the thread and the call whose outcome `coach.complete` posts. */
const vHandle = v.object({ threadId: v.string(), toolCallId: v.string() });

export default defineSchema({
  // The weekly plan, morning check-ins, daily health numbers and watch links (convex/awaySchema.ts).
  ...awayTables,
  // Load tests (convex/loadtest.ts): a burst of throwaway users all talking at once.
  loadRuns: defineTable({
    label: v.string(),
    text: v.string(),
    startedAt: v.number(),
    users: v.array(v.id("users")),
    messages: v.array(v.id("messages")),
  }),
  users: defineTable({
    email: v.optional(v.string()),
    emailVerified: v.optional(v.boolean()),
    weightUnit: v.optional(v.union(v.literal("lb"), v.literal("kg"))),
    // ElevenLabs voice for the coach.
    voiceId: v.optional(v.string()),
    // The coach writes but doesn't speak: no reply is turned into audio (http.ts, /speech and
    // /talk check it, so nothing is spent on speech), and the page plays no coach voice.
    textOnly: v.optional(v.boolean()),
    // The strong model's last call for this user, which refreshed its prompt cache (agent.ts, keepWarm).
    strongCalledAt: v.optional(v.number()),
    // The coach's agent thread (@convex-dev/agent): the model's view of the conversation.
    threadId: v.optional(v.string()),
    // The coach's event-log thread (convex/inbox/coach.ts), one per user.
    logThreadId: v.optional(v.string()),
    // The AI budget refused one of their calls on `day` (the budget's day stamp) at a daily limit of
    // `limitNanos` (budget.ts, meter). Until the day or the limit changes they're out of credit.
    outOfCredit: v.optional(v.object({ day: v.string(), limitNanos: v.number() })),
    // Showcase: crash each turn once, right after the model answers (convex/modelCalls.ts).
    chaos: v.optional(v.boolean()),
    // A demo account from "Try it without an account": smaller budget, no email until they add one.
    demo: v.optional(v.boolean()),
    // Minutes east of UTC, from the local time the phone sends with each thing said. "Today"
    // starts at the user's own midnight (convex/ui.ts).
    utcOffsetMin: v.optional(v.number()),
    // For comparing models on test accounts: the coach's model for this user, and thinking off.
    coachModel: v.optional(v.string()),
    coachThinkingOff: v.optional(v.boolean()),
    // Every model setting pinned, so a run measures the code and not the env (convex/settings.ts).
    coachSettings: v.optional(vSettings),
    // The weekly planner and morning check-in run for this user (convex/planner.ts).
    planner: v.optional(v.boolean()),
    // What they've told the coach about themselves (their name, an injury, a preference), kept
    // by its remember tool and shown in its state every turn.
    facts: v.optional(v.array(v.string())),
  })
    .index("by_email", ["email"])
    .index("by_logThread", ["logThreadId"])
    .index("by_demo", ["demo"])
    .index("by_planner", ["planner"]),

  // One coach turn: what the user said (plus anything said while it ran) and everything the
  // coach did about it, driven by a workflow (convex/turns.ts).
  turns: defineTable({
    userId: v.id("users"),
    threadId: v.string(),
    promptMessageId: v.string(),
    workflowId: v.optional(v.string()),
    // The first user message, and the newest one (what the reply answers).
    firstMessageId: v.id("messages"),
    replyTo: v.id("messages"),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
    replied: v.boolean(),
    // A link a tool made this turn, shown with the reply (convex/gifts.ts).
    share: v.optional(vShare),
    // Routines a tool saved or showed this turn, shown with the reply as cards to edit.
    routines: v.optional(v.array(v.id("routines"))),
    // Something was said while the turn ran; the next model call must see it.
    injected: v.optional(v.boolean()),
    // Agent thread messages said during the turn that belong to it.
    joinedIds: v.optional(v.array(v.string())),
    // The moment the fast path marked ("OK, starting"): a pending timer row (convex/fast.ts).
    markId: v.optional(v.id("timers")),
    // The fast path's "Starting." message: removed if the coach didn't use the mark.
    ackId: v.optional(v.id("messages")),
    // The coach call was over the user's AI budget: the turn ends with a plain answer.
    limited: v.optional(v.boolean()),
    timerStarted: v.optional(v.boolean()),
    // A routine tool handed the reply the step's announcement, so the routine won't say it.
    routineLine: v.optional(v.boolean()),
    // The model said its reply in the same response as its writes (convex/turns.ts).
    spokeWithTools: v.optional(v.boolean()),
    // A generate action holds the turn's model call until this time (convex/agent.ts).
    generating: v.optional(v.number()),
    // The reply was a sayIf case, matched on what the tools came to.
    saidCase: v.optional(v.object({ when: v.string(), text: v.string() })),
    // The app that asked plays streamed replies (conversation.ts, `stream`).
    streams: v.optional(v.boolean()),
    // The app fetches each streamed sentence's audio itself, as soon as the sentence is saved
    // (http.ts, /speech), so the server doesn't record it first (turnSpeech.ts, streamPart).
    audioByPhone: v.optional(v.boolean()),
    // The reply message this turn streams into, and the sentences already sent to it (heard).
    streamMessageId: v.optional(v.id("messages")),
    streamed: v.optional(v.array(v.string())),
    // The user talked over the reply in flight (conversation.ts): the model call writing it
    // streams nothing more; the next call clears this.
    superseded: v.optional(v.boolean()),
    // Chaos already crashed this turn once.
    crashed: v.optional(v.boolean()),
    // Started from a pause the user may not be done with (conversation.ts, drafts): the model
    // runs, but nothing is written or said until the app commits it. Dropped: the user kept
    // talking, so the turn and everything it said are gone from the chat and the thread.
    held: v.optional(v.boolean()),
    dropped: v.optional(v.boolean()),
    startedAt: v.number(),
  }).index("by_user_status", ["userId", "status"]),
  // Turns kept as regression cases for every eval run (evals.ts, pin): what the right answer must
  // do, and how text in the old request reads in today's app state, so the case tests today's.
  evalPins: defineTable({
    traceId: v.id("traces"),
    expect: v.string(),
    replace: v.optional(v.array(v.object({ from: v.string(), to: v.string() }))),
    at: v.number(),
  }).index("by_trace", ["traceId"]),
  // The app committed or dropped a draft before the draft itself was saved (the two calls race).
  // What the phone says the moment the user stops talking ("Hmm, let me see."), chosen by Jev
  // for a draft (agent.heardAll). Only kept if it arrives before the draft's turn builds its
  // first prompt (turns.begin closes the row then), so the reply always knows it was said.
  openers: defineTable({
    userId: v.id("users"),
    clientId: v.string(),
    text: v.optional(v.string()),
    // The model Jev picked while the words were transcribed (hear.ts); the turn uses it.
    route: v.optional(v.object({ strong: v.boolean(), p: v.number() })),
    closed: v.boolean(),
  }).index("by_client", ["clientId"]),

  draftMarks: defineTable({
    userId: v.id("users"),
    clientId: v.string(),
    kind: v.union(v.literal("commit"), v.literal("drop"), v.literal("skipped")),
    at: v.number(),
  }).index("by_client", ["clientId"]),

  // Keyed model calls (the proposal's generateOnce): a retried call with the same key gets
  // the saved answer back instead of calling, and paying for, the model again.
  modelCalls: defineTable({
    key: v.string(),
    result: v.string(),
    model: v.string(),
    ms: v.number(),
    at: v.number(),
  }).index("by_key", ["key"]),

  // A tool that waits for the phone (heart rate from Apple Health), with a timeout.
  deviceRequests: defineTable({
    userId: v.id("users"),
    // Old turn-loop rows have turnId and workflowId; engine rows have threadId (convex/inbox).
    turnId: v.optional(v.id("turns")),
    workflowId: v.optional(v.string()),
    threadId: v.optional(v.string()),
    toolCallId: v.string(),
    kind: v.string(),
    // The tool call's input, for the phone (lookAtCamera: which seconds to send).
    input: v.optional(v.any()),
    // "working": the user allowed it and the phone is sending what was asked for.
    status: v.union(v.literal("waiting"), v.literal("working"), v.literal("answered"), v.literal("timedOut")),
    answer: v.optional(v.string()),
    at: v.number(),
    expiresAt: v.number(),
  })
    .index("by_user_status", ["userId", "status"])
    .index("by_toolCall", ["toolCallId"]),

  // APNs device tokens (convex/push.ts).
  pushTokens: defineTable({
    userId: v.id("users"),
    token: v.string(),
    env: v.union(v.literal("sandbox"), v.literal("production")),
    bundleId: v.string(),
  })
    .index("by_token", ["token"])
    .index("by_user", ["userId"]),
  apnsAuth: defineTable({ jwt: v.string(), issuedAt: v.number() }),

  // 6-digit sign-in codes. A correct code turns into a one-time ticket.
  emailCodes: defineTable({
    email: v.string(),
    codeHash: v.string(),
    expiresAt: v.number(),
    attempts: v.number(),
    ticketHash: v.optional(v.string()),
    used: v.optional(v.boolean()),
  }).index("by_email", ["email"]),

  // A checked Sign in with Apple identity token, waiting to be spent once (convex/appleSignIn.ts).
  appleTickets: defineTable({
    ticketHash: v.string(),
    sub: v.string(),
    email: v.optional(v.string()),
    emailVerified: v.boolean(),
    name: v.optional(v.string()),
    expiresAt: v.number(),
    used: v.optional(v.boolean()),
  }).index("by_ticket", ["ticketHash"]),

  // The exercise library. Built-ins have no userId; users can add their own.
  exercises: defineTable({
    userId: v.optional(v.id("users")),
    name: v.string(),
    aliases: v.array(v.string()),
    category: v.string(),
    measure: vMeasure,
    equipment: v.optional(v.string()),
    muscles: v.array(v.string()),
    howTo: v.string(),
    cues: v.array(v.string()),
  }).index("by_user_name", ["userId", "name"]),

  /** What an exercise looks like, shared by every user: the frames of a GIF or photos, or one
   * generated picture. Keyed by the library's name when it has one. Empty `files` means
   * nothing could be found or made. */
  exerciseImages: defineTable({
    key: v.string(),
    files: v.array(v.id("_storage")),
    source: v.string(),
    credit: v.optional(v.string()),
    /** What users said was wrong with earlier pictures (images.ts, fixPicture); every redraw avoids them all. */
    complaints: v.optional(v.array(v.string())),
    /** When a redraw started; cleared when it ends. One at a time per exercise. */
    fixing: v.optional(v.number()),
  }).index("by_key", ["key"]),

  /** Exercise media libraries we can draw from, by name (see convex/images.ts). */
  mediaIndex: defineTable({
    source: v.string(),
    name: v.string(),
    files: v.array(v.string()),
    credit: v.optional(v.string()),
  }).searchIndex("search_name", { searchField: "name", filterFields: ["source"] }),

  routines: defineTable({
    userId: v.id("users"),
    name: v.string(),
    focus: v.optional(v.string()),
    notes: v.optional(v.string()),
    items: v.array(vRoutineItem),
  }).index("by_user_name", ["userId", "name"]),

  // A routine being run (convex/routineRun.ts): where it is, and its spoken transitions.
  routineRuns: defineTable({
    userId: v.id("users"),
    // None for steps the coach ran without saving (runRoutine with steps).
    routineId: v.optional(v.id("routines")),
    name: v.string(),
    items: v.array(vRoutineItem),
    status: v.union(
      v.literal("preparing"),
      v.literal("running"),
      v.literal("waiting"),
      v.literal("paused"),
      v.literal("done"),
      v.literal("stopped"),
    ),
    item: v.number(),
    set: v.number(),
    timerId: v.optional(v.id("timers")),
    // Each transition line, recorded when the run starts so moving on never waits on speech.
    lines: v.array(v.object({ key: v.string(), text: v.string(), url: v.optional(v.string()) })),
    startedAt: v.number(),
    // The coach turn that started it.
    turnId: v.optional(v.id("turns")),
    // A step that something the user said moved to waits for that turn's reply, so the coach
    // and the routine never announce the same step one after the other (routineRun.release).
    heldFor: v.optional(v.id("turns")),
    // The held step was asked for by name, so it starts without the rest between sets.
    startNow: v.optional(v.boolean()),
    // When the current untimed step began, for the clock counting up while they do it.
    stepAt: v.optional(v.number()),
    // A timed step they kept going past ("keep holding"): it waits for "done" and logs the
    // time from stepAt.
    holding: v.optional(v.boolean()),
    // The step the routine workflow is on (convex/inbox/routineWorkflow.ts): the event that ends
    // it, the scheduled end (the countdown's, or the wait for "done" timing out), and while
    // paused, how long was left.
    step: v.optional(
      v.object({
        event: v.string(),
        timed: v.boolean(),
        exercise: v.union(v.string(), v.null()),
        end: v.optional(v.id("_scheduled_functions")),
        endsAt: v.number(),
        left: v.optional(v.number()),
      }),
    ),
  }).index("by_user_status", ["userId", "status"]),

  // A workout session, from "let's go" to "I'm done".
  workouts: defineTable({
    userId: v.id("users"),
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
    title: v.optional(v.string()),
    focus: v.optional(v.string()),
    routineId: v.optional(v.id("routines")),
    summary: v.optional(v.string()),
    // Set once the app has saved the workout to Apple Health.
    healthKitId: v.optional(v.string()),
  }).index("by_user_started", ["userId", "startedAt"]),

  // One row per set.
  sets: defineTable({
    userId: v.id("users"),
    workoutId: v.id("workouts"),
    at: v.number(),
    ...setFields,
  })
    .index("by_user_at", ["userId", "at"])
    .index("by_workout", ["workoutId", "at"])
    .index("by_user_exercise", ["userId", "exercise", "at"]),

  // One row per rep the phone's camera counted, with what it measured (convex/reps.ts). Numbers
  // only. `clientSetId` is the phone's id for the camera's set; `setId` is the logged set it
  // turned out to be, filled in when the coach or the app logs it.
  reps: defineTable({
    userId: v.id("users"),
    clientSetId: v.string(),
    workoutId: v.optional(v.id("workouts")),
    setId: v.optional(v.id("sets")),
    exercise: v.optional(v.string()),
    // The measure the phone counted on ("knee", "hip"; RepTracker.signals in PoseMath.swift).
    signal: v.optional(v.string()),
    ...repFeatureFields,
    engine: v.string(),
    build: v.optional(v.string()),
    source: vRepSource,
  })
    .index("by_user_set", ["userId", "clientSetId", "index"])
    .index("by_user_started", ["userId", "startedAt"])
    .index("by_set", ["setId"])
    .index("by_workout", ["workoutId", "startedAt"]),

  // The camera's count of a logged set next to the user's, for the rep-count evals
  // (convex/repEvals.ts). "corrected": the user changed the count; "logged": it was logged that way.
  repLabels: defineTable({
    userId: v.id("users"),
    setId: v.id("sets"),
    clientSetId: v.string(),
    exercise: v.string(),
    countedByCamera: v.number(),
    countedByUser: v.number(),
    how: v.union(v.literal("logged"), v.literal("corrected")),
    engine: v.string(),
    build: v.optional(v.string()),
    // The rep rows as they were when labeled.
    reps: v.array(vRepFeatures),
    at: v.number(),
  })
    .index("by_set", ["setId"])
    .index("by_user_at", ["userId", "at"])
    .index("by_at", ["at"]),

  // Open-ended stopwatches: "I'm starting my plank" ... "done".
  activities: defineTable({
    userId: v.id("users"),
    exercise: v.string(),
    startedAt: v.number(),
    endedAt: v.optional(v.number()),
    // When the watchdog (convex/watchdog.ts) should stop it as a missed "done", while it runs.
    watchAt: v.optional(v.number()),
    // Stopped by the watchdog: nothing was logged.
    abandoned: v.optional(v.boolean()),
    // The startStopwatch call that opened it (convex/inbox).
    handle: v.optional(vHandle),
    outcome: v.optional(v.string()),
  })
    .index("by_user_ended", ["userId", "endedAt"])
    .index("by_watchAt", ["watchAt"]),

  // Countdowns: "give me 90 seconds".
  timers: defineTable({
    userId: v.id("users"),
    label: v.string(),
    // Set when the countdown times an exercise (a plank): it logs a set when it ends.
    exercise: v.optional(v.string()),
    durationSec: v.number(),
    startedAt: v.number(),
    endsAt: v.number(),
    // "pending": a moment marked by the fast path, waiting for the coach to give it a length.
    status: v.union(v.literal("pending"), v.literal("running"), v.literal("done"), v.literal("cancelled")),
    // More time on the hold that just ended: its time is added to that set.
    continues: v.optional(v.boolean()),
    // "One minute per side": the countdown covers both sides, says "Switch sides." after this
    // many seconds, and logs a set per side.
    perSideSec: v.optional(v.number()),
    // The first side was ended early (switchSides): what it held. The countdown was moved so the
    // second side has its full time from then.
    firstSideSec: v.optional(v.number()),
    // A routine run's step (convex/routineRun.ts): when it ends, the run moves on.
    runId: v.optional(v.id("routineRuns")),
    // The follow-up line, written and recorded before the end (convex/timerFlow.ts). Used only
    // if nothing changed since: same end time, and the user hasn't said anything.
    prepared: v.optional(v.object({ text: v.string(), audioUrl: v.optional(v.string()), at: v.number(), endsAt: v.number() })),
    // The workflow that drives this countdown (convex/timerFlow.ts).
    workflowId: v.optional(v.string()),
    // The startTimer call that opened it: its outcome is posted there when it ends (convex/inbox).
    handle: v.optional(vHandle),
    // What it came to when it ended ("Logged plank, 1:00"), for timerStatus.
    outcome: v.optional(v.string()),
  }).index("by_user_status", ["userId", "status"]),

  // X-ray (convex/xray.ts): what each step of a turn saw and did. `key` is the user message a
  // reply answers, or the coach message itself for a timer follow-up.
  // A draft whose reply /talk (talk.ts) speaks from the draft's own text, so /speech answers
  // `x-talk` for that model call instead of making the same audio again (inbox/speech.ts).
  // `n`: the call, once the draft is committed; none while it's a draft. `done`: the draft was
  // dropped, or /talk ended without committing it. Kept a few minutes.
  talkClaims: defineTable({
    threadId: v.string(),
    clientId: v.string(),
    n: v.optional(v.number()),
    done: v.optional(v.boolean()),
    at: v.number(),
  })
    .index("by_thread", ["threadId", "at"])
    .index("by_client", ["clientId"]),

  traces: defineTable({
    userId: v.id("users"),
    key: v.string(),
    kind: v.union(v.literal("model"), v.literal("write"), v.literal("speech"), v.literal("note")),
    label: v.string(),
    ms: v.optional(v.number()),
    detail: v.string(),
    at: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_user", ["userId"]),

  // Short form reminders said mid-hold ("Keep your hips level."), per exercise and shared by
  // every user: the library's cues, or written once by a model for an exercise it doesn't have.
  // A routine made for a friend, opened from a link (convex/gifts.ts). Only the token's hash is kept.
  gifts: defineTable({
    fromUserId: v.id("users"),
    fromName: v.string(),
    // The friend's first name, if the user said it; the greeting leaves it out otherwise.
    toName: v.optional(v.string()),
    // What the greeting calls it: "this little morning movement".
    called: v.string(),
    routine: v.object({ name: v.string(), focus: v.optional(v.string()), items: v.array(vRoutineItem) }),
    tokenHash: v.string(),
    expiresAt: v.number(),
    opens: v.number(),
  }).index("by_token", ["tokenHash"]),
  // A link the user sends their trainer (convex/assign.ts): the trainer writes the week's
  // assignments on /assign/<token>, and they become a routine in the user's chat.
  // A workout overview sent by link (sessionShare.ts): a copy of the workout as it was when shared.
  workoutShares: defineTable({
    userId: v.id("users"),
    workoutId: v.id("workouts"),
    tokenHash: v.string(),
    expiresAt: v.number(),
    fromName: v.optional(v.string()),
    toName: v.optional(v.string()),
    // What the user asked to tell them, in their words.
    note: v.optional(v.string()),
    // "Thursday, November 26", by the user's clock.
    day: v.string(),
    focus: v.optional(v.string()),
    routineName: v.optional(v.string()),
    length: v.optional(v.string()),
    exercises: v.array(v.object({ exercise: v.string(), sets: v.array(v.string()) })),
  }).index("by_token", ["tokenHash"]),

  trainerLinks: defineTable({
    userId: v.id("users"),
    tokenHash: v.string(),
    // The trainer's first name, if the user said it.
    trainerName: v.optional(v.string()),
    revokedAt: v.optional(v.number()),
    // What they sent last, shown on the page to edit next week.
    lastText: v.optional(v.string()),
    lastAt: v.optional(v.number()),
    // The routine their last assignments became; the next week's replaces it.
    routineId: v.optional(v.id("routines")),
    // The routine is a draft the coach made (from a session transcript, say) for the trainer to
    // check: their page opens on it to correct and send.
    draft: v.optional(v.boolean()),
    // Recent sends, newest last, for the limit.
    sends: v.optional(v.array(v.number())),
    // The send (its lastAt) the routine was last made from, and whether that send had no
    // exercises to make one from.
    builtAt: v.optional(v.number()),
    noSteps: v.optional(v.boolean()),
    // When the user was last told the trainer opened the page (assign.ts, opened).
    toldOpenAt: v.optional(v.number()),
  })
    .index("by_token", ["tokenHash"])
    .index("by_user", ["userId"]),
  // The latency suite's runs (convex/latency.ts): per turn, how long until the first words.
  latencyRuns: defineTable({ at: v.number(), label: v.string(), settings: v.any(), summary: v.any(), turns: v.any() }),
  formCues: defineTable({ key: v.string(), cues: v.array(v.string()) }).index("by_key", ["key"]),

  // What a timer's workflow will do and when: cues, the end, the coach's follow-up.
  timerEvents: defineTable({
    userId: v.id("users"),
    timerId: v.id("timers"),
    kind: v.union(v.literal("start"), v.literal("cue"), v.literal("end"), v.literal("followUp")),
    text: v.string(),
    at: v.number(),
    status: v.union(v.literal("scheduled"), v.literal("fired"), v.literal("canceled")),
    firedAt: v.optional(v.number()),
    // The end: what it logged. The follow-up: what the coach said.
    detail: v.optional(v.string()),
    // A cue that isn't one of the fixed countdown clips (a form reminder): its recording.
    audioUrl: v.optional(v.string()),
  })
    .index("by_timer", ["timerId"])
    .index("by_user_at", ["userId", "at"]),

  // What the user is training for (convex/goals.ts).
  goals: defineTable({
    userId: v.id("users"),
    // In their words: "five strict pull-ups", "lose ten pounds", "climb the silks".
    text: v.string(),
    why: v.optional(v.string()),
    // The exercises that count toward it, as logged.
    exercises: v.array(v.string()),
    target: v.optional(
      v.object({
        metric: v.union(v.literal("reps"), v.literal("weight"), v.literal("seconds"), v.literal("bodyWeight")),
        value: v.number(),
        unit: v.optional(v.string()),
      }),
    ),
    // "March", "2027-03-01": as they said it.
    by: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("done"), v.literal("dropped")),
    setAt: v.number(),
    endedAt: v.optional(v.number()),
  }).index("by_user_status", ["userId", "status"]),

  bodyWeights: defineTable({
    userId: v.id("users"),
    weight: v.number(),
    unit: v.union(v.literal("lb"), v.literal("kg")),
    at: v.number(),
    source: v.union(v.literal("app"), v.literal("health")),
    // The Apple Health sample this row came from or was written to.
    healthKitId: v.optional(v.string()),
    // Removed as wrong. Kept so the import from Health doesn't bring it back; the phone deletes
    // its Health sample, then sets healthGone.
    removedAt: v.optional(v.number()),
    healthGone: v.optional(v.boolean()),
  })
    .index("by_user_at", ["userId", "at"])
    .index("by_user_health", ["userId", "healthKitId"])
    // Weights not removed (removedAt unset), newest last; and removed ones, by when.
    .index("by_user_live", ["userId", "removedAt", "at"]),

  // Countdown words ("five", "four"...) spoken in each voice, made once and reused.
  cueClips: defineTable({
    voiceId: v.string(),
    text: v.string(),
    storageId: v.id("_storage"),
    // A transcription of the clip said its words. False: no attempt did; it's the best we have.
    verified: v.optional(v.boolean()),
  }).index("by_voice_text", ["voiceId", "text"]),

  // An old iPhone build's draft (legacy.ts, holdDraft): `conversation:commitDraft` gets only the
  // client ID, and the engine needs the words to send.
  legacyDrafts: defineTable({
    userId: v.id("users"),
    clientId: v.string(),
    text: v.string(),
    dropped: v.optional(v.boolean()),
    at: v.number(),
  })
    .index("by_client", ["clientId"])
    .index("by_user_at", ["userId", "at"]),

  messages: defineTable({
    userId: v.id("users"),
    role: v.union(v.literal("user"), v.literal("coach")),
    text: v.string(),
    // What the coach's tools did on this turn, so later turns know it really happened.
    actions: v.optional(v.array(v.string())),
    // Exercises whose pictures appear with this reply (the coach looked them up with howTo).
    shows: v.optional(v.array(v.string())),
    // A link the reply made for the user to send (convex/gifts.ts): a button opens the share sheet.
    share: v.optional(vShare),
    // Routines shown under the reply as cards the user can read and edit (library.ts). The card
    // shows the routine as it is now, so an edit anywhere shows everywhere.
    routines: v.optional(v.array(v.id("routines"))),
    // A coach reply points at the user message it answers; the app waits for it.
    replyTo: v.optional(v.id("messages")),
    audioUrl: v.optional(v.string()),
    // A user message's turn (for the X-ray).
    turnId: v.optional(v.id("turns")),
    // The app's own ID for a user message (conversation.ts, vSay).
    clientId: v.optional(v.string()),
    // A note typed by someone watching through a share link (convex/watch.ts): their name.
    from: v.optional(v.string()),
    // A quick acknowledgement ("Starting a timer.") spoken before the real reply.
    ack: v.optional(v.boolean()),
    // An ack the phone already said on its own and shows in the chat but never speaks again: its
    // interjection (openers), or a countdown's form cue (timerFlow.ts, fire).
    opener: v.optional(v.boolean()),
    // A reply streamed as the model writes it: one part per sentence, each played once its
    // recording is ready (`ready`; no audioUrl then means the phone's own voice). `streaming`
    // until the turn is done (convex/turnSpeech.ts, streamPart).
    // `claimed`: its recording has begun (by the app's /speech request or the server), so it's
    // made only once.
    parts: v.optional(v.array(v.object({ text: v.string(), audioUrl: v.optional(v.string()), ready: v.boolean(), claimed: v.optional(v.boolean()) }))),
    streaming: v.optional(v.boolean()),
    // The model that wrote a streamed reply (turnSpeech.streamPart), for the X-ray.
    model: v.optional(v.string()),
    // A copy of an engine turn for old iPhone builds (legacy.ts). The web app reads the thread
    // itself, so it neither shows nor speaks these.
    legacy: v.optional(v.boolean()),
    at: v.number(),
  })
    .index("by_user_at", ["userId", "at"])
    .index("by_replyTo", ["replyTo"])
    // The user's own lines alone: reading the newest doesn't clash with a reply being streamed.
    .index("by_user_role_at", ["userId", "role", "at"]),

  // What the phone's camera measured of the user's body, latest only (convex/pose.ts).
  // How the user wants the app drawn (convex/ui.ts): set in the app or by the coach.
  uiPrefs: defineTable({
    userId: v.id("users"),
    display: v.object({
      timerStyle: v.optional(v.union(v.literal("row"), v.literal("ring"), v.literal("giant"))),
      fullScreenTimers: v.optional(v.boolean()),
      transcriptWithCamera: v.optional(v.boolean()),
    }),
  }).index("by_user", ["userId"]),
  // What the camera should be doing. The phone follows it; the camera button and the coach
  // (the camera tool) both set it, so there's one answer to "is the camera on".
  cameraWish: defineTable({
    userId: v.id("users"),
    on: v.boolean(),
    camera: v.union(v.literal("front"), v.literal("back")),
    by: v.union(v.literal("app"), v.literal("coach")),
    at: v.number(),
  }).index("by_user", ["userId"]),
  poseReadings: defineTable({
    userId: v.id("users"),
    on: v.boolean(),
    at: v.number(),
    reading: v.optional(vPoseReading),
    // The last reading that saw them, for when it loses them (lying low, turned away).
    seenReading: v.optional(vPoseReading),
  }).index("by_user", ["userId"]),
  // Every reading from the last few minutes, so the coach can judge a whole hold ("how was my
  // form?" after a plank), not just the second it's asked in.
  poseSamples: defineTable({
    userId: v.id("users"),
    at: v.number(),
    reading: vPoseReading,
  }).index("by_user_at", ["userId", "at"]),
  // What each tool call came to, for sayIf's cases (convex/turnSpeech.ts): ok or failed, a
  // set that's a best, a heart rate. Saved with the tool's result, in the same transaction.
  toolOutcomes: defineTable({
    turnId: v.id("turns"),
    userId: v.id("users"),
    toolCallId: v.string(),
    tool: v.string(),
    outcome: v.object({ failed: v.optional(v.boolean()), best: v.optional(v.boolean()), bpm: v.optional(v.number()) }),
  })
    .index("by_toolCall", ["toolCallId"])
    .index("by_user", ["userId"]),
  // The latest heart rate from the watch (convex/heartRate.ts).
  heartRateNow: defineTable({ userId: v.id("users"), bpm: v.number(), at: v.number() }).index("by_user", ["userId"]),
  // What a turn will say, recorded ahead (convex/turnSpeech.ts).
  turnSpeech: defineTable({
    turnId: v.id("turns"),
    userId: v.id("users"),
    // The reply, or a line a write adds after it.
    kind: v.union(v.literal("reply"), v.literal("after"), v.literal("case")),
    text: v.string(),
    status: v.union(v.literal("recording"), v.literal("ready"), v.literal("failed")),
    audioUrl: v.optional(v.string()),
    posted: v.optional(v.boolean()),
    at: v.number(),
  })
    .index("by_turn", ["turnId"])
    .index("by_user", ["userId"]),
  // What the phone actually played and when, on the server's clock (convex/audioLog.ts).
  audioLog: defineTable({
    userId: v.id("users"),
    at: v.number(),
    kind: v.string(),
    text: v.optional(v.string()),
    // When it was meant to be heard (a cue's planned time), to compare with `at`.
    planned: v.optional(v.number()),
    // How long it ran (a clip's length, or how far it got before it was cut).
    ms: v.optional(v.number()),
    detail: v.optional(v.string()),
  }).index("by_user_at", ["userId", "at"]),
  // A sayIf call: what to say for each outcome of the calls made with it (convex/inbox/handles.ts).
  sayIfs: defineTable({
    threadId: v.string(),
    toolCallId: v.string(),
    cases: v.array(v.object({ tool: v.string(), when: v.string(), value: v.optional(v.number()), say: v.string() })),
    // When the answer that made it ran: its sibling calls' outcomes have the same `at`.
    at: v.number(),
    done: v.boolean(),
    said: v.optional(v.string()),
  })
    .index("by_toolCall", ["toolCallId"])
    .index("by_thread_done", ["threadId", "done"]),

  // What each write tool's call came to, for sayIf (convex/inbox/tools.ts).
  callOutcomes: defineTable({
    threadId: v.string(),
    toolCallId: v.string(),
    tool: v.string(),
    failed: v.optional(v.boolean()),
    best: v.optional(v.boolean()),
    bpm: v.optional(v.number()),
    at: v.number(),
  }).index("by_thread_at", ["threadId", "at"]),
  // A send button under the reply to a shareRoutine or trainerLink call (convex/gifts.ts,
  // convex/assign.ts). The link stays out of the model's log.
  callShares: defineTable({ toolCallId: v.string(), url: v.string(), label: v.string() }).index("by_toolCall", ["toolCallId"]),
  // Routine cards under the reply to a saveRoutine or showRoutines call (convex/inbox/tools.ts).
  callCards: defineTable({ toolCallId: v.string(), routineIds: v.array(v.id("routines")) }).index("by_toolCall", ["toolCallId"]),
  // Lines the app said aloud on its own (a routine's next step, timer cues), for the coach's
  // state on its next model call (convex/inbox/model.ts). The engine's log holds only what the
  // user and the model said.
  spokenLines: defineTable({ userId: v.id("users"), text: v.string(), at: v.number() }).index("by_user_at", ["userId", "at"]),
  // The 054f245c port's handler rows. Nothing writes it since the port moved to the simple
  // engine (inbox/handlers.ts); kept so dev/inbox-engine's old rows still match the schema.
  turnRows: defineTable({
    threadId: v.string(),
    held: v.array(v.object({ text: v.string(), clientId: v.string(), draft: v.optional(v.boolean()), draftId: v.optional(v.string()), at: v.number() })),
    lastUserAt: v.number(),
    lastClientId: v.union(v.string(), v.null()),
    answered: v.boolean(),
    owed: v.boolean(),
    followUps: v.record(v.string(), v.object({ line: v.string(), audioUrl: v.optional(v.string()), requestedAt: v.number() })),
  }).index("by_thread", ["threadId"]),
  // A countdown's follow-up that started early (inbox/handlers.ts, endingSoon): its timer, and
  // when it shows. Only the coach's \`on\` writes it, inside the thread's transactions.
  // The words a coach thread's turn answers (inbox/rules.ts): the race's pick for them
  // (inbox/raced.ts), so the turn's later calls use that model, and whether a draft of their
  // partial words became the reply.
  coachTurns: defineTable({
    threadId: v.string(),
    clientId: v.string(),
    pick: v.optional(v.union(v.literal("fast"), v.literal("strong"))),
    kept: v.optional(v.boolean()),
    // When these words became the turn's: a routine "next" with what they did corrects sets
    // logged since then (routineRun.ts, correctLoggedSince).
    at: v.optional(v.number()),
  }).index("by_thread", ["threadId"]),
  followUpHolds: defineTable({
    threadId: v.string(),
    handle: v.string(),
    at: v.number(),
    // The end's line is in the thread (handlers.ts, timeUp), and the follow-up shows after it.
    said: v.optional(v.boolean()),
  }).index("by_thread", ["threadId"]),
});
