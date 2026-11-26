// A coach turn as a durable workflow (@convex-dev/workflow), following "Durable AI Building
// Blocks for Convex": the agent thread is the state, the workflow drives, and every step
// re-derives what to do from the thread, so a crash, deploy or dropped connection never repeats
// a write or loses the turn.
//
//   say ─► turn ─┬─► state        (derived from the thread and the turn row)
//                ├─► generate     (one model call, keyed; lookups run inside it)
//                ├─► applyWrite   (one mutation per proposed write: apply it AND save its result)
//                ├─► wait         (a tool that waits for the phone, with a timeout)
//                └─► deliver      (speak the reply, post it to `messages`)
//
// Things said while a turn runs join it (`injected`): the next model call sees them.

import { LIMIT_AGAIN, LIMIT_REPLY, VOICES } from "./voices";
import { listMessages, pendingToolCalls, saveMessages, saveToolResult, type MessageDoc, type PendingToolCall } from "@convex-dev/agent";
import { cleanup, vWorkflowId, WorkflowManager } from "@convex-dev/workflow";
import { vResultValidator } from "@convex-dev/workpool";
import { v, type Infer } from "convex/values";
import { vPicture } from "./device";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { STEP_TOOLS, WAIT_TOOLS, type WriteTool } from "./agent";
import { recordTrace } from "./xray";
import { activeRun } from "./routineRun";
import { setCamera } from "./pose";
import { patchDisplay } from "./ui";
import { fixPicture } from "./images";
import { APP_AGENT, spokenSince } from "./appLines";
import { addAfterLine, addCaseLine, bestLine, postIfReady } from "./turnSpeech";
import { settingsFor, vSettings } from "./settings";

// One workflow component runs coach turns and timers (timerFlow.ts) through one shared queue.
// Its default of 10 steps at a time capped the whole app at a few turns a second: a load test
// with 100 users all talking at once waited 18s for a reply (convex/loadtest.ts). Both
// managers must pass the same value, since the queue keeps whichever it saw last.
export const WORKPOOL = { maxParallelism: 100 };
export const workflow = new WorkflowManager(components.workflow, { workpoolOptions: WORKPOOL });

const MAX_GENERATIONS = 8;
const MAX_GENERATE_ATTEMPTS = 3;

// `spoke`: the model said its reply in the same response as this call.
type Call = { toolCallId: string; toolName: string; input: unknown; spoke?: boolean };
const vCall = v.object({ toolCallId: v.string(), toolName: v.string(), input: v.any(), spoke: v.optional(v.boolean()) });
const vState = v.union(
  v.object({ kind: v.literal("done") }),
  v.object({ kind: v.literal("superseded") }),
  v.object({ kind: v.literal("needsGeneration") }),
  v.object({ kind: v.literal("needsTools"), pending: v.array(vCall) }),
);
type State =
  | { kind: "done" }
  | { kind: "superseded" }
  | { kind: "needsGeneration" }
  | { kind: "needsTools"; pending: Call[] };

const partsOf = (m: MessageDoc): any[] => (Array.isArray(m.message?.content) ? (m.message!.content as any[]) : []);
/** An assistant message with words to say, not only tool calls. */
const saysSomething = (m: MessageDoc) =>
  m.message?.role === "assistant" && partsOf(m).some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0);

/**
 * This turn's messages: the prompt's order and the order of each message said during the turn
 * (each is read on its own with listMessages' promptMessageId, without paging the thread), plus
 * whether a user message newer than the ones that joined exists.
 */
async function turnMessages(ctx: QueryCtx | MutationCtx, threadId: string, promptMessageId: string, joinedIds: string[] = []) {
  const seen: MessageDoc[] = [];
  for (const id of [promptMessageId, ...joinedIds]) {
    const res = await listMessages(ctx, components.agent, {
      threadId,
      promptMessageId: id,
      statuses: ["success"],
      paginationOpts: { cursor: null, numItems: 1000 },
    });
    seen.push(...res.page);
  }
  if (!seen.some((m) => m._id === promptMessageId)) throw new Error("prompt message not found");
  // Lines the app said by itself (convex/appLines.ts) are in the thread but belong to no turn.
  const mine = [...new Map(seen.map((m) => [m._id, m])).values()]
    .filter((m) => m.agentName !== APP_AGENT)
    .sort((a, b) => a.order - b.order || a.stepOrder - b.stepOrder);
  // Things said while the turn runs join it, so only something said after it was joined can be newer.
  let newer = false;
  if (joinedIds.length) {
    const joined = new Set(joinedIds);
    const firstJoinedOrder = Math.min(...seen.filter((m) => joined.has(m._id)).map((m) => m.order));
    const latest = await listMessages(ctx, components.agent, { threadId, statuses: ["success"], paginationOpts: { cursor: null, numItems: 50 } });
    newer = latest.page.some((m) => m.order > firstJoinedOrder && m.message?.role === "user" && !joined.has(m._id));
  }
  return { mine, newer };
}

