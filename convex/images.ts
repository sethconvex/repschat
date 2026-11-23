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
  type ActionCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allExercises } from "./library";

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

export const lookup = internalQuery({
  args: { userId: v.id("users"), name: v.string() },
  returns: v.object({
    key: v.string(),
    name: v.string(),
    howTo: v.union(v.string(), v.null()),
    saved: v.union(
      v.null(),
      v.object({
        urls: v.array(v.string()),
        credit: v.union(v.string(), v.null()),
      }),
    ),
  }),
  handler: async (ctx, { userId, name }) => {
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
    const urls = row
      ? (await Promise.all(row.files.map((f) => ctx.storage.getUrl(f)))).filter(
          (u): u is string => !!u,
        )
      : [];
    return {
      key,
      name: ex?.name ?? name.trim(),
      howTo: ex?.howTo ?? null,
      saved: row && !expiredNone(row) ? { urls, credit: row.credit ?? null } : null,
    };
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
      await ctx.db.insert("exerciseImages", args);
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
      let drawn: Img | null = null;
      let wrong: string | null = null;
      for (let attempt = 0; attempt < 3 && !drawn; attempt++) {
        const { image } = await generateImage({
          model: convexGateway.imageModel(IMAGE_MODEL),
          prompt:
            `A clear instructional illustration of one person doing "${ex.name}" at the key position of the movement, seen from whichever angle shows that position most clearly. ` +
            (ex.howTo ? `How it's done: ${ex.howTo} ` : "") +
            (wrong ? `An earlier drawing was rejected: ${wrong} Fix that. ` : "") +
            "Flat, minimal style: a light grey figure with soft orange accents on a plain near-black background. Correct form, whole body in frame, no text or labels; one simple orange arrow only if the exercise is a movement the still pose can't show.",
          size: "1024x1024",
        });
        const img = {
          bytes: image.uint8Array,
          type: image.mediaType ?? "image/png",
        };
        wrong = await wrongWith(ex.name, [img]);
        if (wrong === null) drawn = img;
        else console.log(`drawing of ${ex.name} rejected: ${wrong}`);
      }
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
async function wrongWith(name: string, imgs: Img[]): Promise<string | null> {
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
            text: `Someone about to do "${name}" will see ${imgs.length > 1 ? "these frames" : "this picture"} to know what to do. Does it show that exercise, and not a different variation of it? Answer "yes", or "no" and in one sentence what's wrong with it.`,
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
