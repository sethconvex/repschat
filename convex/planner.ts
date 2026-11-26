// The coach plans while the user is away.
//
// - Sunday evening, in the user's own time zone, the planner writes next week's plan
//   (weekPlans) from what they did, what they said about soreness or injuries, Apple Health
//   sleep and HRV if the phone sent any (convex/health.ts), and per-set rep speed if a `reps`
//   table exists.
// - Each morning it writes one line (checkIns) for the app to say when it opens, and pushes it.
//   When the app says it (`heard`), the line goes into the coach's thread, so the coach knows
//   what it told them and why.
//
// Both are model calls through the coach's own Agent setup: the same gateway model, budget
// metering, and read-only tools as convex/agent.ts.
//
// Off unless users.planner is set (setEnabled, from the CLI). The cron checks hourly.
//
//   npx convex run planner:setEnabled '{"userId": "...", "on": true}'
//   npx convex run planner:planWeek '{"userId": "..."}'
//   npx convex run planner:morning '{"userId": "..."}'

import { Agent, createTool, isStepCount } from "@convex-dev/agent";
import { wrapLanguageModel } from "ai";
import { recordSpoken } from "./appLines";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import { v, type Infer } from "convex/values";
import { z } from "zod";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type QueryCtx } from "./_generated/server";
import { cachedHistory } from "./inbox/cache";
import { envSettings } from "./settings";
import { readTools as readSpecs } from "./toolSpecs";
import { vPlanDay } from "./awaySchema";
import { metered } from "./budget";
import { describeGoals } from "./goals";
import { healthLines } from "./health";
import { describeSet } from "./training";
import { requireUserId } from "./users";

const MODEL = process.env.PLANNER_MODEL ?? envSettings().fast;

const userOf = (ctx: { userId?: string }) => {
  if (!ctx.userId) throw new Error("planner tool called without a user");
  return ctx.userId as Id<"users">;
};

/** The coach's lookups (toolSpecs.ts), run inside the planner's tool loop. */
const readTools = {
  howTo: createTool({
    ...readSpecs.howTo,
    execute: async (ctx, { exercise }: any): Promise<string> =>
      (await ctx.runQuery(internal.library.toolHowTo, { userId: userOf(ctx), exercise })) ?? "Not in the library.",
  }),
  findExercises: createTool({
    ...readSpecs.findExercises,
    execute: async (ctx, args: any): Promise<string> => await ctx.runQuery(internal.library.toolFindExercises, { userId: userOf(ctx), ...args }),
  }),
  getHistory: createTool({
    ...readSpecs.getHistory,
    execute: async (ctx, args: any): Promise<string> => await ctx.runQuery(internal.training.toolHistory, { userId: userOf(ctx), ...args }),
  }),
  getBests: createTool({
    ...readSpecs.getBests,
    execute: async (ctx, { exercise }: any): Promise<string> => await ctx.runQuery(internal.training.toolBests, { userId: userOf(ctx), exercise }),
  }),
};
const DAY = 24 * 60 * 60 * 1000;
const PLAN_HOUR = 18; // Sunday, local
const MORNING_HOUR = 6; // first tick at or after this local hour writes the check-in
const MORNING_UNTIL = 11;

type PlanDay = Infer<typeof vPlanDay>;

// ---------- the user's calendar ----------

/** The user's local date, weekday (0 = Sunday) and hour, from their offset east of UTC. */
export function localNow(now: number, offsetMin: number) {
  const d = new Date(now + offsetMin * 60_000);
  return { date: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), hour: d.getUTCHours() };
}

export function addDays(date: string, n: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const dayName = (date: string) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][weekdayOf(date)];

/** The Monday a plan written today is for: today if it's Monday, else the next one. */
export function weekOfFor(today: string) {
  const wd = weekdayOf(today);
  return addDays(today, wd === 1 ? 0 : (8 - wd) % 7 || 7);
}

/** When the user's local date `date` began, in UTC ms. */
const startOfLocal = (date: string, offsetMin: number) => Date.parse(`${date}T00:00:00Z`) - offsetMin * 60_000;