export async function computeState(ctx: QueryCtx | MutationCtx, t: Doc<"turns">): Promise<State> {
  // A dropped draft is over, and its messages are gone or going.
  if (t.dropped) return { kind: "superseded" };
  const { mine, newer } = await turnMessages(ctx, t.threadId, t.promptMessageId, t.joinedIds);
  const calls: Call[] = [];
  const answered = new Set<string>();
  const results = new Map<string, string>();
  for (const m of mine) {
    const spoke = saysSomething(m);
    for (const p of partsOf(m)) {
      if (p.type === "tool-call" && STEP_TOOLS.has(p.toolName)) {
        calls.push({ toolCallId: p.toolCallId, toolName: p.toolName, input: p.input ?? p.args ?? {}, ...(spoke ? { spoke } : {}) });
      }
      if (p.type === "tool-result") {
        answered.add(p.toolCallId);
        const out = p.output?.value ?? p.output ?? p.result;
        results.set(p.toolCallId, typeof out === "string" ? out : JSON.stringify(out ?? ""));
      }
    }
  }
  const pending = calls.filter((c) => !answered.has(c.toolCallId));
  // Tools the model asked for always run, even if the user has moved on.
  if (pending.length) return { kind: "needsTools", pending };
  if (newer) return { kind: "superseded" };
  // Over budget: another model call would be blocked too.
  if (t.limited) return { kind: "done" };
  // Something was said since the last model call started.
  if (t.injected) return { kind: "needsGeneration" };
  // The model said its reply along with its writes, and they all went through: that reply is
  // the answer, spoken now, with no second model call. A failed write, a wait on the phone, or
  // a write whose result the reply has to carry (a routine step's announcement) needs one more.
  // A sayIf case matched what the tools came to: that's the reply, with no second model call.
  if (!t.replied && (await matchedCase(ctx, mine))) return { kind: "done" };
  const lastSaid = mine.filter((m) => m.message?.role === "assistant").at(-1);
  // The fast path can hand a routine step's line to the reply (routineRun.ts, announce) before
  // the writes show the reply was already said with them; then the routine says it (release).
  if (lastSaid && saysSomething(lastSaid) && mine.at(-1)?.message?.role === "tool" && (!t.routineLine || t.spokeWithTools)) {
    const its = partsOf(lastSaid).filter((p) => p.type === "tool-call");
    const ok = its.every((p) => STEP_TOOLS.has(p.toolName) && !WAIT_TOOLS.has(p.toolName) && !results.get(p.toolCallId)?.startsWith("Failed"));
    if (its.length && ok) return { kind: "done" };
  }
  const last = mine.at(-1);
  const final =
    last &&
    last.message?.role === "assistant" &&
    !partsOf(last).some((p) => p.type === "tool-call") &&
    last.finishReason !== "error" &&
    last.finishReason !== "tool-calls";
  return final ? { kind: "done" } : { kind: "needsGeneration" };
}

/** The thread message the turn's model calls and tool results attach to: the newest thing said. */
const anchorOf = (t: Doc<"turns">) => t.joinedIds?.at(-1) ?? t.promptMessageId;

async function turnOf(ctx: QueryCtx, turnId: Id<"turns">) {
  const t = await ctx.db.get(turnId);
  if (!t) throw new Error("turn not found");
  return t;
}

/**
 * Whether the model call writing this turn's reply should go on. Not once the draft was dropped
 * (they said more) or the user talked over the reply (conversation.ts, heardParts): the call is
 * aborted (agent.ts), so it costs nothing more.
 */
export const stillWanted = internalQuery({
  args: { turnId: v.id("turns") },
  returns: v.boolean(),
  handler: async (ctx, { turnId }) => {
    const t = await ctx.db.get(turnId);
    return !!t && !t.dropped && !t.superseded;
  },
});

export const state = internalQuery({
  args: { turnId: v.id("turns") },
  returns: vState,
  handler: async (ctx, { turnId }) => computeState(ctx, await turnOf(ctx, turnId)),
});


/** Remove a dropped draft's prompt and everything said in reply to it from the agent thread. */
export async function forgetDraft(ctx: MutationCtx, threadId: string, promptMessageId: string) {
  const [prompt] = await ctx.runQuery(components.agent.messages.getMessagesByIds, { messageIds: [promptMessageId] });
  if (!prompt) return;
  await ctx.runMutation(components.agent.messages.deleteByOrder, { threadId, startOrder: prompt.order, endOrder: prompt.order + 1 });
}

/** A draft not yet committed (conversation.ts): its writes and delivery wait. */
export const isHeld = internalQuery({
  args: { turnId: v.id("turns") },
  returns: v.boolean(),
  handler: async (ctx, { turnId }) => !!(await ctx.db.get(turnId))?.held,
});

/** What beginGeneration returns: null, busy, or the claimed call's inputs. */
export const vBegan = v.union(
    v.null(),
    // Another generate holds the turn's model call (claimGeneration).
    v.object({ busy: v.literal(true) }),
    v.object({
      userId: v.id("users"),
      threadId: v.string(),
      promptMessageId: v.string(),
      generation: v.number(),
      // When the fast path marked a start, if nothing has used the mark yet.
      markedAt: v.union(v.null(), v.number()),
      // Lines the app spoke since this turn began, which the thread up to the prompt can't show.
      spoken: v.array(v.string()),
      // When the turn began: what was logged after this is the turn's own doing.
      startedAt: v.number(),
      // Words this turn's earlier model calls wrote that were never said aloud.
      unsaid: v.array(v.string()),
      // The models and routing this turn runs with (convex/settings.ts).
      settings: vSettings,
      // Say the reply a sentence at a time as it's written.
      streams: v.boolean(),
      // How many thread messages the model sees (historySize).
      history: v.number(),
    }),
  );

/**
 * Start of a model call: from here the call sees everything said so far, so clear `injected`.
 * Returns which generation this is, for the model call's key.
 */
export const beginGeneration = internalMutation({
  args: { turnId: v.id("turns") },
  returns: vBegan,
  handler: async (ctx, { turnId }) => begin(ctx, turnId),
});

/**
 * The first model call's opener, taken later than the turn's start: agent.ts calls this when its
 * action begins the call, after saving the words, so Jev's pick (sent alongside the words)
 * usually gets here first. See takeOpener.
 */
