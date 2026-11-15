import { v } from "convex/values";
import { internalMutation, internalQuery, query } from "./_generated/server";

/** ElevenLabs voices the user can pick in Settings (ids from ElevenLabs' premade library). */
export const VOICES = [
  { id: "nPczCjzI2devNBz1zQrb", name: "Brian", style: "Deep, steady" },
  { id: "TX3LPaxmHKxFdv7VOQHJ", name: "Liam", style: "Energetic, young" },
  { id: "iP95p4xoKVk53GoZ742B", name: "Chris", style: "Casual, friendly" },
  { id: "cjVigY5qzO86Huf0OWal", name: "Eric", style: "Smooth, calm" },
  { id: "EXAVITQu4vr4xnSDxMaL", name: "Sarah", style: "Warm, confident" },
  { id: "cgSgspJ2msm6clMCkdW9", name: "Jessica", style: "Bright, upbeat" },
] as const;

export const list = query({
  args: {},
  returns: v.array(v.object({ id: v.string(), name: v.string(), style: v.string() })),
  handler: async () => VOICES.map((x) => ({ ...x })),
});

/** The words the app speaks on its own during countdowns. */
/** Said when the day's AI budget is spent. Fixed text, so it's recorded once per voice like a cue. */
export const LIMIT_REPLY =
  "You've hit today's coaching limit, so I can't think this one through. Your timers and logged sets still work, and it resets tomorrow.";

/** The limit reply again, shorter, so nobody hears the whole speech twice in a row. */
export const LIMIT_AGAIN = "Still over today's limit. Your timers and sets still work.";

export const CUES = [LIMIT_REPLY, LIMIT_AGAIN, "Ten seconds.", "Five.", "Four.", "Three.", "Two.", "One.", "Time!", "Rest's over. Let's go.", "Starting.", "Switch sides.",
  // The phone-on-back sensor's form calls (ios/Coach/BackSensor.swift).
  "Hips up.", "Lower your hips a little.", "That's it, hold that line."] as const;

export const cachedCue = internalQuery({
  args: { voiceId: v.string(), text: v.string() },
  returns: v.union(v.null(), v.object({ url: v.string(), verified: v.union(v.boolean(), v.null()) })),
  handler: async (ctx, { voiceId, text }) => {
    const row = await ctx.db
      .query("cueClips")
      .withIndex("by_voice_text", (q) => q.eq("voiceId", voiceId).eq("text", text))
      .unique();
    const url = row && (await ctx.storage.getUrl(row.storageId));
    return url ? { url, verified: row.verified ?? null } : null;
  },
});

/** Save (or replace) a voice's clip for a cue. */
export const saveCue = internalMutation({
  args: { voiceId: v.string(), text: v.string(), storageId: v.id("_storage"), verified: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("cueClips")
      .withIndex("by_voice_text", (q) => q.eq("voiceId", args.voiceId).eq("text", args.text))
      .unique();
    if (!row) await ctx.db.insert("cueClips", args);
    else {
      if (row.storageId !== args.storageId) await ctx.storage.delete(row.storageId);
      await ctx.db.patch(row._id, { storageId: args.storageId, verified: args.verified });
    }
    return null;
  },
});

export const cueRow = internalQuery({
  args: { voiceId: v.string(), text: v.string() },
  returns: v.union(v.null(), v.id("_storage")),
  handler: async (ctx, { voiceId, text }) =>
    (
      await ctx.db
        .query("cueClips")
        .withIndex("by_voice_text", (q) => q.eq("voiceId", voiceId).eq("text", text))
        .unique()
    )?.storageId ?? null,
});
