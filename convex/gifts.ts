// A routine made for a friend: the user asks the coach for one ("make a morning movement for my
// friend Alex"), the coach saves it and makes a link, and the chat shows a button to send it.
// The friend opens /gift/<token> on the web, sees who it's from and the steps, and taps Start:
// that makes them a demo account (no sign-up), copies the routine in, and their coach says
// "Good morning Alex, your friend Seth made this little morning movement for you. Tell me
// "let's go" when you're ready." in the giver's coach voice, and runs it when they say so.
//
// The link shows only the two first names and the routine. It lasts 30 days.

import { getAuthUserId } from "@convex-dev/auth/server";
import { createThread } from "@convex-dev/agent";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { postAppLine } from "./appLines";
import { speakText } from "./coach";

const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SITE = process.env.SITE_URL ?? "https://reps.chat";

async function sha256(s: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The coach's shareRoutine tool: a link to one of the user's saved routines, for a friend. */
export const toolShareRoutine = internalMutation({
  args: {
    userId: v.id("users"),
    // The tool call the button belongs to (convex/inbox/tools.ts): the link is kept off the
    // model's log, and the chat shows the button under that call's reply.
    toolCallId: v.string(),
    routineName: v.string(),
    friendName: v.optional(v.string()),
    fromName: v.string(),
    called: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { userId, toolCallId, routineName, friendName, fromName, called }) => {
    const all = await ctx.db.query("routines").withIndex("by_user_name", (q) => q.eq("userId", userId)).collect();
    const n = routineName.toLowerCase();
    const routine = all.find((r) => r.name.toLowerCase() === n) ?? all.find((r) => r.name.toLowerCase().includes(n));
    if (!routine) return `Failed: no saved routine called ${routineName}. Save it first with saveRoutine.`;
    const token = newToken();
    await ctx.db.insert("gifts", {
      fromUserId: userId,
      fromName: fromName.trim(),
      ...(friendName?.trim() ? { toName: friendName.trim() } : {}),
      called: (called ?? routine.name).trim(),
      routine: { name: routine.name, ...(routine.focus ? { focus: routine.focus } : {}), items: routine.items },
      tokenHash: await sha256(token),
      expiresAt: Date.now() + LIFETIME_MS,
      opens: 0,
    });
    const url = `${SITE}/gift/${token}`;
    // The reply shows a button that opens the share sheet (convex/training.ts, saveReply).
    const label = friendName?.trim() ? `Send to ${friendName.trim()}` : "Send to a friend";
    await ctx.db.insert("callShares", { toolCallId, url, label });
    return `Made a link to ${routine.name}. A "${label}" button is under your reply; they send it themselves. Don't read the link out.`;
  },
});

async function findGift(ctx: QueryCtx, token: string): Promise<Doc<"gifts"> | null> {
  if (!/^[\w-]{20,64}$/.test(token)) return null;
  const hash = await sha256(token);
  const g = await ctx.db.query("gifts").withIndex("by_token", (q) => q.eq("tokenHash", hash)).first();
  return g && g.expiresAt > Date.now() ? g : null;
}

/** By the friend's own clock (the hour their browser sends). */
function greetingWord(hour?: number) {
  if (hour === undefined) return "Hi";
  return hour < 4 ? "Hi" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

export function greeting(g: Pick<Doc<"gifts">, "toName" | "fromName" | "called">, hour?: number) {
  const hello = g.toName ? `${greetingWord(hour)} ${g.toName},` : `${greetingWord(hour)}!`;
  const from = g.toName ? `your friend ${g.fromName}` : `Your friend ${g.fromName}`;
  return `${hello} ${from} made this little ${g.called.toLowerCase()} for you.`;
}

/** What the coach says when they arrive: the greeting, then it waits for them to start it. */
function welcome(g: Pick<Doc<"gifts">, "toName" | "fromName" | "called">, hour?: number) {
  return `${greeting(g, hour)} Tell me "let's go" when you're ready.`;
}

function stepText(it: Doc<"gifts">["routine"]["items"][number]) {
  const amount = it.durationSec
    ? `${it.durationSec >= 60 && it.durationSec % 60 === 0 ? `${it.durationSec / 60} min` : `${it.durationSec} s`}${it.perSide ? " per side" : ""}`
    : it.reps
      ? `${it.reps} reps${it.perSide ? " per side" : ""}`
      : "";
  const sets = it.sets && it.sets > 1 ? `${it.sets} × ` : "";
  return `${it.exercise}${amount ? ` · ${sets}${amount}` : ""}`;
}

/**
 * The link preview (iMessage, WhatsApp, Slack) for /gift/<token> (http.ts). Their crawlers
 * don't run the page's script, so the names go in the page's meta tags from the server.
 */
export const card = internalQuery({
  args: { token: v.string() },
  returns: v.union(v.null(), v.object({ title: v.string(), description: v.string() })),
  handler: async (ctx, { token }) => {
    const g = await findGift(ctx, token);
    if (!g) return null;
    const what = g.called.toLowerCase();
    const title = g.toName ? `${g.toName}, ${g.fromName} made you a ${what}` : `${g.fromName} made you a ${what}`;
    const names = [...new Set(g.routine.items.map((it) => it.exercise))];
    const list = names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : names.join(", ");
    return { title, description: `${list}. Your coach talks you through it out loud. No signup.` };
  },
});

/** What the friend's page shows before they start. Null for a wrong or expired link. */
export const preview = query({
  args: { token: v.string(), hour: v.optional(v.number()) },
  returns: v.union(
    v.null(),
    v.object({
      greeting: v.string(),
      toName: v.union(v.string(), v.null()),
      fromName: v.string(),
      steps: v.array(v.string()),
    }),
  ),
  handler: async (ctx, { token, hour }) => {
    const g = await findGift(ctx, token);
    if (!g) return null;
    return {
      greeting: greeting(g, hour),
      toName: g.toName ?? null,
      fromName: g.fromName,
      steps: g.routine.items.map(stepText),
    };
  },
});

/**
 * The friend tapped Start (signed in, a demo account if they had none): their account gets the
 * routine, their name, and the giver's coach voice, and the coach greets them and runs it.
 */
export const accept = mutation({
  args: { token: v.string(), hour: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { token, hour }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new ConvexError("Sign in first");
    const g = await findGift(ctx, token);
    if (!g) throw new ConvexError("This link has expired.");
    const user = (await ctx.db.get(userId))!;
    const giver = await ctx.db.get(g.fromUserId);
    await ctx.db.patch(g._id, { opens: g.opens + 1 });
    // Their copy, under the same name: opening the link twice replaces it rather than adding one.
    const old = await ctx.db.query("routines").withIndex("by_user_name", (q) => q.eq("userId", userId).eq("name", g.routine.name)).first();
    if (old) await ctx.db.delete(old._id);
    await ctx.db.insert("routines", { userId, ...g.routine });
    const facts = user.facts ?? [];
    const add = [...(g.toName ? [`Their name is ${g.toName}`] : []), `Their friend ${g.fromName} made them the routine "${g.routine.name}"`].filter((f) => !facts.includes(f));
    await ctx.db.patch(userId, {
      facts: [...facts, ...add],
      ...(!user.voiceId && giver?.voiceId ? { voiceId: giver.voiceId } : {}),
    });
    // The greeting goes in the coach's thread like anything else it says (convex/appLines.ts).
    if (!user.threadId) await ctx.db.patch(userId, { threadId: await createThread(ctx, components.agent, { userId, title: "Coach" }) });
    await ctx.scheduler.runAfter(0, internal.gifts.greet, { userId, giftId: g._id, text: welcome(g, hour) });
    return null;
  },
});

/** Record the greeting in the coach's voice and say it. They start the routine by saying so. */
export const greet = internalAction({
  args: { userId: v.id("users"), giftId: v.id("gifts"), text: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, giftId, text }) => {
    const voice = await ctx.runQuery(internal.users.voiceOf, { userId });
    const audioUrl = await speakText(ctx, text, voice, userId);
    await ctx.runMutation(internal.gifts.begin, { userId, giftId, text, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});

export const begin = internalMutation({
  args: { userId: v.id("users"), giftId: v.id("gifts"), text: v.string(), audioUrl: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { userId, giftId, text, audioUrl }) => {
    const g = await ctx.db.get(giftId);
    if (!g) return null;
    // In the thread like anything the coach says, so "let's go" reads as an answer to it and the
    // coach runs the routine (its runRoutine tool).
    await postAppLine(ctx, userId, { text, ...(audioUrl ? { audioUrl } : {}) });
    return null;
  },
});