const vRoute = v.union(v.object({ strong: v.boolean(), p: v.number() }), v.null());
export const takeFirstOpener = internalMutation({
  args: { turnId: v.id("turns") },
  returns: v.object({ text: v.union(v.string(), v.null()), route: vRoute }),
  handler: async (ctx, { turnId }) => {
    const t = await ctx.db.get(turnId);
    return t ? await opening(ctx, t) : { text: null, route: null };
  },
});

/**
 * The interjection the phone says for this turn's words, if Jev's pick got here first. The first
 * model call closes the door: a pick arriving after that isn't said (agent.setOpener), since the
 * reply couldn't know about it. The line goes in the chat (an ack, so the phone doesn't speak it
 * again; dropping the draft deletes it with its other replies).
 */
type Opening = { text: string | null; route: { strong: boolean; p: number } | null };
async function opening(ctx: MutationCtx, t: Doc<"turns">): Promise<Opening> {
  const none = { text: null, route: null };
  const first = await ctx.db.get(t.firstMessageId);
  if (!first?.clientId) return none;
  const row = await ctx.db.query("openers").withIndex("by_client", (q) => q.eq("clientId", first.clientId!)).first();
  if (!row) {
    await ctx.db.insert("openers", { userId: t.userId, clientId: first.clientId, closed: true });
    return none;
  }
  if (!row.closed) {
    await ctx.db.patch(row._id, { closed: true });
    if (row.text) await ctx.db.insert("messages", { userId: t.userId, role: "coach", text: row.text, ack: true, opener: true, replyTo: first._id, at: Date.now() });
  }
  return { text: row.text ?? null, route: row.route ?? null };
}
async function takeOpener(ctx: MutationCtx, t: Doc<"turns">): Promise<string | null> {
  return (await opening(ctx, t)).text;
}

/** beginGeneration, inside another mutation (conversation.sayAndBegin saves a round trip with it). */
export async function begin(ctx: MutationCtx, turnId: Id<"turns">) {
    const t = await ctx.db.get(turnId);
    // A dropped draft makes no more model calls (its prompt may be gone already).
    if (!t || t.dropped) return null;
    // Claim the turn's model call, in the same transaction that starts it.
    if (t.generating && t.generating > Date.now()) return { busy: true as const };
    await ctx.db.patch(turnId, { generating: Date.now() + 60_000 });
    if (t.injected || t.superseded) await ctx.db.patch(turnId, { injected: false, superseded: undefined });
    // These reads don't depend on each other, so they run together.
    // The coach's state (training.coachContext) isn't read here: it's the slowest read, and the
    // model needs it only after agent.streamText has read the thread, so agent.ts reads it then.
    const [{ mine }, mark, said, user, history] = await Promise.all([
      turnMessages(ctx, t.threadId, t.promptMessageId, t.joinedIds),
      t.markId ? ctx.db.get(t.markId) : null,
      spokenSince(ctx, t.threadId, t.promptMessageId),
      ctx.db.get(t.userId),
      historySize(ctx, t.threadId, anchorOf(t)),
    ]);
    // The call reads the thread up to the turn's latest message. Anchored on the last line said
    // during the turn instead, it lost the tool results saved after that line, and the agent then
    // dropped their tool calls as unanswered: on 2026-11-26 the model was told "No" after it had
    // stopped the routine, couldn't see that it had, and said "I won't change anything yet".
    // agent.ts (`toolResultsAfterCalls`) puts the line back after those results.
    const anchor = mine.at(-1)?._id ?? anchorOf(t);
    const generation = mine.filter((m) => m.message?.role === "assistant").length;
    const markedAt = mark?.status === "pending" ? mark.startedAt : null;
    // The first call takes its opener just before it's sent (takeFirstOpener); later calls only
    // read the one it took.
    const opener = generation === 0 ? null : await takeOpener(ctx, t);
    const spoken = [...(opener ? [opener] : []), ...said];
    // Nothing a turn writes is heard until it posts its reply, so before that, every earlier
    // word of this turn went unsaid (a write failed, or something was said meanwhile).
    // Streamed sentences were heard as they were written (convex/turnSpeech.ts).
    const norm = (x: string) => x.replace(/\s+/g, " ").trim();
    const heard = norm((t.streamed ?? []).join(" "));
    const unsaid = t.replied ? [] : mine.filter(saysSomething).map((m) => norm(m.text ?? "")).filter((x) => x && !heard.includes(x));
    const settings = settingsFor(user);
    return { userId: t.userId, threadId: t.threadId, promptMessageId: anchor, generation, markedAt, spoken, startedAt: t._creationTime, unsaid, settings, streams: !!t.streams, history };
}


/** The history window up to the thread's latest message (agent.ts, keepWarm). */
export const historyNow = internalMutation({
  args: { threadId: v.string() },
  returns: v.number(),
  handler: async (ctx, { threadId }) => {
    const { page } = await ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
      threadId,
      excludeToolMessages: false,
      paginationOpts: { numItems: 1, cursor: null },
      order: "desc",
      statuses: ["success"],
    });
    return page.length ? await historySize(ctx, threadId, page[0]._id) : HISTORY_MAX_MESSAGES;
  },
});

// The history the model sees starts at a fixed exchange and moves forward HISTORY_STEP exchanges
// at a time, keeping at least HISTORY_MIN. A window that slid one message per turn would change
// the start of every request, and Anthropic's prompt cache only reuses an unchanged start: the
// whole history would be sent uncached on every call (agent.ts, cachedHistory).
const HISTORY_MIN = 12;
const HISTORY_STEP = 8;
const HISTORY_MAX_MESSAGES = 120;

