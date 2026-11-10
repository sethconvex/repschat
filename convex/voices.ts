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
export const CUES = ["Ten seconds.", "Five.", "Four.", "Three.", "Two.", "One.", "Time!", "Rest's over. Let's go.", "Starting."] as const;

export const cachedCue = internalQuery({
  args: { voiceId: v.string(), text: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { voiceId, text }) => {
    const row = await ctx.db
      .query("cueClips")
      .withIndex("by_voice_text", (q) => q.eq("voiceId", voiceId).eq("text", text))
      .unique();
    return row ? await ctx.storage.getUrl(row.storageId) : null;
  },
});

export const saveCue = internalMutation({
  args: { voiceId: v.string(), text: v.string(), storageId: v.id("_storage") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("cueClips")
      .withIndex("by_voice_text", (q) => q.eq("voiceId", args.voiceId).eq("text", args.text))
      .unique();
    if (!row) await ctx.db.insert("cueClips", args);
    return null;
  },
});
