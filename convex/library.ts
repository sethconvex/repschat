// The exercise library and saved routines.

import { distanceWords, durationWords } from "./units";
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { CATALOG } from "./catalog";
import { vMeasure, vRoutineItem } from "./schema";
import { requireUserId } from "./users";

/** Built-ins plus the user's own exercises. */
export async function allExercises(ctx: QueryCtx, userId: Id<"users">) {
  const builtIn = await ctx.db
    .query("exercises")
    .withIndex("by_user_name", (q) => q.eq("userId", undefined))
    .collect();
  const mine = await ctx.db
    .query("exercises")
    .withIndex("by_user_name", (q) => q.eq("userId", userId))
    .collect();
  // A user's exercise with a built-in's name replaces it.
  const names = new Set(mine.map((e) => e.name.toLowerCase()));
  return [...mine, ...builtIn.filter((e) => !names.has(e.name.toLowerCase()))];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Case, punctuation and a plural don't matter: "push ups" is "Push-up", "lunges" is "Lunge". */
const sameName = (a: string, b: string) => {
  const [x, y] = [norm(a), norm(b)];
  return x === y || x === y + "s" || y === x + "s" || x === y + "es" || y === x + "es";
};

/** The library entry with this name or alias. Only the same name counts: a loose match turned
 * "High plank" into "Plank" and "Cossack squat" into "Squat", which are different exercises. */
export function matchExercise(list: Doc<"exercises">[], name: string) {
  return list.find((e) => [e.name, ...e.aliases].some((a) => sameName(a, name))) ?? null;
}

export function describeExercise(e: Doc<"exercises">) {
  return `${e.name} (${e.category}, measured in ${e.measure}${e.equipment ? `, needs ${e.equipment}` : ""}; works ${e.muscles.join(", ")}). How: ${e.howTo} Cues: ${e.cues.join("; ")}.`;
}

// ---------- seeding ----------

/** Load or refresh the built-in catalog. Safe to re-run. */
export const seed = internalMutation({
  args: {},
  handler: async (ctx) => {
    let added = 0;
    for (const item of CATALOG) {
      const existing = await ctx.db
        .query("exercises")
        .withIndex("by_user_name", (q) => q.eq("userId", undefined).eq("name", item.name))
        .unique();
      const doc = { ...item, aliases: item.aliases ?? [] };
      if (existing) await ctx.db.replace(existing._id, doc);
      else {
        await ctx.db.insert("exercises", doc);
        added++;
      }
    }
    return { added, total: CATALOG.length };
  },
});

// ---------- app API ----------

export async function exercisesFor(ctx: QueryCtx, userId: Id<"users">) {
  const list = await allExercises(ctx, userId);
  return list.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

export const exercises = query({
  args: {},
  handler: async (ctx) => exercisesFor(ctx, await requireUserId(ctx)),
});

export const routines = query({
  args: {},
  handler: async (ctx) => routinesFor(ctx, await requireUserId(ctx)),
});

export async function routinesFor(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("routines")
    .withIndex("by_user_name", (q) => q.eq("userId", userId))
    .collect();
}

export const deleteRoutine = mutation({
  args: { routineId: v.id("routines") },
  handler: async (ctx, { routineId }) => {
    const userId = await requireUserId(ctx);
    const r = await ctx.db.get(routineId);
    if (!r || r.userId !== userId) throw new Error("Not found");
    await ctx.db.delete(routineId);
  },
});

// ---------- coach tools ----------

export const toolHowTo = internalQuery({
  args: { userId: v.id("users"), exercise: v.string() },
  handler: async (ctx, { userId, exercise }) => {
    const found = matchExercise(await allExercises(ctx, userId), exercise);
    return found ? describeExercise(found) : null;
  },
});

export const toolFindExercises = internalQuery({
  args: { userId: v.id("users"), category: v.optional(v.string()), equipment: v.optional(v.string()) },
  handler: async (ctx, { userId, category, equipment }) => {
    let list = await allExercises(ctx, userId);
    if (category) {
      const c = category.toLowerCase();
      list = list.filter(
        (e) => e.category.includes(c) || e.muscles.some((m) => m.includes(c) || c.includes(m)),
      );
    }
    if (equipment) {
      const eq = equipment.toLowerCase();
      list = list.filter((e) => !e.equipment || e.equipment.toLowerCase().includes(eq));
    }
    return list.map((e) => `${e.name} [${e.category}, ${e.measure}${e.equipment ? `, ${e.equipment}` : ""}]`).join("\n");
  },
});

export const toolAddExercise = internalMutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    category: v.string(),
    measure: vMeasure,
    equipment: v.optional(v.string()),
    muscles: v.array(v.string()),
    howTo: v.string(),
    cues: v.array(v.string()),
  },
  handler: async (ctx, { userId, ...fields }) => {
    const existing = await ctx.db
      .query("exercises")
      .withIndex("by_user_name", (q) => q.eq("userId", userId).eq("name", fields.name))
      .unique();
    const doc = { ...fields, userId, aliases: [] };
    if (existing) await ctx.db.replace(existing._id, doc);
    else await ctx.db.insert("exercises", doc);
  },
});