// ---------- what the planner reads ----------

/**
 * Per-set rep speed from the camera's rep rows (the `reps` table, convex/reps.ts): how much
 * slower the set's last rep lifted than its fastest. Read loosely, through `any`, because that
 * table is new and owned elsewhere: if it's missing or changes shape this gives nothing, and the
 * plan doesn't need it.
 */
async function velocityLines(ctx: QueryCtx, userId: Id<"users">, since: number, offsetMin: number): Promise<string[]> {
  try {
    const rows: any[] = await (ctx.db as any)
      .query("reps")
      .withIndex("by_user_started", (q: any) => q.eq("userId", userId).gte("startedAt", since))
      .take(2000);
    const bySet = new Map<string, { exercise: string; at: number; reps: Array<{ index: number; v: number }> }>();
    for (const r of rows) {
      const speed = r.meanConcentricVelocity;
      if (typeof speed !== "number" || !Number.isFinite(speed) || !r.clientSetId) continue;
      const s = bySet.get(r.clientSetId) ?? { exercise: String(r.exercise ?? "a set"), at: r.startedAt as number, reps: [] };
      s.reps.push({ index: Number(r.index), v: speed });
      bySet.set(r.clientSetId, s);
    }
    return [...bySet.values()]
      .filter((s) => s.reps.length >= 3)
      .sort((a, b) => a.at - b.at)
      .map((s) => {
        const vs = s.reps.sort((a, b) => a.index - b.index).map((r) => r.v);
        const best = Math.max(...vs);
        const loss = best > 0 ? Math.round((1 - vs[vs.length - 1] / best) * 100) : 0;
        return `${new Date(s.at + offsetMin * 60_000).toISOString().slice(0, 10)} ${s.exercise}: ${vs.length} reps, the last ${loss}% slower than the fastest`;
      })
      .slice(-40);
  } catch {
    return [];
  }
}

const vInputs = v.object({
  today: v.string(),
  weightUnit: v.union(v.string(), v.null()),
  days: v.array(v.string()),
  workouts: v.array(v.string()),
  said: v.array(v.string()),
  health: v.array(v.string()),
  velocity: v.array(v.string()),
  goals: v.array(v.string()),
  routines: v.array(v.string()),
  plan: v.union(v.null(), v.object({ weekOf: v.string(), why: v.string(), days: v.array(vPlanDay) })),
});

/** Everything the planner is shown: `lookback` days of training and what they said. */
export const inputs = internalQuery({
  args: { userId: v.id("users"), lookback: v.number() },
  returns: vInputs,
  handler: async (ctx, { userId, lookback }) => {
    const user = await ctx.db.get(userId);
    if (!user) throw new Error("no such user");
    const now = Date.now();
    const offset = user.utcOffsetMin ?? 0;
    const today = localNow(now, offset).date;
    const since = now - Math.min(Math.max(lookback, 1), 28) * DAY;
    const local = (at: number) => new Date(at + offset * 60_000).toISOString().slice(0, 10);

    const sets = await ctx.db
      .query("sets")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", since))
      .take(800);
    const byDay = new Map<string, string[]>();
    for (const s of sets) byDay.set(local(s.at), [...(byDay.get(local(s.at)) ?? []), describeSet(s)]);
    const days = [...byDay].map(([d, xs]) => `${d} (${dayName(d)}): ${xs.join("; ")}`);

    const workouts = (
      await ctx.db
        .query("workouts")
        .withIndex("by_user_started", (q) => q.eq("userId", userId).gte("startedAt", since))
        .take(60)
    ).map((w) => `${local(w.startedAt)}: ${[w.title, w.focus && `focus ${w.focus}`, w.summary].filter(Boolean).join(", ") || "untitled"}`);

    // What they said, so the model can find soreness, injuries, travel, plans. Their own words
    // only: not the coach's, and not notes from someone watching.
    const said = (
      await ctx.db
        .query("messages")
        .withIndex("by_user_at", (q) => q.eq("userId", userId).gte("at", since))
        .order("desc")
        .take(600)
    )
      .filter((m) => m.role === "user" && !m.from)
      .slice(0, 150)
      .reverse()
      .map((m) => `${local(m.at)}: ${m.text.slice(0, 240)}`);

    const routines = (await ctx.db.query("routines").withIndex("by_user_name", (q) => q.eq("userId", userId)).take(30)).map(
      (r) => `${r.name}: ${r.items.map((i) => i.exercise).join(", ")}`,
    );

    const thisWeek = weekdayOf(today) === 1 ? today : addDays(today, -((weekdayOf(today) + 6) % 7));
    const plan =
      (await ctx.db
        .query("weekPlans")
        .withIndex("by_user_week", (q) => q.eq("userId", userId).eq("weekOf", weekOfFor(today)))
        .unique()) ??
      (await ctx.db
        .query("weekPlans")
        .withIndex("by_user_week", (q) => q.eq("userId", userId).eq("weekOf", thisWeek))
        .unique());

    return {
      today,
      weightUnit: user.weightUnit ?? null,
      days,
      workouts,
      said,
      health: await healthLines(ctx, userId, local(since)),
      velocity: await velocityLines(ctx, userId, since, offset),
      goals: await describeGoals(ctx, userId, now),
      routines,
      plan: plan ? { weekOf: plan.weekOf, why: plan.why, days: plan.days } : null,
    };
  },
});

