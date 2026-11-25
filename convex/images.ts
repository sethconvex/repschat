// Pictures of exercises, so the user can see what they're meant to be doing.
//
// Libraries are indexed by name in `mediaIndex`. SOURCES lists the ones in use: today only
// free-exercise-db's start and end photos, which are public domain. Gym visual's GIFs were
// dropped because reuse needs Gym visual's permission; `dropSource` removed them. The first time anyone needs an exercise, full-text search finds the
// closest names, a small model picks the one that's the same exercise (or none), and its files
// are copied into storage. If neither library has it, a picture is generated. Either way the
// result is saved per exercise and shared by every user.

import { v } from "convex/values";
import { generateImage, generateText } from "ai";
import { convexGateway } from "@convex-dev/ai-sdk-provider";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { allExercises } from "./library";
import { DOLLAR, meterCost } from "./budget";
import { ConvexError } from "convex/values";

const IMAGE_MODEL = process.env.COACH_IMAGE_MODEL ?? "openai/gpt-image-1";
// Done once per exercise and shared, so it can use the main model: the small one picked
// "barbell glute bridge" for a glute bridge.
const PICK_MODEL = process.env.COACH_MODEL ?? "anthropic/claude-sonnet-5.5";
/** In order of preference. */
const SOURCES = ["free-exercise-db"];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const keyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");
export type Picture = { urls: string[]; credit: string | null } | null;
type Found = {
  key: string;
  name: string;
  howTo: string | null;
  complaints: string[];
  saved: Picture;
};
type Candidate = {
  source: string;
  name: string;
  files: string[];
  credit: string | null;
};
export const vPicture = v.union(
  v.null(),
  v.object({
    urls: v.array(v.string()),
    credit: v.union(v.string(), v.null()),
  }),
);

/** The library entry `name` means, and the saved picture row for it. */
async function findRow(ctx: QueryCtx, userId: Id<"users">, name: string) {
  // Only the library entry with this exact name or alias: a loose match would show "Plank"
  // for "High plank", and a variation looks different.
  const n = squash(name);
  const ex = (await allExercises(ctx, userId)).find((e) =>
    [e.name, ...e.aliases].some((a) => squash(a) === n),
  );
  const key = keyOf(ex?.name ?? name);
  const row = await ctx.db
    .query("exerciseImages")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  return { key, name: ex?.name ?? name.trim(), howTo: ex?.howTo ?? null, row };
}

async function urlsOf(ctx: QueryCtx, row: Doc<"exerciseImages">) {
  return (await Promise.all(row.files.map((f) => ctx.storage.getUrl(f)))).filter((u): u is string => !!u);
}

export const lookup = internalQuery({
  args: { userId: v.id("users"), name: v.string() },
  returns: v.object({
    key: v.string(),
    name: v.string(),
    howTo: v.union(v.string(), v.null()),
    complaints: v.array(v.string()),
    saved: vPicture,
  }),
  handler: async (ctx, { userId, name }) => {
    const { key, name: found, howTo, row } = await findRow(ctx, userId, name);
    return {
      key,
      name: found,
      howTo,
      complaints: row?.complaints ?? [],
      saved: row && !expiredNone(row) ? { urls: await urlsOf(ctx, row), credit: row.credit ?? null } : null,
    };
  },
});

/**
 * The picture as it is now, for the signed-in page (web/src/App.tsx, ExercisePicture), which
 * subscribes so a redraw (`fixPicture`) replaces it on screen. `made`: false until the first
 * `forExercise` call has looked for one. `fixing`: a redraw is under way.
 */
export const current = query({
  args: { name: v.string() },
  returns: v.object({ picture: vPicture, made: v.boolean(), fixing: v.boolean() }),
  handler: async (ctx, { name }) => {
    const userId = (await getAuthUserId(ctx)) as Id<"users"> | null;
    if (!userId) return { picture: null, made: true, fixing: false };
    const { row } = await findRow(ctx, userId, name);
    if (!row || expiredNone(row)) return { picture: null, made: false, fixing: false };
    const urls = await urlsOf(ctx, row);
    return { picture: urls.length ? { urls, credit: row.credit ?? null } : null, made: true, fixing: !!row.fixing && row.fixing > Date.now() - FIX_MS };
  },
});