/** How many of the thread's latest messages, up to and including the prompt's exchange, make that window. */
async function historySize(ctx: MutationCtx, threadId: string, promptMessageId: string): Promise<number> {
  const { page } = await ctx.runQuery(components.agent.messages.listMessagesByThreadId, {
    threadId,
    excludeToolMessages: false,
    paginationOpts: { numItems: HISTORY_MAX_MESSAGES, cursor: null },
    upToAndIncludingMessageId: promptMessageId as any,
    order: "desc",
    statuses: ["success"],
  });
  if (!page.length) return HISTORY_MAX_MESSAGES;
  const from = Math.max(0, Math.floor((page[0].order - HISTORY_MIN) / HISTORY_STEP) * HISTORY_STEP);
  return page.filter((m) => m.order >= from).length;
}

/** What each write tool does. Each returns a sentence for the model (and the transcript). */
/** Show these routines with the reply, after any shown earlier this turn (training.ts, saveReply). */
async function showCards(ctx: MutationCtx, t: Doc<"turns">, ids: Id<"routines">[]) {
  const now = (await ctx.db.get(t._id))?.routines ?? [];
  await ctx.db.patch(t._id, { routines: [...new Set([...now, ...ids])] });
}

const WRITES: Record<WriteTool, (ctx: MutationCtx, t: Doc<"turns">, input: any) => Promise<string>> = {
  // Both count from the turn's start mark, if the fast path made one.
  startStopwatch: async (ctx, t, i) => {
    await ctx.db.patch(t._id, { timerStarted: true });
    const fromMark = t.markId && (await ctx.runMutation(internal.training.stopwatchFromMark, { markId: t.markId, exercise: i.exercise }));
    return fromMark || ctx.runMutation(internal.training.toolStartActivity, { userId: t.userId, exercise: i.exercise });
  },
  stopStopwatch: (ctx, t, i) => ctx.runMutation(internal.training.toolStopActivity, { userId: t.userId, ...i }),
  startTimer: async (ctx, t, i) => {
    // A routine times its own steps and rests. A second clock beside it ran out of step with it
    // (2026-11-24: a separate bridge timer, then the paused routine woke and timed it again).
    const run = await activeRun(ctx, t.userId);
    const name = i.exercise?.toLowerCase().trim();
    if (run && (!name || run.items.some((it) => it.exercise.toLowerCase().includes(name) || name.includes(it.exercise.toLowerCase())))) {
      const step = run.items[run.item]?.exercise ?? "this step";
      return `Failed: ${run.name} is running (step ${run.item + 1}, ${step}, ${run.status}) and times its own steps and rests. Use routine instead: restart to start ${step} over from when they said they began, resume if it's paused, goTo for another step, adjustRoutineStep to change its time.`;
    }
    await ctx.db.patch(t._id, { timerStarted: true });
    const args = {
      // The screen shows what's being timed; a countdown with no exercise is a rest.
      label: i.exercise ?? "Rest",
      durationSec: i.perSide ? i.seconds * 2 : i.seconds,
      ...(i.perSide ? { perSideSec: i.seconds } : {}),
      ...(i.exercise ? { exercise: i.exercise } : {}),
      ...(i.continues && !i.perSide ? { continues: true } : {}),
    };
    const fromMark = t.markId && (await ctx.runMutation(internal.training.timerFromMark, { markId: t.markId, ...args }));
    return fromMark || ctx.runMutation(internal.training.toolStartTimer, { userId: t.userId, ...args });
  },
  sayIf: async (ctx, t, i) => {
    for (const k of (i.cases ?? []) as Case[]) await addCaseLine(ctx, t, k.say);
    return "Noted: the app says the case that matches.";
  },
  keepGoing: (ctx, t) => ctx.runMutation(internal.training.toolKeepGoing, { userId: t.userId }),
  switchSides: (ctx, t) => ctx.runMutation(internal.training.toolSwitchSides, { userId: t.userId }),
  extendTimer: (ctx, t, i) => ctx.runMutation(internal.training.toolExtendTimer, { userId: t.userId, seconds: i.seconds }),
  cancelTimers: (ctx, t) => ctx.runMutation(internal.training.toolCancelTimers, { userId: t.userId }),
  logSet: (ctx, t, i) => ctx.runMutation(internal.training.toolLogSet, { userId: t.userId, ...i }),
  editSet: (ctx, t, { change, ...which }) => ctx.runMutation(internal.training.toolEditSet, { userId: t.userId, ...which, ...change }),
  repeatLastSet: (ctx, t, i) => ctx.runMutation(internal.training.toolRepeatLastSet, { userId: t.userId, ...i }),
  removeSet: (ctx, t, i) => ctx.runMutation(internal.training.toolRemoveSet, { userId: t.userId, ...i }),
  startWorkout: (ctx, t, i) => ctx.runMutation(internal.training.toolStartWorkout, { userId: t.userId, ...i }),
  endWorkout: (ctx, t, i) => ctx.runMutation(internal.training.toolEndWorkout, { userId: t.userId, ...i }),
  addExercise: async (ctx, t, i) => {
    await ctx.runMutation(internal.library.toolAddExercise, { userId: t.userId, ...i });
    return `Added ${i.name} to the library.`;
  },
  trainerLink: (ctx, t, i) => ctx.runMutation(internal.assign.toolTrainerLink, { userId: t.userId, turnId: t._id, ...i }),
  shareWorkout: (ctx, t, i) => ctx.runMutation(internal.sessionShare.toolShareWorkout, { userId: t.userId, turnId: t._id, ...i }),
  shareRoutine: (ctx, t, i) => ctx.runMutation(internal.gifts.toolShareRoutine, { userId: t.userId, turnId: t._id, ...i }),
  saveRoutine: async (ctx, t, i) => {
    const id = await ctx.runMutation(internal.library.toolSaveRoutine, { userId: t.userId, ...i });
    await showCards(ctx, t, [id]);
    const renamed = i.replaces && i.replaces !== i.name ? ` It replaces ${i.replaces}, which is gone.` : "";
    return `Saved routine ${i.name}.${renamed} It shows under your reply as a card they can edit.`;
  },
  showRoutines: async (ctx, t, i) => {
    const found = await ctx.runQuery(internal.library.toolFindRoutines, { userId: t.userId, ...(i.names?.length ? { names: i.names } : {}) });
    if (!found.length) return i.names?.length ? `Failed: no saved routine called ${i.names.join(" or ")}.` : "They have no saved routines.";
    await showCards(ctx, t, found.map((r) => r._id));
    return `Showing ${found.map((r) => r.name).join(", ")} under your reply as cards they can read and edit. Don't read the steps out.`;
  },
  runRoutine: async (ctx, t, i) => {
    await ctx.db.patch(t._id, { timerStarted: true }); // the run's countdowns replace any mark
    return ctx.runMutation(internal.training.toolRunRoutine, { userId: t.userId, ...(i.routineName ? { routineName: i.routineName } : {}), ...(i.steps?.length ? { steps: i.steps } : {}), turnId: t._id });
  },
  routine: async (ctx, t, i) => {
    // "Wait, I'm starting now": the set counts from the moment they said it.
    const mark = i.action === "restart" && t.markId ? await ctx.db.get(t.markId) : null;
    if (mark?.status === "pending") await ctx.db.patch(t._id, { timerStarted: true });
    return ctx.runMutation(internal.training.toolRoutine, {
      ...(i.set !== undefined ? { set: i.set } : {}),
      userId: t.userId,
      action: i.action,
      ...(i.step !== undefined ? { step: i.step } : {}),
      ...(i.to !== undefined ? { to: i.to } : {}),
      ...(i.did ? { did: i.did } : {}),
      turnId: t._id,
      ...(mark?.status === "pending" ? { startsAt: mark.startedAt } : {}),
    });
  },
  adjustRoutineStep: (ctx, t, i) => ctx.runMutation(internal.training.toolAdjustRoutineStep, { userId: t.userId, ...i }),
  logBodyWeight: (ctx, t, i) => ctx.runMutation(internal.training.toolLogBodyWeight, { userId: t.userId, ...i }),
  fixPicture: (ctx, t, i) => fixPicture(ctx, t.userId, i.exercise, i.problem),
  remember: (ctx, t, i) => ctx.runMutation(internal.training.toolRemember, { userId: t.userId, ...i }),
  forget: (ctx, t, i) => ctx.runMutation(internal.training.toolForget, { userId: t.userId, ...i }),
  removeBodyWeight: (ctx, t, i) => ctx.runMutation(internal.training.toolRemoveBodyWeight, { userId: t.userId, ...i }),
  setGoal: (ctx, t, i) => ctx.runMutation(internal.goals.toolSetGoal, { userId: t.userId, ...i }),
  camera: async (ctx, t, i) => {
    const w = await setCamera(ctx, t.userId, { on: i.on, camera: i.camera }, "coach");
    return w.on ? `Camera on: the ${w.camera} camera. It takes a few seconds to start tracking.` : "Camera off.";
  },
  display: async (ctx, t, i) => {
    await patchDisplay(ctx, t.userId, i);
    return `Display changed: ${Object.entries(i).map(([k, x]) => `${k} ${x}`).join(", ")}.`;
  },
  updateGoal: (ctx, t, i) => ctx.runMutation(internal.goals.toolUpdateGoal, { userId: t.userId, ...i }),
};