const section = (title: string, lines: string[], none: string) => `## ${title}\n${lines.length ? lines.join("\n") : none}`;

function inputText(i: Infer<typeof vInputs>) {
  return [
    `Today is ${dayName(i.today)} ${i.today}.${i.weightUnit ? ` They use ${i.weightUnit}.` : ""}`,
    section("Logged sets by day", i.days, "Nothing logged."),
    section("Workouts", i.workouts, "None."),
    section("What they said to the coach (their words, by day)", i.said, "Nothing."),
    section("Apple Health, by day (sleep is the night before)", i.health, "Not shared."),
    section("Rep speed per set (from the camera)", i.velocity, "Not measured."),
    section("Goals", i.goals, "None set."),
    section("Saved routines", i.routines, "None."),
  ].join("\n\n");
}

// ---------- the agent ----------

/** The coach's model and read-only tools, metered against the user's budget like a turn. */
function plannerAgent(ctx: ActionCtx, userId: Id<"users">, action: string, extra: Record<string, any> = {}) {
  return new Agent(components.agent, {
    name: "Planner",
    // Each step of the tool loop reads the steps before it from the prompt cache.
    languageModel: wrapLanguageModel({ model: convexGateway.messages(MODEL), middleware: [cachedHistory, metered(ctx, { userId, model: MODEL, action })] }),
    tools: { ...readTools, ...extra },
    stopWhen: isStepCount(8),
    callSettings: { maxOutputTokens: 4096 },
  });
}

const PLAN_INSTRUCTIONS = `You are a strength and fitness coach planning the coming week for someone you coach by voice. You only know what's below and what your lookup tools return; never invent history.

Write seven days, Monday to Sunday, then call savePlan once.
- Build on what they actually do: their exercises, loads and volume. Progress a little where last week went well.
- Anything they said about pain, soreness, an injury or a tweak still applies until they said it's better: keep load off that area and say so in that day's notes.
- Short sleep or HRV clearly below their own recent numbers means lighter days. No numbers means don't mention them.
- Rep speed dropping a lot within sets means they were near failure; ease that lift.
- Mix train, light and rest days. Each train or light day has 3 to 6 items.
- "why" is one or two short sentences to them ("you"), in plain words, naming the reasons.
- Exercise names as they log them.`;

const vPlanDayZod = z.object({
  date: z.string().describe("YYYY-MM-DD"),
  kind: z.enum(["train", "light", "rest"]),
  title: z.string().describe("Two to four words, e.g. 'Lower body', 'Easy mobility', 'Rest'"),
  items: z.array(
    z.object({
      exercise: z.string(),
      sets: z.number().optional(),
      reps: z.number().optional(),
      weight: z.number().optional(),
      weightUnit: z.string().optional(),
      durationSec: z.number().optional(),
      restSec: z.number().optional(),
      perSide: z.boolean().optional(),
      notes: z.string().optional(),
    }),
  ),
  notes: z.string().optional(),
});