export const candidates = internalQuery({
  args: { name: v.string() },
  returns: v.array(
    v.object({
      source: v.string(),
      name: v.string(),
      files: v.array(v.string()),
      credit: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, { name }) => {
    const out = [];
    for (const source of SOURCES) {
      const rows = await ctx.db
        .query("mediaIndex")
        .withSearchIndex("search_name", (q) =>
          q.search("name", name).eq("source", source),
        )
        .take(8);
      out.push(
        ...rows.map((r) => ({
          source,
          name: r.name,
          files: r.files,
          credit: r.credit ?? null,
        })),
      );
    }
    return out;
  },
});

/** Keeps the first result saved for a key; files from a second one made at the same time are dropped. */
/**
 * "No picture passed the check" is saved so it isn't remade on every request, but only for a
 * day: the drawing and the check vary from try to try, and a verdict kept forever leaves an
 * exercise blank for good (threaded needle was).
 */
const NONE_FOR_MS = 24 * 3600_000;
function expiredNone(row: { files: unknown[]; _creationTime: number }) {
  return row.files.length === 0 && row._creationTime < Date.now() - NONE_FOR_MS;
}

export const save = internalMutation({
  args: {
    key: v.string(),
    files: v.array(v.id("_storage")),
    source: v.string(),
    credit: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("exerciseImages")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();
    // A row already there wins (two requests raced), unless it's an expired "no picture".
    if (row && !expiredNone(row)) for (const f of args.files) await ctx.storage.delete(f);
    else {
      // Deleted and inserted rather than replaced: the expiry reads the creation time.
      if (row) await ctx.db.delete(row._id);
      await ctx.db.insert("exerciseImages", { ...args, ...(row?.complaints ? { complaints: row.complaints } : {}) });
    }
    return null;
  },
});

/** Removes one library: every picture saved from it, so those exercises are looked up again,
 * then its index rows, a page at a time. Run until it returns 0:
 * `npx convex run images:dropSource '{"source":"gymvisual"}'`. */
export const dropSource = internalMutation({
  args: { source: v.string() },
  returns: v.number(),
  handler: async (ctx, { source }) => {
    let n = 0;
    for (const row of await ctx.db.query("exerciseImages").collect()) {
      if (row.source !== source) continue;
      for (const f of row.files) await ctx.storage.delete(f);
      await ctx.db.delete(row._id);
      n++;
    }
    for (const row of await ctx.db
      .query("mediaIndex")
      .filter((q) => q.eq(q.field("source"), source))
      .take(500)) {
      await ctx.db.delete(row._id);
      n++;
    }
    return n;
  },
});

/** Loads one library's index; run from scripts/import-media.mjs. */
export const importMedia = internalMutation({
  args: {
    rows: v.array(
      v.object({
        source: v.string(),
        name: v.string(),
        files: v.array(v.string()),
        credit: v.optional(v.string()),
      }),
    ),
  },
  returns: v.number(),
  handler: async (ctx, { rows }) => {
    for (const r of rows) await ctx.db.insert("mediaIndex", r);
    return rows.length;
  },
});

/** What an exercise looks like: one or more frames to show, and the credit to show with them. */
export const forExercise = action({
  args: { name: v.string() },
  returns: vPicture,
  handler: async (ctx, { name }): Promise<Picture> =>
    pictureFor(
      ctx,
      await ctx.runQuery(internal.training.currentUserId, {}),
      name,
    ),
});

/** From the CLI: `npx convex run images:check '{"userId":"...","name":"plank"}'`. */
export const check = internalAction({
  args: { userId: v.id("users"), name: v.string() },
  returns: vPicture,
  handler: async (ctx, { userId, name }): Promise<Picture> =>
    pictureFor(ctx, userId, name),
});

export async function pictureFor(
  ctx: ActionCtx,
  userId: Id<"users">,
  name: string,
): Promise<Picture> {
  const ex: Found = await ctx.runQuery(internal.images.lookup, {
    userId,
    name,
  });
  if (ex.saved) return ex.saved.urls.length ? ex.saved : null;

  const keep = async (imgs: Img[], source: string, credit?: string | null) => {
    const files: Id<"_storage">[] = [];
    for (const i of imgs)
      files.push(
        await ctx.storage.store(
          new Blob([i.bytes as BlobPart], { type: i.type }),
        ),
      );
    await ctx.runMutation(internal.images.save, {
      key: ex.key,
      files,
      source,
      ...(credit ? { credit } : {}),
    });
  };

  try {
    const found: Candidate[] = await ctx.runQuery(internal.images.candidates, {
      name: ex.name,
    });
    // The same name is the same exercise; a model decides only between different names.
    const exact = found.findIndex((f) => squash(f.name) === squash(ex.name));
    const pick =
      exact >= 0
        ? exact
        : found.length
          ? await pickSame(
              ex.name,
              found.map((f) => f.name),
            )
          : null;
    const chosen = pick === null ? null : found[pick];
    // Names can mislead ("Plank" is a forearm plank, not a high plank), so a picture is kept
    // only after a model has looked at it and agrees it shows the exercise.
    const libraryPics = chosen ? await download(chosen.files) : null;
    if (chosen && libraryPics && (await wrongWith(ex.name, libraryPics)) === null) {
      await keep(libraryPics, chosen.source, chosen.credit);
    } else {
      const drawn = await draw(ex.name, ex.howTo, ex.complaints);
      // Nothing that passes: save that, so it isn't remade on every request.
      if (drawn) await keep([drawn], "generated");
      else
        await ctx.runMutation(internal.images.save, {
          key: ex.key,
          files: [],
          source: "none",
        });
    }
  } catch (e) {
    console.warn(`no picture for ${ex.name}`, e);
    return null;
  }
  const after: Found = await ctx.runQuery(internal.images.lookup, {
    userId,
    name,
  });
  return after.saved?.urls.length ? after.saved : null;
}

type Img = { bytes: Uint8Array; type: string };

async function download(urls: string[]): Promise<Img[]> {
  return await Promise.all(
    urls.map(async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      const type = url.endsWith(".gif")
        ? "image/gif"
        : url.endsWith(".jpg")
          ? "image/jpeg"
          : (r.headers.get("content-type") ?? "image/png");
      return { bytes: new Uint8Array(await r.arrayBuffer()), type };
    }),
  );
}

/**
 * Whether the pictures (one image, or frames of the movement) show `name` as it's normally done:
 * null when they do, otherwise what's wrong, which the next drawing is told to fix.
 */
async function wrongWith(name: string, imgs: Img[], complaints: string[] = []): Promise<string | null> {
  const { text } = await generateText({
    model: convexGateway(PICK_MODEL),
    messages: [
      {
        role: "user",
        content: [
          ...imgs.map((i) => ({
            type: "image" as const,
            image: i.bytes,
            mediaType: i.type,
          })),
          {
            type: "text" as const,
            text:
              `Someone about to do "${name}" will see ${imgs.length > 1 ? "these frames" : "this picture"} to know what to do. Does it show that exercise, and not a different variation of it? A single picture of a movement that goes between positions can only show one of them, and that's fine.` +
              (complaints.length ? ` People said earlier pictures of it were wrong: ${complaints.map((c) => `"${c}"`).join("; ")}. A picture with any of those problems is wrong too.` : "") +
              ` Answer "yes", or "no" and in one sentence what's wrong with it.`,
          },
        ],
      },
    ],
  });
  return /^\W*yes/i.test(text) ? null : text.replace(/^\W*no\W*/i, "").trim() || "it doesn't show the exercise";
}

/** Which of `options` is the same exercise as `name` (a variation with other equipment isn't), or null. */
async function pickSame(
  name: string,
  options: string[],
): Promise<number | null> {
  const { text } = await generateText({
    model: convexGateway(PICK_MODEL),
    prompt:
      `Exercise: "${name}".\nWhich of these is the same exercise, done the same way? A variation with different equipment, ` +
      `a different stance or an added movement is not the same.\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}\n` +
      "If several are the same, answer the first. Answer with only the number, or 0 if none is the same.",
  });
  const n = parseInt(text.match(/\d+/)?.[0] ?? "", 10);
  return n >= 1 && n <= options.length ? n - 1 : null;
}

/** Drop an exercise's saved picture so the next request matches or makes it again. */
export const forget = internalMutation({
  args: { name: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { name }) => {
    const row = await ctx.db
      .query("exerciseImages")
      .withIndex("by_key", (q) => q.eq("key", keyOf(name)))
      .unique();
    if (!row) return false;
    for (const f of row.files) await ctx.storage.delete(f);
    await ctx.db.delete(row._id);
    return true;
  },
});

/**
 * A drawing of `name` that the checker (`wrongWith`) agrees shows it, or null after three tries.
 * `complaints`: what users said was wrong with earlier pictures; the drawing and the check both
 * get them. Each rejected try tells the next what was wrong.
 */
async function draw(name: string, howTo: string | null, complaints: string[]): Promise<Img | null> {
  let wrong: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { image } = await generateImage({
      model: convexGateway.imageModel(IMAGE_MODEL),
      prompt:
        `A clear instructional illustration of one person doing "${name}" at the key position of the movement, seen from whichever angle shows that position most clearly. ` +
        (howTo ? `How it's done: ${howTo} ` : "") +
        (complaints.length ? `People said earlier pictures were wrong: ${complaints.map((c) => `"${c}"`).join("; ")}. Don't repeat those mistakes. ` : "") +
        (wrong ? `An earlier drawing was rejected: ${wrong} Fix that. ` : "") +
        "Flat, minimal style: a light grey figure with soft orange accents on a plain near-black background. Correct form, whole body in frame, no text or labels; one simple orange arrow only if the exercise is a movement the still pose can't show.",
      size: "1024x1024",
    });
    const img = { bytes: image.uint8Array, type: image.mediaType ?? "image/png" };
    wrong = await wrongWith(name, [img], complaints);
    if (wrong === null) return img;
    console.log(`drawing of ${name} rejected: ${wrong}`);
  }
  return null;
}