/** The model's call, if it still has no result. It may be on the prompt's order or a joined one. */
async function stillPending(ctx: MutationCtx, t: Doc<"turns">, toolCallId: string) {
  for (const promptMessageId of [t.promptMessageId, ...(t.joinedIds ?? [])]) {
    const pending = await pendingToolCalls(ctx, components.agent, { threadId: t.threadId, promptMessageId });
    const call = pending.find((p) => p.toolCallId === toolCallId);
    if (call) return call;
  }
  return undefined;
}

/** Right after the message that made the call, even if the user said more since: models need each tool result to follow its call. */
/** A picture (a camera look) goes in the result with the text, so the model sees it. */
async function saveResult(ctx: MutationCtx, t: Doc<"turns">, call: PendingToolCall, output: string, picture?: Infer<typeof vPicture>) {
  await saveToolResult(ctx, components.agent, {
    threadId: t.threadId,
    toolCallId: call.toolCallId,
    promptMessageId: call.messageId,
    output: picture
      ? {
          type: "content",
          value: [
            { type: "text", text: output },
            { type: "file", data: { type: "data", data: picture.data }, mediaType: picture.mediaType },
          ],
        }
      : { type: "text", value: output },
  });
}

/**
 * Apply one proposed write and save its result to the thread, in one transaction: either both
 * happen or neither, so a write can never run twice or go unrecorded.
 */
