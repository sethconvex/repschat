// The functions behind the coach's tools (inbox/coach.ts). Each gets the model's input, the
// thread and the call's id (`withCall` there), finds the thread's user, and runs the same
// training/library/goals mutation the old turn loop ran (turns.ts, WRITES, before the port).
//
// Lookups are queries; writes are mutations, run by the engine inside the transaction that
// saved the model's answer, so each runs exactly once. A write that fails returns "Failed: ...",
// and its outcome is saved for sayIf (handles.ts, checkSayIfs).

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { fixPicture as redrawPicture } from "../images";
import { setCamera } from "../pose";
import { patchDisplay } from "../ui";
import type { WriteTool } from "../toolSpecs";
import { checkSayIfs } from "./handles";

export const vCall = { input: v.any(), threadId: v.string(), toolCallId: v.string() };
type Call = { input: any; threadId: string; toolCallId: string };

/** The user whose thread this is. The engine passes tools the thread, not the user (argsFor). */
export async function userOf(ctx: QueryCtx, threadId: string): Promise<Id<"users">> {
  const u = await ctx.db.query("users").withIndex("by_logThread", (q) => q.eq("logThreadId", threadId)).unique();
  if (!u) throw new Error(`no user has thread ${threadId}`);
  return u._id;
}

// ---------- lookups ----------

export const howTo = internalQuery({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId }): Promise<string> =>
    (await ctx.runQuery(internal.library.toolHowTo, { userId: await userOf(ctx, threadId), exercise: input.exercise })) ??
    "Not in the library. Explain it from your own knowledge, then call addExercise.",
});
export const findExercises = internalQuery({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId }): Promise<string> => await ctx.runQuery(internal.library.toolFindExercises, { userId: await userOf(ctx, threadId), ...input }),
});
export const getHistory = internalQuery({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId }): Promise<string> => await ctx.runQuery(internal.training.toolHistory, { userId: await userOf(ctx, threadId), ...input }),
});
export const getBests = internalQuery({
  args: vCall,
  returns: v.string(),
  handler: async (ctx, { input, threadId }): Promise<string> => await ctx.runQuery(internal.training.toolBests, { userId: await userOf(ctx, threadId), exercise: input.exercise }),
});

// ---------- writes ----------

async function showCards(ctx: MutationCtx, toolCallId: string, routineIds: Id<"routines">[]) {
  await ctx.db.insert("callCards", { toolCallId, routineIds });
}