// A list-price guess: the gateway's image endpoint returns no cost. Three drawings and checks at most.
const REDRAW_NANOS = (15 * DOLLAR) / 100;
const CHECK_NANOS = DOLLAR / 100;

// A redraw that hasn't finished in this long has died; another may start.
const FIX_MS = 5 * 60_000;

/**
 * The coach's fixPicture tool (convex/turns.ts, WRITES): the user says an exercise's picture is
 * wrong. Keeps what they said and starts `redraw`, which replaces the picture for everyone once a
 * new drawing passes the check, and the subscribed pages (`current`) show it. Returns the line
 * for the model.
 */
export async function fixPicture(ctx: MutationCtx, userId: Id<"users">, exercise: string, problem: string): Promise<string> {
  const { key, name, row } = await findRow(ctx, userId, exercise);
  if (row?.fixing && row.fixing > Date.now() - FIX_MS) return `A new picture of ${name} is already being drawn. It shows on their screen when it's done.`;
  // No problem given (the editor's Redraw with the box left empty): just another drawing.
  const complaint = problem.trim().slice(0, 300);
  const complaints = [...(row?.complaints ?? []), ...(complaint ? [complaint] : [])].slice(-5);
  if (row) await ctx.db.patch(row._id, { fixing: Date.now(), complaints });
  else await ctx.db.insert("exerciseImages", { key, files: [], source: "none", complaints, fixing: Date.now() });
  await ctx.scheduler.runAfter(0, internal.images.redraw, { userId, name });
  return `Drawing a new picture of ${name} that fixes that. It replaces the old one on their screen in about half a minute.`;
}

