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

/** Whether `id` is one of VOICES: coach.ts puts a voice id in a request path, so only these. */
export const isVoice = (id: string) => VOICES.some((x) => x.id === id);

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

/** Said the moment the user stops talking, while the reply is made (router.ts askFinished): Jev picks one
 * that fits what they said. Each is a cue clip in the coach's voice. */
export const INTERJECTIONS: Record<string, string> = {
  "Okay.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "On it.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Sure thing.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "You got it.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Alright.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Sure.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Okay, one sec.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Let me set that up.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Coming right up.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Can do.": "When they told the coach to do something in the app now: log a set, start, stop or change a timer or routine, show a picture. A question is not this, even one phrased as a request.",
  "Hmm, let me see.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Good question.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Let me think.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Hmm.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Let's see.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Ooh, good one.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Let me check.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Okay, let me look.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Hmm, let me think about that.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "Fair question.": "When they asked a question or for advice: how, what, why, whether, how long, how many, is it okay, tell me about.",
  "I hear you.": "When they said they're tired, sore, frustrated or discouraged.",
  "Yeah, I get it.": "When they said they're tired, sore, frustrated or discouraged.",
  "Totally fair.": "When they said they're tired, sore, frustrated or discouraged.",
  "Oof.": "When they said they're tired, sore, frustrated or discouraged.",
  "That makes sense.": "When they said they're tired, sore, frustrated or discouraged.",
  "I hear that.": "When they said they're tired, sore, frustrated or discouraged.",
  "Ah, okay.": "When they said they're tired, sore, frustrated or discouraged.",
  "Nice!": "When they said they're proud, happy or did something well.",
  "Love that.": "When they said they're proud, happy or did something well.",
  "Nice work.": "When they said they're proud, happy or did something well.",
  "Good stuff.": "When they said they're proud, happy or did something well.",
  "Love it.": "When they said they're proud, happy or did something well.",
  "Oh nice.": "When they said they're proud, happy or did something well.",
  "Got it.": "When they told the coach something (a fact, a plan, an update).",
  "Mm-hmm.": "When they told the coach something (a fact, a plan, an update).",
  "Right.": "When they told the coach something (a fact, a plan, an update).",
  "Gotcha.": "When they told the coach something (a fact, a plan, an update).",
  "Okay, cool.": "When they told the coach something (a fact, a plan, an update).",
  "Noted.": "When they told the coach something (a fact, a plan, an update).",
  "Makes sense.": "When they told the coach something (a fact, a plan, an update).",
  "Ah.": "When they told the coach something (a fact, a plan, an update).",
  "Yep.": "When they told the coach something (a fact, a plan, an update).",
  "Understood.": "When they told the coach something (a fact, a plan, an update).",
  "Okay, noted.": "When they told the coach something (a fact, a plan, an update).",
  "Okay, okay.": "When they told the coach something (a fact, a plan, an update).",
  "Alright, alright.": "When they told the coach something (a fact, a plan, an update).",
  "Interesting.": "When they told the coach something (a fact, a plan, an update).",
  "Huh.": "When they told the coach something (a fact, a plan, an update).",
  "Right, okay.": "When they told the coach something (a fact, a plan, an update).",
  "Okay, so.": "When they told the coach something (a fact, a plan, an update).",
};

/** The app's spoken ask for a camera picture; the phone shows the Allow card with it. */
export const LOOK_ASK = "Say yes or tap Allow, and I'll take a look.";

export const CUES = [LIMIT_REPLY, LIMIT_AGAIN, "Ten seconds.", "Five.", "Four.", "Three.", "Two.", "One.", "Time!", "Rest's over. Let's go.", "Starting.", "Switch sides.",
  // The phone-on-back sensor's form calls (ios/Coach/BackSensor.swift).
  "Hips up.", "Lower your hips a little.", "That's it, hold that line.",
  // Said by the app when the coach asks to look at a camera picture (device.ts, askToLook).
  LOOK_ASK,
  // Said the moment the user stops talking, while the reply is made (INTERJECTIONS below).
  ...Object.keys(INTERJECTIONS)];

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