type Write = (ctx: MutationCtx, userId: Id<"users">, i: any, c: Call) => Promise<string>;
const WRITES: Record<Exclude<WriteTool, "startTimer" | "startStopwatch" | "sayIf">, Write> = {
  stopStopwatch: (ctx, userId, i) => ctx.runMutation(internal.training.toolStopActivity, { userId, ...i }),
  keepGoing: (ctx, userId) => ctx.runMutation(internal.training.toolKeepGoing, { userId }),
  switchSides: (ctx, userId) => ctx.runMutation(internal.training.toolSwitchSides, { userId }),
  extendTimer: (ctx, userId, i) => ctx.runMutation(internal.training.toolExtendTimer, { userId, seconds: i.seconds }),
  cancelTimers: (ctx, userId) => ctx.runMutation(internal.training.toolCancelTimers, { userId }),
  logSet: (ctx, userId, i) => ctx.runMutation(internal.training.toolLogSet, { userId, ...i }),
  editSet: (ctx, userId, { change, ...which }) => ctx.runMutation(internal.training.toolEditSet, { userId, ...which, ...change }),
  repeatLastSet: (ctx, userId, i) => ctx.runMutation(internal.training.toolRepeatLastSet, { userId, ...i }),
  removeSet: (ctx, userId, i) => ctx.runMutation(internal.training.toolRemoveSet, { userId, ...i }),
  startWorkout: (ctx, userId, i) => ctx.runMutation(internal.training.toolStartWorkout, { userId, ...i }),
  endWorkout: (ctx, userId, i) => ctx.runMutation(internal.training.toolEndWorkout, { userId, ...i }),
  addExercise: async (ctx, userId, i) => {
    await ctx.runMutation(internal.library.toolAddExercise, { userId, ...i });
    return `Added ${i.name} to the library.`;
  },
  shareWorkout: (ctx, userId, i, c) => ctx.runMutation(internal.sessionShare.toolShareWorkout, { userId, toolCallId: c.toolCallId, ...i }),
  trainerLink: (ctx, userId, i, c) => ctx.runMutation(internal.assign.toolTrainerLink, { userId, toolCallId: c.toolCallId, ...i }),
  shareRoutine: (ctx, userId, i, c) => ctx.runMutation(internal.gifts.toolShareRoutine, { userId, toolCallId: c.toolCallId, ...i }),
  saveRoutine: async (ctx, userId, i, c) => {
    const id = await ctx.runMutation(internal.library.toolSaveRoutine, { userId, ...i });
    await showCards(ctx, c.toolCallId, [id]);
    const renamed = i.replaces && i.replaces !== i.name ? ` It replaces ${i.replaces}, which is gone.` : "";
    return `Saved routine ${i.name}.${renamed} It shows under your reply as a card they can edit.`;
  },
  showRoutines: async (ctx, userId, i, c) => {
    const found = await ctx.runQuery(internal.library.toolFindRoutines, { userId, ...(i.names?.length ? { names: i.names } : {}) });
    if (!found.length) return i.names?.length ? `Failed: no saved routine called ${i.names.join(" or ")}.` : "They have no saved routines.";
    await showCards(ctx, c.toolCallId, found.map((r) => r._id));
    return `Showing ${found.map((r) => r.name).join(", ")} under your reply as cards they can read and edit. Don't read the steps out.`;
  },
  runRoutine: (ctx, userId, i) =>
    ctx.runMutation(internal.training.toolRunRoutine, { userId, ...(i.routineName ? { routineName: i.routineName } : {}), ...(i.steps?.length ? { steps: i.steps } : {}) }),
  routine: async (ctx, userId, i, c) =>
    ctx.runMutation(internal.training.toolRoutine, {
      userId,
      // When the words this reply answers arrived: `did` corrects sets logged since then.
      ...(i.did ? { saidAt: (await ctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", c.threadId)).unique())?.at } : {}),
      action: i.action,
      ...(i.set !== undefined ? { set: i.set } : {}),
      ...(i.step !== undefined ? { step: i.step } : {}),
      ...(i.to !== undefined ? { to: i.to } : {}),
      ...(i.did ? { did: i.did } : {}),
    }),
  adjustRoutineStep: (ctx, userId, i) => ctx.runMutation(internal.training.toolAdjustRoutineStep, { userId, ...i }),
  logBodyWeight: (ctx, userId, i) => ctx.runMutation(internal.training.toolLogBodyWeight, { userId, ...i }),
  fixPicture: (ctx, userId, i) => redrawPicture(ctx, userId, i.exercise, i.problem),
  remember: (ctx, userId, i) => ctx.runMutation(internal.training.toolRemember, { userId, ...i }),
  forget: (ctx, userId, i) => ctx.runMutation(internal.training.toolForget, { userId, ...i }),
  removeBodyWeight: (ctx, userId, i) => ctx.runMutation(internal.training.toolRemoveBodyWeight, { userId, ...i }),
  setGoal: (ctx, userId, i) => ctx.runMutation(internal.goals.toolSetGoal, { userId, ...i }),
  updateGoal: (ctx, userId, i) => ctx.runMutation(internal.goals.toolUpdateGoal, { userId, ...i }),
  camera: async (ctx, userId, i) => {
    const w = await setCamera(ctx, userId, { on: i.on, camera: i.camera }, "coach");
    return w.on ? `Camera on: the ${w.camera} camera. It takes a few seconds to start tracking.` : "Camera off.";
  },
  display: async (ctx, userId, i) => {
    await patchDisplay(ctx, userId, i);
    return `Display changed: ${Object.entries(i).map(([k, x]) => `${k} ${x}`).join(", ")}.`;
  },
};

/**
 * One write tool. A throw becomes "Failed: ..." here rather than the engine's error result, so
 * its outcome is saved for sayIf in this same transaction. Without the try, the engine rolls
 * back the throwing mutation's writes, the outcome row included.
 */
const writeTool = (name: keyof typeof WRITES) =>
  internalMutation({
    args: vCall,
    returns: v.string(),
    handler: async (ctx, c): Promise<string> => {
      const userId = await userOf(ctx, c.threadId);
      const started = Date.now();
      let out: string;
      try {
        out = await WRITES[name](ctx, userId, c.input ?? {}, c);
      } catch (e) {
        out = `Failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`;
      }
      const logged = await ctx.db.query("sets").withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", started)).take(20);
      let best = false;
      for (const s of logged) if (await isBest(ctx, s)) best = true;
      await ctx.db.insert("callOutcomes", { threadId: c.threadId, toolCallId: c.toolCallId, tool: name, at: started, ...(out.startsWith("Failed") ? { failed: true } : {}), ...(best ? { best } : {}) });
      await checkSayIfs(ctx, c.threadId);
      return out;
    },
  });

export const stopStopwatch = writeTool("stopStopwatch");
export const keepGoing = writeTool("keepGoing");
export const switchSides = writeTool("switchSides");
export const extendTimer = writeTool("extendTimer");
export const cancelTimers = writeTool("cancelTimers");
export const logSet = writeTool("logSet");
export const editSet = writeTool("editSet");
export const repeatLastSet = writeTool("repeatLastSet");
export const removeSet = writeTool("removeSet");
export const startWorkout = writeTool("startWorkout");
export const endWorkout = writeTool("endWorkout");
export const addExercise = writeTool("addExercise");
export const shareWorkout = writeTool("shareWorkout");
export const trainerLink = writeTool("trainerLink");
export const shareRoutine = writeTool("shareRoutine");
export const saveRoutine = writeTool("saveRoutine");
export const showRoutines = writeTool("showRoutines");
export const runRoutine = writeTool("runRoutine");
export const routine = writeTool("routine");
export const adjustRoutineStep = writeTool("adjustRoutineStep");
export const logBodyWeight = writeTool("logBodyWeight");
export const fixPicture = writeTool("fixPicture");
export const remember = writeTool("remember");
export const forget = writeTool("forget");
export const removeBodyWeight = writeTool("removeBodyWeight");
export const setGoal = writeTool("setGoal");
export const updateGoal = writeTool("updateGoal");
export const camera = writeTool("camera");
export const display = writeTool("display");

/**
 * Whether a set beats every earlier one of its exercise, by what that exercise is measured in.
 * Needs a few earlier sets, so a first try isn't a "best" (turnSpeech.ts, bestLine, before the port).
 */
async function isBest(ctx: MutationCtx, s: Doc<"sets">): Promise<boolean> {
  const prior = await ctx.db
    .query("sets")
    .withIndex("by_user_exercise", (q) => q.eq("userId", s.userId).eq("exercise", s.exercise).lt("at", s.at))
    .order("desc")
    .take(2000);
  if (prior.length < 2) return false;
  const top = (f: (p: Doc<"sets">) => number | undefined) => {
    const xs = prior.map(f).filter((x): x is number => x !== undefined);
    return xs.length >= 2 ? Math.max(...xs) : undefined;
  };
  const beats = (x: number | undefined, best: number | undefined) => x !== undefined && best !== undefined && x > best;
  return (
    beats(s.weight, top((p) => (!p.weightUnit || !s.weightUnit || p.weightUnit === s.weightUnit ? p.weight : undefined))) ||
    (!s.side && beats(s.durationSec, top((p) => (p.side ? undefined : p.durationSec)))) ||
    beats(s.distance, top((p) => p.distance)) ||
    beats(s.reps, top((p) => ((p.weight ?? 0) >= (s.weight ?? 0) ? p.reps : undefined)))
  );
}