export const planWeek = internalAction({
  args: { userId: v.id("users"), weekOf: v.optional(v.string()) },
  returns: v.union(v.null(), v.object({ weekOf: v.string(), why: v.string(), days: v.number() })),
  handler: async (ctx, { userId, weekOf: asked }): Promise<{ weekOf: string; why: string; days: number } | null> => {
    const i = await ctx.runQuery(internal.planner.inputs, { userId, lookback: 21 });
    const weekOf = asked ?? weekOfFor(i.today);
    const dates = Array.from({ length: 7 }, (_, n) => addDays(weekOf, n));
    let saved: { weekOf: string; why: string; days: number } | null = null;
    const savePlan = createTool({
      description: "Save the week's plan. Call once, with all seven days.",
      inputSchema: z.object({ why: z.string(), days: z.array(vPlanDayZod).length(7) }),
      execute: async (_ctx, { why, days }): Promise<string> => {
        const r = await ctx.runMutation(internal.planner.savePlan, { userId, weekOf, why, days, model: MODEL });
        saved = { weekOf, why, days: r };
        return `Saved ${r} days.`;
      },
    });
    const agent = plannerAgent(ctx, userId, "weekly plan", { savePlan });
    await agent.generateText(
      ctx,
      { userId },
      {
        instructions: PLAN_INSTRUCTIONS,
        prompt: `${inputText(i)}\n\nPlan the week of ${dates.map((d) => `${dayName(d)} ${d}`).join(", ")}.`,
      },
      { storageOptions: { saveMessages: "none" } },
    );
    return saved;
  },
});

const finite = (x: number | undefined, lo: number, hi: number) =>
  x === undefined || !Number.isFinite(x) || x < lo || x > hi ? undefined : x;

/** Saves (or replaces) a week. Only the week's own dates are kept, one per date. Returns how many. */
export const savePlan = internalMutation({
  args: { userId: v.id("users"), weekOf: v.string(), why: v.string(), days: v.array(vPlanDay), model: v.string() },
  returns: v.number(),
  handler: async (ctx, { userId, weekOf, why, days, model }) => {
    const dates = new Set(Array.from({ length: 7 }, (_, n) => addDays(weekOf, n)));
    const seen = new Set<string>();
    const clean: PlanDay[] = [];
    for (const d of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
      if (!dates.has(d.date) || seen.has(d.date)) continue;
      seen.add(d.date);
      clean.push({
        ...d,
        title: d.title.slice(0, 60),
        notes: d.notes?.slice(0, 400),
        items: d.items.slice(0, 10).map((it) => ({
          ...it,
          exercise: it.exercise.slice(0, 60),
          notes: it.notes?.slice(0, 200),
          sets: finite(it.sets, 1, 20),
          reps: finite(it.reps, 1, 200),
          weight: finite(it.weight, 0, 2000),
          durationSec: finite(it.durationSec, 1, 4 * 3600),
          restSec: finite(it.restSec, 0, 900),
        })),
      });
    }
    const row = { userId, weekOf, why: why.slice(0, 600), days: clean, model, at: Date.now() };
    const cur = await ctx.db
      .query("weekPlans")
      .withIndex("by_user_week", (q) => q.eq("userId", userId).eq("weekOf", weekOf))
      .unique();
    if (cur) await ctx.db.replace(cur._id, row);
    else await ctx.db.insert("weekPlans", row);
    return clean.length;
  },
});

// ---------- the morning line ----------

function describeDay(d: PlanDay) {
  if (d.kind === "rest") return `${d.title} (rest)${d.notes ? `: ${d.notes}` : ""}`;
  const items = d.items
    .map((it) => [it.exercise, it.sets && it.reps ? `${it.sets}x${it.reps}` : it.sets ? `${it.sets} sets` : null, it.weight ? `@${it.weight}${it.weightUnit ?? ""}` : null, it.durationSec ? `${it.durationSec}s` : null].filter(Boolean).join(" "))
    .join(", ");
  return `${d.title} (${d.kind}): ${items}${d.notes ? `. ${d.notes}` : ""}`;
}

