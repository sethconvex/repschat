import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { ai, setUserLimits, TURN_NANOS } from "./budget";

// A passkey sign-up makes a bare user; claimEmail then sets its address.
export const createUser = internalMutation({
  args: {
    provider: v.object({ name: v.literal("passkey"), accountId: v.string(), profile: v.object({}) }),
  },
  returns: v.id("users"),
  handler: async (ctx) => {
    const id = await ctx.db.insert("users", {});
    await setUserLimits(ctx, id);
    return id;
  },
});

// "Try it without an account" (auth.signInDemo): a fresh account each time, with the demo budget.
export const createDemoUser = internalMutation({
  args: {
    provider: v.object({ name: v.literal("demo"), accountId: v.string(), profile: v.object({}) }),
  },
  returns: v.id("users"),
  handler: async (ctx) => {
    const id = await ctx.db.insert("users", { demo: true });
    await setUserLimits(ctx, id, { demo: true });
    return id;
  },
});

// Signing in by email code: the account that owns the address, or a new one.
export const createEmailUser = internalMutation({
  args: {
    provider: v.object({
      name: v.literal("email"),
      accountId: v.string(),
      profile: v.object({ email: v.string(), userId: v.optional(v.id("users")) }),
    }),
  },
  returns: v.id("users"),
  handler: async (ctx, { provider: { profile } }) => {
    if (profile.userId) return profile.userId;
    const id = await ctx.db.insert("users", { email: profile.email, emailVerified: true });
    await setUserLimits(ctx, id);
    return id;
  },
});

// Sign in with Apple (auth.signInWithAppleTicket): the account that owns the verified address
// Apple gave, or a new one.
export const createAppleUser = internalMutation({
  args: {
    provider: v.object({
      name: v.literal("apple-native"),
      accountId: v.string(),
      profile: v.object({ email: v.optional(v.string()), emailVerified: v.boolean(), userId: v.optional(v.id("users")) }),
    }),
  },
  returns: v.id("users"),
  handler: async (ctx, { provider: { profile } }) => {
    if (profile.userId) return profile.userId;
    const id = await ctx.db.insert("users", profile.email ? { email: profile.email, emailVerified: profile.emailVerified } : {});
    await setUserLimits(ctx, id);
    return id;
  },
});

/** The account that proved it owns this address, if any. */
export async function verifiedUserByEmail(ctx: QueryCtx, email: string) {
  const rows = await ctx.db
    .query("users")
    .withIndex("by_email", (q) => q.eq("email", email))
    .take(10);
  return rows.find((u) => u.emailVerified) ?? null;
}

export async function requireUserId(ctx: QueryCtx) {
  const userId = await getAuthUserId(ctx);
  if (userId === null) throw new Error("Not signed in");
  return userId;
}

export const me = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      id: v.id("users"),
      email: v.union(v.string(), v.null()),
      voiceId: v.union(v.string(), v.null()),
      chaos: v.boolean(),
      demo: v.boolean(),
      // The AI budget refused one of their calls today (`outOfCreditToday`), or a demo account
      // has less than a coach turn's worth of today's credit left.
      outOfCredit: v.boolean(),
      textOnly: v.boolean(),
    }),
  ),
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) return null;
    const user = await ctx.db.get(userId);
    const demo = user?.demo ?? false;
    let outOfCredit = !!user && (await outOfCreditToday(ctx, user));
    if (demo && !outOfCredit) {
      const b = await ai.users.get(ctx, { userId });
      if (b?.dailySpendLimitNanos) outOfCredit = b.dailySpendLimitNanos - b.spendTodayNanos < TURN_NANOS;
    }
    return { id: userId, email: user?.email ?? null, voiceId: user?.voiceId ?? null, chaos: user?.chaos ?? false, demo, outOfCredit, textOnly: user?.textOnly ?? false };
  },
});

/** The signed-in user, for actions. */
export const currentId = internalQuery({ args: {}, returns: v.union(v.id("users"), v.null()), handler: async (ctx) => await getAuthUserId(ctx) });

/** A user for CLI tests of the coach. */
export const createTestUser = internalMutation({
  args: {},
  returns: v.id("users"),
  handler: async (ctx) => {
    const id = await ctx.db.insert("users", { email: "test@reps.chat" });
    await setUserLimits(ctx, id);
    return id;
  },
});

/** The user's chosen coach voice, or null for the default. */
export const voiceOf = internalQuery({
  args: { userId: v.id("users") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { userId }) => (await ctx.db.get(userId))?.voiceId ?? null,
});

/**
 * Whether the AI budget refused one of the user's calls today at their current daily limit
 * (budget.ts, meter, `markOutOfCredit`). A new day or a new limit (adding an email raises a
 * demo's) ends it.
 */
export async function outOfCreditToday(ctx: QueryCtx, user: Doc<"users">): Promise<boolean> {
  const mark = user.outOfCredit;
  if (!mark) return false;
  const b = await ai.users.get(ctx, { userId: user._id });
  return !!b && mark.day === b.dayStamp && mark.limitNanos === (b.dailySpendLimitNanos ?? 0);
}

/** The budget refused a call of theirs for its spend cap (budget.ts, meter). */
export const markOutOfCredit = internalMutation({
  args: { userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const b = await ai.users.get(ctx, { userId });
    if (!b) return null;
    await ctx.db.patch(userId, { outOfCredit: { day: b.dayStamp, limitNanos: b.dailySpendLimitNanos ?? 0 } });
    return null;
  },
});

/** Text only: the coach stops speaking (schema.ts, users.textOnly). */
export const setTextOnly = mutation({
  args: { on: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { on }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new ConvexError("Not signed in");
    await ctx.db.patch(userId, { textOnly: on });
    return null;
  },
});

/** Whether the user's coach speaks: their voice, or `textOnly` (http.ts, /speech and /talk). */
export const speechOf = internalQuery({
  args: { userId: v.id("users") },
  returns: v.object({ voice: v.union(v.string(), v.null()), textOnly: v.boolean() }),
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get(userId);
    return { voice: user?.voiceId ?? null, textOnly: user?.textOnly ?? false };
  },
});