export const applyWrite = internalMutation({
  args: { turnId: v.id("turns"), call: vCall },
  returns: v.null(),
  handler: async (ctx, { turnId, call }) => {
    const started = Date.now();
    const t = await turnOf(ctx, turnId);
    const pending = await stillPending(ctx, t, call.toolCallId);
    if (!pending) return null;
    if (call.spoke && !t.spokeWithTools) {
      await ctx.db.patch(t._id, { spokeWithTools: true });
      t.spokeWithTools = true;
    }
    const run = WRITES[call.toolName as WriteTool];
    let output: string;
    try {
      output = run ? await run(ctx, t, call.input ?? {}) : `Unknown tool ${call.toolName}.`;
    } catch (e) {
      // Bad input (a sub-transaction, so nothing was written). Tell the model so it can fix it.
      output = `Failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`;
    }
    await recordTrace(ctx, {
      userId: t.userId,
      key: turnId,
      kind: "write",
      label: `Write: ${call.toolName}`,
      ms: Date.now() - started,
      detail: { tool: call.toolName, input: call.input, output, toolCallId: call.toolCallId, exactlyOnce: "Applied and saved in one transaction, so it runs exactly once." },
    });
    await saveResult(ctx, t, pending, output);
    // Sets this write logged that beat every earlier one get a line after the reply.
    const logged = await ctx.db.query("sets").withIndex("by_user_at", (q) => q.eq("userId", t.userId).gte("at", started)).take(20);
    let best = false;
    for (const set of logged) {
      const line = await bestLine(ctx, set);
      if (line) {
        best = true;
        await addAfterLine(ctx, t, line);
      }
    }
    await saveOutcome(ctx, t, call, { ...(output.startsWith("Failed") ? { failed: true } : {}), ...(best ? { best } : {}) });
    // The reply was said with these writes and may be recorded already: post it now.
    await postIfReady(ctx, turnId);
    return null;
  },
});

/** A wait tool's answer (or its timeout) arrived: save it as the tool's result. */
export const saveWaitResult = internalMutation({
  args: { turnId: v.id("turns"), call: vCall, output: v.string(), picture: v.optional(vPicture), waitedMs: v.number() },
  returns: v.null(),
  handler: async (ctx, { turnId, call, output, picture, waitedMs }) => {
    const t = await turnOf(ctx, turnId);
    const pending = await stillPending(ctx, t, call.toolCallId);
    if (!pending) return null;
    await saveResult(ctx, t, pending, output, picture);
    const bpm = /(\d+(?:\.\d+)?)\s*bpm/i.exec(output);
    await saveOutcome(ctx, t, call, bpm ? { bpm: Number(bpm[1]) } : { failed: true });
    await postIfReady(ctx, turnId);
    await recordTrace(ctx, {
      userId: t.userId,
      key: turnId,
      kind: "note",
      label: `Wait ended: ${output.slice(0, 60)}`,
      ms: waitedMs,
      detail: { tool: call.toolName, toolCallId: call.toolCallId, output },
    });
    return null;
  },
});

async function saveOutcome(ctx: MutationCtx, t: Doc<"turns">, call: Call, outcome: Doc<"toolOutcomes">["outcome"]) {
  await ctx.db.insert("toolOutcomes", { turnId: t._id, userId: t.userId, toolCallId: call.toolCallId, tool: call.toolName, outcome });
}

type Case = { tool: string; when: "failed" | "ok" | "best" | "above" | "below"; value?: number; say: string };

/**
 * The sayIf case that matches what the last step's tools came to, once they all have. Checked
 * in code against each call's saved outcome: no model call, and it can't misread a result.
 */
export async function matchedCase(ctx: QueryCtx | MutationCtx, mine: MessageDoc[]): Promise<Case | null> {
  const step = mine.filter((m) => m.message?.role === "assistant" && partsOf(m).some((p) => p.type === "tool-call")).at(-1);
  if (!step) return null;
  const calls = partsOf(step).filter((p) => p.type === "tool-call");
  const sayIf = calls.find((p) => p.toolName === "sayIf");
  const cases: Case[] = (sayIf?.input ?? sayIf?.args)?.cases ?? [];
  if (!cases.length) return null;
  const outcomes = new Map<string, Doc<"toolOutcomes">>();
  for (const c of calls) {
    if (c.toolName === "sayIf") continue;
    const o = await ctx.db.query("toolOutcomes").withIndex("by_toolCall", (q) => q.eq("toolCallId", c.toolCallId)).first();
    if (!o) return null; // not all in yet
    outcomes.set(c.toolName, o);
  }
  for (const k of cases) {
    const o = outcomes.get(k.tool)?.outcome;
    if (!o) continue;
    const hit =
      k.when === "failed" ? !!o.failed :
      k.when === "ok" ? !o.failed :
      k.when === "best" ? !!o.best :
      k.when === "above" ? o.bpm !== undefined && k.value !== undefined && o.bpm > k.value :
      o.bpm !== undefined && k.value !== undefined && o.bpm < k.value;
    if (hit) return k;
  }
  return null;
}

/**
 * One model call at a time per turn (claimed in beginGeneration). `say` starts the first one
 * directly, a scheduler hop instead of the workflow's two queue hops; the workflow's own
 * generate step then finds it running, waits, and carries on from the thread. The claim runs
 * out if its holder dies.
 */
export const releaseGeneration = internalMutation({
  args: { turnId: v.id("turns") },
  returns: v.null(),
  handler: async (ctx, { turnId }) => {
    const t = await ctx.db.get(turnId);
    if (!t) return null;
    await ctx.db.patch(turnId, { generating: undefined });
    // Dropped while the model ran: what it saved goes too (conversation.ts, dropDraft).
    if (t.dropped) {
      await forgetDraft(ctx, t.threadId, t.promptMessageId);
      if (t.streamMessageId && (await ctx.db.get(t.streamMessageId))) await ctx.db.delete(t.streamMessageId);
    }
    return null;
  },
});

export const generatingNow = internalQuery({
  args: { turnId: v.id("turns") },
  returns: v.boolean(),
  handler: async (ctx, { turnId }) => {
    const g = (await ctx.db.get(turnId))?.generating;
    return !!g && g > Date.now();
  },
});