const MORNING_INSTRUCTIONS = `You are their voice coach. Write the one line the app says when they open it this morning: at most fifteen words, spoken, no greeting, no emoji. Say what today is and the single most useful reason, from the facts below only ("Light day today: your squats slowed down a lot on Thursday."). If a fact isn't below, don't use it. Reply with the line alone.`;

export const morning = internalAction({
  args: { userId: v.id("users") },
  returns: v.union(v.null(), v.object({ date: v.string(), text: v.string(), fresh: v.boolean() })),
  handler: async (ctx, { userId }): Promise<{ date: string; text: string; fresh: boolean } | null> => {
    const i = await ctx.runQuery(internal.planner.inputs, { userId, lookback: 7 });
    // Written already today: keep it, make no call.
    const had = await ctx.runQuery(internal.planner.checkInOn, { userId, date: i.today });
    if (had !== null) return { date: i.today, text: had, fresh: false };
    const today = i.plan?.days.find((d) => d.date === i.today) ?? null;
    const facts = [
      `Today is ${dayName(i.today)} ${i.today}.`,
      today ? `Today's plan: ${describeDay(today)}` : "No plan for today.",
      i.plan ? `Why the week looks like this: ${i.plan.why}` : "",
      section("Recent sets", i.days.slice(-4), "Nothing in the last few days."),
      section("What they said lately", i.said.slice(-20), "Nothing."),
      section("Apple Health", i.health.slice(-3), "Not shared."),
      section("Rep speed", i.velocity.slice(-10), "Not measured."),
    ]
      .filter(Boolean)
      .join("\n\n");
    const agent = plannerAgent(ctx, userId, "morning check-in");
    const r = await agent.generateText(ctx, { userId }, { instructions: MORNING_INSTRUCTIONS, prompt: facts }, { storageOptions: { saveMessages: "none" } });
    const text = r.text.trim().replace(/^["“]|["”]$/g, "").slice(0, 200);
    if (!text) return null;
    const fresh = await ctx.runMutation(internal.planner.saveCheckIn, { userId, date: i.today, text });
    // A second run on the same day keeps the first line and sends nothing.
    if (fresh) {
      await ctx.runAction(internal.pushSend.toUser, { userId, title: "Coach", body: text, thread: "checkin" });
      await ctx.runMutation(internal.planner.markPushed, { userId, date: i.today });
    }
    return { date: i.today, text, fresh };
  },
});

export const checkInOn = internalQuery({
  args: { userId: v.id("users"), date: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { userId, date }) =>
    (await ctx.db
      .query("checkIns")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .unique())?.text ?? null,
});

/** True when this is the day's first line. */
export const saveCheckIn = internalMutation({
  args: { userId: v.id("users"), date: v.string(), text: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { userId, date, text }) => {
    const cur = await ctx.db
      .query("checkIns")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .unique();
    if (cur) return false;
    await ctx.db.insert("checkIns", { userId, date, text, at: Date.now() });
    return true;
  },
});

export const markPushed = internalMutation({
  args: { userId: v.id("users"), date: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, date }) => {
    const cur = await ctx.db
      .query("checkIns")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .unique();
    if (cur) await ctx.db.patch(cur._id, { pushed: true });
    return null;
  },
});

// ---------- the cron ----------

/** Hourly: whose Sunday evening or morning it is now, and nothing written yet. */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const users = await ctx.db
      .query("users")
      .withIndex("by_planner", (q) => q.eq("planner", true))
      .take(200);
    for (const u of users) {
      // No offset yet (they've never spoken to the phone): UTC.
      const l = localNow(now, u.utcOffsetMin ?? 0);
      if (l.weekday === 0 && l.hour >= PLAN_HOUR) {
        const has = await ctx.db
          .query("weekPlans")
          .withIndex("by_user_week", (q) => q.eq("userId", u._id).eq("weekOf", weekOfFor(l.date)))
          .unique();
        if (!has) await ctx.scheduler.runAfter(0, internal.planner.planWeek, { userId: u._id });
      }
      if (l.hour >= MORNING_HOUR && l.hour < MORNING_UNTIL) {
        const has = await ctx.db
          .query("checkIns")
          .withIndex("by_user_date", (q) => q.eq("userId", u._id).eq("date", l.date))
          .unique();
        if (!has) await ctx.scheduler.runAfter(0, internal.planner.morning, { userId: u._id });
      }
    }
    return null;
  },
});