export const redraw = internalAction({
  args: { userId: v.id("users"), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, name }) => {
    const ex: Found = await ctx.runQuery(internal.images.lookup, { userId, name });
    let drawn: Img | null = null;
    try {
      // Charged to the user who asked: up to three drawings and their checks.
      drawn = await meterCost(ctx, { userId, model: IMAGE_MODEL, action: "picture redraw", what: ex.name, costNanos: REDRAW_NANOS }, () => draw(ex.name, ex.howTo, ex.complaints));
    } catch (e) {
      console.warn(`redraw of ${ex.name} failed`, e);
    }
    const file = drawn ? await ctx.storage.store(new Blob([drawn.bytes as BlobPart], { type: drawn.type })) : null;
    await ctx.runMutation(internal.images.redrawn, { key: ex.key, ...(file ? { file } : {}) });
    return null;
  },
});

/** A redraw ended: the new drawing replaces the old files, or, with none, the old picture stays. */
export const redrawn = internalMutation({
  args: { key: v.string(), file: v.optional(v.id("_storage")) },
  returns: v.null(),
  handler: async (ctx, { key, file }) => {
    const row = await ctx.db.query("exerciseImages").withIndex("by_key", (q) => q.eq("key", key)).unique();
    if (!row) {
      if (file) await ctx.storage.delete(file);
      return null;
    }
    if (!file) {
      await ctx.db.patch(row._id, { fixing: undefined });
      return null;
    }
    for (const f of row.files) await ctx.storage.delete(f);
    await ctx.db.patch(row._id, { files: [file], source: "generated", credit: undefined, fixing: undefined });
    return null;
  },
});