/** Has this turn already answered its newest message? */
export const delivered = internalQuery({
  args: { turnId: v.id("turns") },
  returns: v.boolean(),
  handler: async (ctx, { turnId }) => (await turnOf(ctx, turnId)).replied,
});

/** The turn's current reply target, for speech. */
/** The turn a user's own message started (agent.start), if it's theirs and still running. */
export const turnOfMessage = internalQuery({
  args: { messageId: v.id("messages"), userId: v.id("users") },
  returns: v.union(v.null(), v.id("turns")),
  handler: async (ctx, { messageId, userId }) => {
    const m = await ctx.db.get(messageId);
    if (!m || m.userId !== userId || !m.turnId) return null;
    const t = await ctx.db.get(m.turnId);
    return t?.status === "running" ? t._id : null;
  },
});

export const forDelivery = internalQuery({
  args: { turnId: v.id("turns") },
  returns: v.object({
    userId: v.id("users"),
    threadId: v.string(),
    promptMessageId: v.string(),
    replyTo: v.id("messages"),
    replied: v.boolean(),
    joinedIds: v.array(v.string()),
    streamed: v.boolean(),
  }),
  handler: async (ctx, { turnId }) => {
    const t = await turnOf(ctx, turnId);
    return { userId: t.userId, threadId: t.threadId, promptMessageId: t.promptMessageId, replyTo: t.replyTo, replied: t.replied, joinedIds: t.joinedIds ?? [], streamed: !!t.streamMessageId };
  },
});

/** The finished turn's spoken reply and the writes it made, for `messages`. */
export async function outcomeOf(ctx: QueryCtx | MutationCtx, threadId: string, promptMessageId: string, joinedIds?: string[]) {
  const { mine } = await turnMessages(ctx, threadId, promptMessageId, joinedIds);
  const actions: string[] = [];
  const shows: string[] = [];
  for (const m of mine) {
    for (const p of partsOf(m)) {
      const input = p.type === "tool-call" ? (p.input ?? p.args) : null;
      if (p.type === "tool-call" && p.toolName === "howTo" && typeof input?.exercise === "string" && !shows.includes(input.exercise)) {
        shows.push(input.exercise);
      }
      if (p.type === "tool-result" && STEP_TOOLS.has(p.toolName)) {
        const out = p.output?.value ?? p.output ?? p.result;
        const s = typeof out === "string" ? out : JSON.stringify(out);
        actions.push(s.length > 200 ? s.slice(0, 200) + "…" : s);
      }
    }
  }
  const last = mine.filter(saysSomething).at(-1) ?? mine.filter((m) => m.message?.role === "assistant").at(-1);
  // A matched case replaces the step's own words, unless the model has spoken again since.
  const k = await matchedCase(ctx, mine);
  const lastIsCalls = last && partsOf(last).some((p) => p.type === "tool-call");
  if (k && (!last || lastIsCalls)) return { text: k.say, actions, shows, fromCase: k.when };
  return { text: (last?.text ?? "").trim(), actions, shows, fromCase: null as string | null };
}

export const outcome = internalQuery({
  args: { threadId: v.string(), promptMessageId: v.string(), joinedIds: v.optional(v.array(v.string())) },
  returns: v.object({ text: v.string(), actions: v.array(v.string()), shows: v.array(v.string()), fromCase: v.union(v.string(), v.null()) }),
  handler: async (ctx, { threadId, promptMessageId, joinedIds }) => await outcomeOf(ctx, threadId, promptMessageId, joinedIds),
});

const vTurnArgs = { turnId: v.id("turns"), speak: v.optional(v.boolean()), localTime: v.optional(v.string()) };

/**
 * Start a turn's workflow. conversation.sayFor schedules this instead of starting the workflow
 * itself, because workflow.start is the slowest write in that mutation and the turn's first model
 * call (agent.talk) waits for the mutation; the workflow isn't needed until that call is done.
 * A draft dropped meanwhile needs no workflow. One committed meanwhile has `held` unset already,
 * so the workflow never waits for the "commit" event it missed (commit sends it only with a
 * workflowId).
 */
export const startWorkflow = internalMutation({
  args: vTurnArgs,
  returns: v.null(),
  handler: async (ctx, { turnId, speak, localTime }) => {
    const t = await ctx.db.get(turnId);
    if (!t || t.dropped || t.workflowId) return null;
    const workflowId = await workflow.start(
      ctx,
      internal.turns.turn,
      { turnId, ...(speak !== undefined ? { speak } : {}), ...(localTime ? { localTime } : {}) },
      { startAsync: true, onComplete: internal.turns.finished, context: { turnId } },
    );
    await ctx.db.patch(turnId, { workflowId });
    return null;
  },
});

