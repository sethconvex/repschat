// The coach's turn rules (handlers.ts) on the real app: the engine's `on` builds a `Ctx` from the
// app's tables inside `advance`'s transaction, runs the rules, then does the writes they asked
// for (a start mark, the classifier, the routine's "done"), still in that transaction.

import type { Input, ReplyOptions, T } from "@convex-dev/agent/log";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { currentState } from "../coachPrompt";
import { picturesAllowed } from "../device";
import { activeRun, control } from "../routineRun";
import { settingsFor, thinkingOff } from "../settings";
import { coachContextFor, markStart, openActivities } from "../training";
import type { GenericMutationCtx } from "convex/server";
import * as rules from "./handlers";

/** "2026-11-15T17:40:00-08:00 (Sunday)": the user's local time, for the app state. */
export function localTimeOf(user: Doc<"users"> | null) {
  const offset = user?.utcOffsetMin ?? 0;
  const local = new Date(Date.now() + offset * 60_000);
  const sign = offset >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${local.toISOString().slice(0, 19)}${sign}${pad(offset / 60)}:${pad(offset % 60)} (${local.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})`;
}

/** The engine's `on` for the coach: handlers.ts with the app's tables. */
/**
 * The model options for a turn's reply and for a countdown's follow-up, from the user's settings
 * and whether a routine runs. `on` uses them (coachOn), and so does `public.sendFor` for the draft
 * it starts with the final words.
 */
export function replyOptionsFrom(user: Doc<"users"> | null, inRoutine: boolean, userId: Id<"users">, toolNames: string[]) {
  const S = settingsFor(user);
  const strong = S.strong ?? S.fast;
  const tools = picturesAllowed(userId) ? {} : { tools: toolNames.filter((n) => n !== "lookAtCamera") };
  // Each model's own thinking setting (settings.ts), over the shared effort.
  const optionsFor = (off: boolean | undefined) => ({ anthropic: { effort: S.effort, ...(off ? thinkingOff : {}) } });
  const strongOptions = optionsFor(strong === S.fast ? S.fastThinkingOff : S.strongThinkingOff);
  const followUp: ReplyOptions = { model: strong, providerOptions: strongOptions, ...tools };
  // The race is a model (raced.ts): each of its models gets its own thinking setting there.
  const reply: ReplyOptions = inRoutine || strong === S.fast ? followUp : { model: RACE, ...tools };
  return { reply, followUp };
}

/**
 * Makes `clientId` the words the thread's reply answers now (`coachTurns`): the race's pick
 * (raced.ts, savePick) is kept only while the words stay the same.
 */
export async function writeTurn(mctx: MutationCtx, threadId: string, next: { clientId: string; kept?: boolean }) {
  const turn = await mctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique();
  const same = turn?.clientId === next.clientId;
  const pick = same ? turn.pick : undefined;
  const at = same && turn.at !== undefined ? turn.at : Date.now();
  // `patch` removes a field set to undefined; `insert` gets only the fields that are set.
  if (turn) await mctx.db.patch(turn._id, { clientId: next.clientId, kept: next.kept, pick, at });
  else await mctx.db.insert("coachTurns", { threadId, clientId: next.clientId, at, ...(next.kept === undefined ? {} : { kept: next.kept }) });
}

export function coachOn(toolNames: () => string[]) {
  return async (t: T<GenericMutationCtx<DataModel>>, input: Input) => {
    const mctx = t.ctx as unknown as MutationCtx;
    if (!t.userId) throw new Error("coach thread without a user");
    const userId = t.userId as Id<"users">;
    const threadId = t.threadId;
    const [user, run, activities, running, mark, hold] = await Promise.all([
      mctx.db.get(userId),
      activeRun(mctx, userId),
      openActivities(mctx, userId),
      mctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "running")).collect(),
      mctx.db.query("timers").withIndex("by_user_status", (q) => q.eq("userId", userId).eq("status", "pending")).first(),
      mctx.db.query("followUpHolds").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique(),
    ]);
    const options = replyOptionsFrom(user, !!run, userId, toolNames());
    const later: Array<() => Promise<unknown>> = [];
    let turnNow: { clientId: string; kept?: boolean } | null = null;
    let held: rules.Held | null = hold ? { handle: hold.handle, at: hold.at, ...(hold.said ? { said: true } : {}) } : null;
    const ctx: rules.Ctx = {
      routine: () =>
        run ? { status: run.status === "waiting" ? "waiting" : run.status === "paused" ? "paused" : "countdown", ownClock: activities.length > 0 } : null,
      startMark: () => !!mark,
      clockSince: (at) => running.some((x) => x.startedAt > at) || activities.some((a) => a.startedAt > at),
      replyOptions: () => options.reply,
      followUpOptions: () => options.followUp,
      held: () => held,
      setHeld: (h) => void (held = h),
      setTurn: (clientId, kept) => void (turnNow = { clientId, ...(kept === undefined ? {} : { kept }) }),
      setStartMark: (ack) => void later.push(() => markStart(mctx, userId, ack ?? undefined)),
      dropStartMark: () => void later.push(async () => mark && (await mctx.db.patch(mark._id, { status: "cancelled" }))),
      // `control` moves on only from `step` (1-based), the step the words were about. By the
      // time the classifier's verdict arrives, the coach's own `routine` call may already have
      // moved on, and the step after it isn't done.
      routineDone: (step) => void later.push(() => (run ? control(mctx, userId, "next", { item: step ?? run.item + 1 }) : Promise.resolve())),
      classify: (msg) =>
        void later.push(() =>
          mctx.scheduler.runAfter(0, internal.inbox.classify.run, { threadId, userId, clientId: msg.id, text: msg.text, ...(run ? { step: run.item + 1 } : {}) }),
        ),
    };
    await rules.on(ctx, t as unknown as rules.Thread, input);
    for (const w of later) await w();
    const changed = (held?.handle ?? null) !== (hold?.handle ?? null) || (held?.at ?? null) !== (hold?.at ?? null) || !!held?.said !== !!hold?.said;
    if (changed) {
      if (hold) await mctx.db.delete(hold._id);
      if (held) await mctx.db.insert("followUpHolds", { threadId, ...held });
    }
    // A new turn's words: the race's pick for them is made fresh (raced.ts reads `pick`).
    const next = turnNow as { clientId: string; kept?: boolean } | null;
    if (next) await writeTurn(mctx, threadId, next);
  };
}

/**
 * What each model call reads when its action starts (coach.ts, callModel), while the engine
 * reads the call's context: the user's state (sets, timers, routine) as the call's last message
 * (inbox/model.ts, withAppState), and the fast model's id for a call that names none.
 */
export type CallInputs = {
  state: string;
  fast: string;
  strong: string;
  /** Each model's provider options for a race (raced.ts): its own thinking setting, over the shared effort. */
  fastOptions: Record<string, any>;
  strongOptions: Record<string, any>;
  /** The words the turn answers, and the race's pick for them once made. */
  clientId: string | null;
  pick: "fast" | "strong" | null;
};

/** The model id a reply asks for when Haiku and Sonnet race (raced.ts, coachModel in model.ts). */
export const RACE = "race";

/** The race's pick for the words `clientId`, unless newer words came since. */
export const savePick = internalMutation({
  args: { threadId: v.string(), clientId: v.string(), pick: v.union(v.literal("fast"), v.literal("strong")) },
  returns: v.null(),
  handler: async (ctx, { threadId, clientId, pick }) => {
    const turn = await ctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique();
    if (turn?.clientId === clientId) await ctx.db.patch(turn._id, { pick });
    return null;
  },
});

export async function appStateText(ctx: QueryCtx, userId: Id<"users">): Promise<string> {
  const user = await ctx.db.get(userId);
  return `<app_state>\n${currentState(await coachContextFor(ctx, userId), localTimeOf(user))}\n</app_state>`;
}

export const callInputs = internalQuery({
  args: { threadId: v.string() },
  returns: v.any(),
  handler: async (ctx, { threadId }): Promise<CallInputs | null> => {
    const user = await ctx.db.query("users").withIndex("by_logThread", (q) => q.eq("logThreadId", threadId)).first();
    if (!user) return null;
    const turn = await ctx.db.query("coachTurns").withIndex("by_thread", (q) => q.eq("threadId", threadId)).unique();
    return { ...modelInputs(user), state: await appStateText(ctx, user._id), clientId: turn?.clientId ?? null, pick: turn?.pick ?? null };
  },
});

function modelInputs(user: Doc<"users">) {
  const S = settingsFor(user);
  const strong = S.strong ?? S.fast;
  const optionsFor = (off: boolean | undefined) => ({ anthropic: { effort: S.effort, ...(off ? thinkingOff : {}) } });
  return {
    fast: S.fast,
    strong,
    fastOptions: optionsFor(S.fastThinkingOff),
    strongOptions: optionsFor(strong === S.fast ? S.fastThinkingOff : S.strongThinkingOff),
  };
}

/** What the page and the runner send with the final words (`send`'s `input`), for `beforeSend`. */
/**
 * `drafted`: a draft of these exact words already runs under their id (a partial transcript's, or
 * the one hear.ts started), so `beforeSend` builds no draft options: the engine keeps that draft.
 */
export type SendInput = { userId: string; localTime?: string; drafted?: boolean };

/** "2026-11-15T17:40:00-08:00 (Sunday)" → -480. */
function offsetOf(localTime?: string): number | null {
  const m = localTime?.match(/T[\d:.]+(Z|([+-])(\d\d):?(\d\d))/);
  if (!m) return null;
  if (m[1] === "Z") return 0;
  return (m[2] === "-" ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
}

/**
 * The engine's `beforeSend` (coach.ts), in the transaction that sends the user's words: the
 * user's time zone from `localTime`, the words as the turn's (`writeTurn`, so the race picks for
 * them), and the options for the draft the engine starts with them. The draft carries what
 * `callInputs` would read: the app state as `appState`, and the race's models, options and words'
 * id as `data` (model.ts, coachModel), so its model request waits for no query. A send without
 * `input` (an app line, a test's plain `coach.send`) gets no draft.
 */
export const coachBeforeSend = (toolNames: () => string[]) => async (mctx: MutationCtx, info: { threadId: string; id: string; input?: unknown }): Promise<{ draft?: ReplyOptions | boolean }> => {
  const input = info.input as SendInput | undefined;
  if (!input?.userId) return {};
  const userId = input.userId as Id<"users">;
  const [user, run] = await Promise.all([mctx.db.get(userId), activeRun(mctx, userId)]);
  if (!user) return {};
  const offset = offsetOf(input.localTime);
  if (offset !== null && user.utcOffsetMin !== offset) await mctx.db.patch(userId, { utcOffsetMin: offset });
  // Building the options reads the whole app state, which made this transaction long enough to be
  // retried two or three times against the running draft's own writes (about 450 ms).
  if (input.drafted) return {};
  return { draft: await draftOptions(mctx, info.threadId, user, !!run, info.id, toolNames()) };
};

/**
 * The options for a draft that answers words `clientId` (the final words in `beforeSend`, a
 * partial transcript in `public.prepareDraftAs`), with the words made the turn's (`writeTurn`,
 * so the race picks for them). It carries what `callInputs` would read: the app state as
 * `appState`, and the race's models, options and words' id as `data` (model.ts, coachModel).
 */
export async function draftOptions(mctx: MutationCtx, threadId: string, user: Doc<"users">, inRoutine: boolean, clientId: string, toolNames: string[]): Promise<ReplyOptions> {
  await writeTurn(mctx, threadId, { clientId });
  return await draftOptionsRead(mctx, user, inRoutine, clientId, toolNames);
}

/**
 * `draftOptions` without its write (`writeTurn`), for an action that sends the draft's request
 * before any mutation (public.ts, draftSetup). The caller makes the words the turn's itself.
 */
export async function draftOptionsRead(ctx: QueryCtx, user: Doc<"users">, inRoutine: boolean, clientId: string, toolNames: string[]): Promise<ReplyOptions> {
  const reply = replyOptionsFrom(user, inRoutine, user._id, toolNames).reply;
  // `state` is empty because the engine sends `appState`; model.ts's withAppState adds nothing then.
  const inputs: CallInputs = { ...modelInputs(user), state: "", clientId, pick: null };
  return { ...reply, data: { inputs } as any, appState: await appStateText(ctx, user._id) };
}