async function signedIn(ctx: QueryCtx): Promise<Id<"users">> {
  const userId = (await getAuthUserId(ctx)) as Id<"users"> | null;
  if (!userId) throw new ConvexError("Not signed in");
  return userId;
}

/** The routine editor's Redraw button (web/src/RoutineCard.tsx): the same as asking the coach (`fixPicture`). */
export const redrawPicture = mutation({
  args: { name: v.string(), problem: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { name, problem }) => fixPicture(ctx, await signedIn(ctx), name, problem ?? ""),
});

/** Where the editor's Upload button sends the user's own picture, before `usePicture` checks it. */
export const pictureUploadUrl = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    await signedIn(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/**
 * The user's own picture of an exercise, uploaded from the routine editor. It replaces the shared
 * picture only if the same check that library and generated pictures pass (`wrongWith`) agrees
 * it shows the exercise; otherwise it's deleted and the reason comes back for the editor to show.
 */
export const usePicture = action({
  args: { name: v.string(), file: v.id("_storage") },
  returns: v.object({ ok: v.boolean(), wrong: v.optional(v.string()) }),
  handler: async (ctx, { name, file }): Promise<{ ok: boolean; wrong?: string }> => {
    const userId: Id<"users"> = await ctx.runQuery(internal.training.currentUserId, {});
    const blob = await ctx.storage.get(file);
    const bad = !blob || !blob.type.startsWith("image/") || blob.size > 5_000_000;
    if (bad) {
      await ctx.storage.delete(file);
      return { ok: false, wrong: "That isn't a picture under 5 MB." };
    }
    const ex: Found = await ctx.runQuery(internal.images.lookup, { userId, name });
    const img = { bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type };
    const wrong = await meterCost(ctx, { userId, model: PICK_MODEL, action: "picture check", what: ex.name, costNanos: CHECK_NANOS }, () => wrongWith(ex.name, [img], ex.complaints)).catch(async (e) => {
      await ctx.storage.delete(file); // over their daily budget, or the check failed
      throw e;
    });
    if (wrong !== null) {
      await ctx.storage.delete(file);
      return { ok: false, wrong };
    }
    await ctx.runMutation(internal.images.uploaded, { key: ex.key, file });
    return { ok: true };
  },
});

export const uploaded = internalMutation({
  args: { key: v.string(), file: v.id("_storage") },
  returns: v.null(),
  handler: async (ctx, { key, file }) => {
    const row = await ctx.db.query("exerciseImages").withIndex("by_key", (q) => q.eq("key", key)).unique();
    if (!row) {
      await ctx.db.insert("exerciseImages", { key, files: [file], source: "upload" });
      return null;
    }
    for (const f of row.files) if (f !== file) await ctx.storage.delete(f);
    await ctx.db.patch(row._id, { files: [file], source: "upload", credit: undefined, fixing: undefined });
    return null;
  },
});