/** Turn the planner on or off. Only demo and test accounts, unless `realAccount` is passed. */
export const setEnabled = internalMutation({
  args: { userId: v.id("users"), on: v.boolean(), realAccount: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, { userId, on, realAccount }) => {
    const u = await ctx.db.get(userId);
    if (!u) throw new Error("no such user");
    const test = u.demo === true || u.email === "test@reps.chat";
    if (on && !test && !realAccount) throw new Error("not a demo or test account; pass realAccount: true to really turn it on");
    await ctx.db.patch(userId, { planner: on ? true : undefined });
    return null;
  },
});

// ---------- the app ----------

const vPlanOut = v.object({ weekOf: v.string(), why: v.string(), days: v.array(vPlanDay), at: v.number() });

async function planCovering(ctx: QueryCtx, userId: Id<"users">, date: string): Promise<Doc<"weekPlans"> | null> {
  const monday = addDays(date, -((weekdayOf(date) + 6) % 7));
  return await ctx.db
    .query("weekPlans")
    .withIndex("by_user_week", (q) => q.eq("userId", userId).eq("weekOf", monday))
    .unique();
}

async function todayOf(ctx: QueryCtx, userId: Id<"users">) {
  const u = await ctx.db.get(userId);
  return localNow(Date.now(), u?.utcOffsetMin ?? 0).date;
}

/**
 * What the app shows and says on open: this morning's line (null once heard, or before it's
 * written) and today's planned day.
 */
export const today = query({
  args: {},
  returns: v.object({
    date: v.string(),
    checkIn: v.union(v.null(), v.object({ text: v.string(), heard: v.boolean() })),
    day: v.union(v.null(), vPlanDay),
  }),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const date = await todayOf(ctx, userId);
    const c = await ctx.db
      .query("checkIns")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .unique();
    const plan = await planCovering(ctx, userId, date);
    return {
      date,
      checkIn: c ? { text: c.text, heard: c.heardAt !== undefined } : null,
      day: plan?.days.find((d) => d.date === date) ?? null,
    };
  },
});

/** The plan for the week holding `date` (default today). */
export const week = query({
  args: { date: v.optional(v.string()) },
  returns: v.union(v.null(), vPlanOut),
  handler: async (ctx, { date }) => {
    const userId = await requireUserId(ctx);
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD");
    const p = await planCovering(ctx, userId, date ?? (await todayOf(ctx, userId)));
    return p ? { weekOf: p.weekOf, why: p.why, days: p.days, at: p.at } : null;
  },
});

/**
 * The app said this morning's line. It goes into the transcript and the coach's thread, with
 * today's plan, so the coach knows what it told them ("why a light day?").
 */
export const heard = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const date = await todayOf(ctx, userId);
    const c = await ctx.db
      .query("checkIns")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .unique();
    if (!c || c.heardAt !== undefined) return null;
    await ctx.db.patch(c._id, { heardAt: Date.now() });
    await ctx.db.insert("messages", { userId, role: "coach", text: c.text, at: Date.now() });
    const plan = await planCovering(ctx, userId, date);
    const day = plan?.days.find((d) => d.date === date);
    {
      const content = [
        `(Morning check-in, said when they opened the app) ${c.text}`,
        day ? `Today's plan, from the weekly plan I wrote: ${describeDay(day)}` : "",
        plan ? `Why the week looks like this: ${plan.why}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      // The coach's thread takes no line without a model call, so the check-in reaches the coach
      // through its state, as a line the app said (appLines.ts).
      await recordSpoken(ctx, userId, content);
    }
    return null;
  },
});