export const toolSaveRoutine = internalMutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    // The routine this one replaces, by its current name: a rename, or a fix under a new name.
    replaces: v.optional(v.string()),
    focus: v.optional(v.string()),
    notes: v.optional(v.string()),
    items: v.array(vRoutineItem),
  },
  returns: v.id("routines"),
  handler: async (ctx, { userId, replaces, ...fields }) => {
    const named = (name: string) =>
      ctx.db
        .query("routines")
        .withIndex("by_user_name", (q) => q.eq("userId", userId).eq("name", name))
        .first();
    const existing = await named(fields.name);
    const old = replaces && replaces !== fields.name ? await named(replaces) : null;
    // A rename keeps the routine itself, so cards shown before it show the new name.
    if (old && !existing) {
      await ctx.db.replace(old._id, { ...fields, userId });
      return old._id;
    }
    if (old) await ctx.db.delete(old._id);
    if (existing) {
      await ctx.db.replace(existing._id, { ...fields, userId });
      return existing._id;
    }
    return await ctx.db.insert("routines", { ...fields, userId });
  },
});

/** A routine edited by hand, from its card in the chat (web App.tsx, iOS RoutineCardView). */
export const updateRoutine = mutation({
  args: { routineId: v.id("routines"), name: v.string(), items: v.array(vRoutineItem) },
  returns: v.null(),
  handler: async (ctx, { routineId, name, items }) => {
    const userId = await requireUserId(ctx);
    const r = await ctx.db.get(routineId);
    if (!r || r.userId !== userId) throw new ConvexError("That routine is gone.");
    const trimmed = name.trim();
    if (!trimmed) throw new ConvexError("Give it a name.");
    if (!items.length) throw new ConvexError("Add at least one step.");
    const clash = await ctx.db
      .query("routines")
      .withIndex("by_user_name", (q) => q.eq("userId", userId).eq("name", trimmed))
      .first();
    if (clash && clash._id !== routineId) throw new ConvexError(`You already have a routine called ${trimmed}.`);
    await ctx.db.patch(routineId, { name: trimmed, items: items.map((i) => ({ ...i, exercise: i.exercise.trim() })).filter((i) => i.exercise) });
    return null;
  },
});

/** The routines a message shows, as they are now; null for one deleted since. */
export async function routineCards(ctx: QueryCtx, ids: Id<"routines">[] | undefined, userId: Id<"users">) {
  if (!ids?.length) return undefined;
  return await Promise.all(
    ids.map(async (id) => {
      const r = await ctx.db.get(id);
      return r && r.userId === userId ? { _id: r._id, name: r.name, items: r.items } : { _id: id, deleted: true as const };
    }),
  );
}

/** The coach's showRoutines tool: by name, or all of them. */
export const toolFindRoutines = internalQuery({
  args: { userId: v.id("users"), names: v.optional(v.array(v.string())) },
  returns: v.array(v.object({ _id: v.id("routines"), name: v.string() })),
  handler: async (ctx, { userId, names }) => {
    const all = await routinesFor(ctx, userId);
    if (!names?.length) return all.map((r) => ({ _id: r._id, name: r.name }));
    const found = names.map((n) => {
      const l = n.toLowerCase();
      return all.find((r) => r.name.toLowerCase() === l) ?? all.find((r) => r.name.toLowerCase().includes(l));
    });
    return [...new Map(found.filter((r) => !!r).map((r) => [r!._id, { _id: r!._id, name: r!.name }])).values()];
  },
});

export function describeRoutine(r: Doc<"routines">) {
  const items = r.items.map((i) => {
    const bits = [i.exercise];
    if (i.sets) bits.push(`${i.sets} sets`);
    if (i.reps) bits.push(`${i.reps} reps`);
    if (i.weight) bits.push(`${i.weight}${i.weightUnit ?? ""}`);
    if (i.durationSec) bits.push(`${durationWords(i.durationSec)}${i.perSide ? " per side" : ""}`);
    else if (i.perSide) bits.push("per side");
    if (i.distance) bits.push(distanceWords(i.distance, i.distanceUnit));
    if (i.restSec) bits.push(`rest ${durationWords(i.restSec)}`);
    if (i.notes) bits.push(`(notes: ${i.notes})`);
    if (i.cues?.length) bits.push(`(cues: ${i.cues.join(" ")})`);
    return bits.join(" ");
  });
  return `${r.name}${r.focus ? ` (${r.focus})` : ""}: ${items.join("; ")}${r.notes ? ` (routine notes: ${r.notes})` : ""}`;
}