export const turn = workflow
  .define({ args: vTurnArgs, returns: v.null() })
  .handler(async (step, args): Promise<null> => {
    const { turnId } = args;
    let generations = 0;
    let failures = 0;
    for (let i = 0; i < 40; i++) {
      const s = await step.runQuery(internal.turns.state, { turnId }, { inline: true, name: "state" });
      if (s.kind === "superseded") return null;
      // A draft: wait for the app to say the user was done (or not) before writing or speaking.
      if ((s.kind === "done" || s.kind === "needsTools") && (await step.runQuery(internal.turns.isHeld, { turnId }, { inline: true, name: "held" }))) {
        const go = await step.awaitEvent({ name: "commit", validator: v.object({ ok: v.boolean() }) });
        if (!go.ok) return null;
        continue;
      }
      if (s.kind === "done") {
        // The final generation usually spoke already; this covers a crash right after it.
        if (await step.runQuery(internal.turns.delivered, { turnId }, { inline: true, name: "delivered" })) return null;
        await step.runAction(internal.coach.deliver, args, { retry: true, name: "deliver" });
        continue; // Something said during delivery means another model call.
      }
      if (s.kind === "needsTools") {
        // Writes first: they shouldn't wait on the phone, and sayIf's cases record during the wait.
        const ordered = [...s.pending].sort((a, b) => Number(WAIT_TOOLS.has(a.toolName)) - Number(WAIT_TOOLS.has(b.toolName)));
        for (const call of ordered) {
          if (WAIT_TOOLS.has(call.toolName)) {
            // Pause until the phone answers or the wait times out (convex/device.ts).
            const started = await step.runMutation(
              internal.device.request,
              { turnId, toolCallId: call.toolCallId, kind: call.toolName, workflowId: step.workflowId, input: call.input },
              { inline: true, name: `wait:${call.toolName}` },
            );
            const answer = await step.awaitEvent({
              name: `device:${call.toolCallId}`,
              validator: v.object({ text: v.string(), at: v.number(), picture: v.optional(vPicture) }),
            });
            await step.runMutation(
              internal.turns.saveWaitResult,
              { turnId, call, output: answer.text, picture: answer.picture, waitedMs: answer.at - started },
              { inline: true, name: "wait result" },
            );
          } else {
            await step.runMutation(internal.turns.applyWrite, { turnId, call }, { inline: true, name: `write:${call.toolName}` });
          }
        }
        continue;
      }
      if (generations >= MAX_GENERATIONS) throw new Error(`turn exceeded ${MAX_GENERATIONS} generations`);
      // Retry here, not in the step, so a retry re-reads the thread first: a write the model
      // proposed before a crash gets applied, never proposed twice.
      try {
        await step.runAction(internal.agent.generate, args, { retry: false, name: "generate" });
        generations++;
        failures = 0;
      } catch (e) {
        if (++failures >= MAX_GENERATE_ATTEMPTS) throw e;
        await step.runMutation(
          internal.turns.noteRetry,
          { turnId, attempt: failures + 1, error: e instanceof Error ? e.message : String(e) },
          { inline: true, name: "retry" },
        );
        await step.sleep(300 * 2 ** failures, { name: "backoff" });
      }
    }
    throw new Error("turn ran too long");
  });

export const noteRetry = internalMutation({
  args: { turnId: v.id("turns"), attempt: v.number(), error: v.string() },
  returns: v.null(),
  handler: async (ctx, { turnId, attempt, error }) => {
    const t = await turnOf(ctx, turnId);
    await recordTrace(ctx, {
      userId: t.userId,
      key: turnId,
      kind: "note",
      label: `↻ Workflow retry ${attempt} of ${MAX_GENERATE_ATTEMPTS}: re-reading the thread first`,
      detail: { error: error.slice(0, 300), how: "The turn re-derives its state from saved messages, so nothing the model already asked for is asked for again." },
    });
    return null;
  },
});

/** Runs once per turn when it ends. A failed turn still answers, so the app isn't left waiting. */
export const finished = internalMutation({
  args: { workflowId: vWorkflowId, result: vResultValidator, context: v.object({ turnId: v.id("turns") }) },
  returns: v.null(),
  handler: async (ctx, { workflowId, result, context }) => {
    const t = await ctx.db.get(context.turnId);
    if (t) {
      await ctx.db.patch(t._id, { status: result.kind === "failed" ? "failed" : "done" });
      // A streamed reply the turn never finished still ends, so the phone stops waiting on it.
      const streamedTo = t.streamMessageId ? await ctx.db.get(t.streamMessageId) : null;
      if (streamedTo?.streaming && result.kind !== "failed") await ctx.db.patch(streamedTo._id, { streaming: false });
      // A mark nothing used was a false start.
      if (t.markId && (await ctx.runMutation(internal.training.dropMark, { markId: t.markId }))) {
        // Its "Starting." was wrong; take it back out of the chat.
        if (t.ackId) await ctx.db.delete(t.ackId);
      }
      if (result.kind === "failed") {
        console.error(JSON.stringify({ event: "turn.failed", workflowId, error: result.error }));
        await ctx.runMutation(internal.training.saveReply, {
          turnId: t._id,
          text: "Sorry, I lost my train of thought. Say that again?",
          actions: [],
        });
      }
    }
    await cleanup(ctx, components.workflow, workflowId);
    return null;
  },
});

/** The coach call was over budget: answer plainly and end the turn (computeState sees `limited`). */
export const limited = internalMutation({
  args: { turnId: v.id("turns"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { turnId, text: first }) => {
    let text = first;
    await ctx.db.patch(turnId, { limited: true });
    const t = await ctx.db.get(turnId);
    // Said once; after that, the short version.
    if (t) {
      const said = await ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", t.userId).gte("at", Date.now() - 6 * 3600_000))
        .filter((q) => q.or(q.eq(q.field("text"), LIMIT_REPLY), q.eq(q.field("text"), LIMIT_AGAIN)))
        .first();
      if (said) text = LIMIT_AGAIN;
    }
    // Fixed lines (the limit reply is one) are recorded once per voice in cueClips: use the real voice.
    const voiceId = (t && (await ctx.db.get(t.userId))?.voiceId) ?? VOICES[0].id;
    const clip = await ctx.db
      .query("cueClips")
      .withIndex("by_voice_text", (q) => q.eq("voiceId", voiceId).eq("text", text))
      .unique();
    const audioUrl = (clip && (await ctx.storage.getUrl(clip.storageId))) ?? undefined;
    await ctx.runMutation(internal.training.saveReply, { turnId, text, actions: [], audioUrl });
    return null;
  },
});
