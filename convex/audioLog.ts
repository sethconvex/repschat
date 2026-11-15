// What the phone actually played, and when: speech, countdown cues, the start tone, and the mic
// opening and closing. The phone writes each event on the server's clock (ServerClock), so it
// lines up with the times the timer workflow planned (timerEvents.at) and the coach's messages.
// devtools:audioTimeline merges the three to show where sound and plan drift apart.

import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { requireUserId } from "./users";

const KEEP_MS = 2 * 24 * 3600_000;

const vEvent = v.object({
  at: v.number(),
  kind: v.string(),
  text: v.optional(v.string()),
  planned: v.optional(v.number()),
  ms: v.optional(v.number()),
  detail: v.optional(v.string()),
});

export const add = mutation({
  args: { events: v.array(vEvent) },
  returns: v.null(),
  handler: async (ctx, { events }) => {
    const userId = await requireUserId(ctx);
    for (const e of events.slice(0, 200)) await ctx.db.insert("audioLog", { userId, ...e, text: e.text?.slice(0, 300), detail: e.detail?.slice(0, 300) });
    // Keep two days.
    const old = await ctx.db
      .query("audioLog")
      .withIndex("by_user_at", (q) => q.eq("userId", userId).lt("at", Date.now() - KEEP_MS))
      .take(50);
    for (const r of old) await ctx.db.delete(r._id);
    return null;
  },
});
