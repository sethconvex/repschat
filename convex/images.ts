// Pictures of exercises, so the user can see what they're meant to be doing.
//
// Two libraries are indexed by name in `mediaIndex`: Gym visual's animated GIFs (from the
// hasaneyldrm/exercises-dataset repo, 180x180, shown with their credit) and free-exercise-db's
// start and end photos. The first time anyone needs an exercise, full-text search finds the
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
import { allExercises, matchExercise } from "./library";

const IMAGE_MODEL = process.env.COACH_IMAGE_MODEL ?? "openai/gpt-image-1";
const PICK_MODEL = process.env.COACH_FAST_MODEL ?? "anthropic/claude-haiku-4.5";
/** In order of preference. */
const SOURCES = ["gymvisual", "free-exercise-db"];

const keyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");
type Picture = { urls: string[]; credit: string | null } | null;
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
const vPicture = v.union(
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
    const ex = matchExercise(await allExercises(ctx, userId), name);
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
      saved: row ? { urls, credit: row.credit ?? null } : null,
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
    if (row) for (const f of args.files) await ctx.storage.delete(f);
    else await ctx.db.insert("exerciseImages", args);
    return null;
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

async function pictureFor(
  ctx: ActionCtx,
  userId: Id<"users">,
  name: string,
): Promise<Picture> {
  const ex: Found = await ctx.runQuery(internal.images.lookup, {
    userId,
    name,
  });
  if (ex.saved) return ex.saved.urls.length ? ex.saved : null;

  const store = async (urls: string[]) => {
    const files: Id<"_storage">[] = [];
    for (const url of urls) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      const type = url.endsWith(".gif")
        ? "image/gif"
        : url.endsWith(".jpg")
          ? "image/jpeg"
          : (r.headers.get("content-type") ?? "image/png");
      files.push(
        await ctx.storage.store(new Blob([await r.arrayBuffer()], { type })),
      );
    }
    return files;
  };

  try {
    const found: Candidate[] = await ctx.runQuery(internal.images.candidates, {
      name: ex.name,
    });
    const pick = found.length
      ? await pickSame(
          ex.name,
          found.map((f) => f.name),
        )
      : null;
    const chosen = pick === null ? null : found[pick];
    if (chosen) {
      await ctx.runMutation(internal.images.save, {
        key: ex.key,
        files: await store(chosen.files),
        source: chosen.source,
        ...(chosen.credit ? { credit: chosen.credit } : {}),
      });
    } else {
      const { image } = await generateImage({
        model: convexGateway.imageModel(IMAGE_MODEL),
        prompt:
          `A clear instructional illustration of one person doing "${ex.name}", shown from the side at the key position of the movement. ` +
          (ex.howTo ? `How it's done: ${ex.howTo} ` : "") +
          "Flat, minimal style: a light grey figure with soft orange accents on a plain near-black background. Correct form, whole body in frame, no text, no labels, no arrows.",
        size: "1024x1024",
      });
      const file = await ctx.storage.store(
        new Blob([image.uint8Array as BlobPart], { type: image.mediaType }),
      );
      await ctx.runMutation(internal.images.save, {
        key: ex.key,
        files: [file],
        source: "generated",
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
  const n = parseInt(text.trim(), 10);
  return n >= 1 && n <= options.length ? n - 1 : null;
}
