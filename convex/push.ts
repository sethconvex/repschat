// APNs device tokens. The app registers its token after sign-in; pushSend.ts sends to it.

import { v } from "convex/values";
import { internalMutation, internalQuery, mutation } from "./_generated/server";
import { requireUserId } from "./users";

export const register = mutation({
  args: { token: v.string(), env: v.union(v.literal("sandbox"), v.literal("production")), bundleId: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, env, bundleId }) => {
    const userId = await requireUserId(ctx);
    if (!/^[0-9a-f]{32,200}$/.test(token) || bundleId.length > 100) throw new Error("bad push token");
    const cur = await ctx.db.query("pushTokens").withIndex("by_token", (q) => q.eq("token", token)).unique();
    if (cur) await ctx.db.patch(cur._id, { userId, env, bundleId });
    else await ctx.db.insert("pushTokens", { userId, token, env, bundleId });
    return null;
  },
});

export const tokensFor = internalQuery({
  args: { userId: v.id("users") },
  returns: v.array(v.object({ token: v.string(), env: v.union(v.literal("sandbox"), v.literal("production")), bundleId: v.string() })),
  handler: async (ctx, { userId }) =>
    (await ctx.db.query("pushTokens").withIndex("by_user", (q) => q.eq("userId", userId)).take(20)).map(
      ({ token, env, bundleId }) => ({ token, env, bundleId }),
    ),
});

/** APNs said the token is dead (app deleted, notifications reset). */
export const drop = internalMutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    const cur = await ctx.db.query("pushTokens").withIndex("by_token", (q) => q.eq("token", token)).unique();
    if (cur) await ctx.db.delete(cur._id);
    return null;
  },
});

export const cachedAuth = internalQuery({
  args: {},
  returns: v.union(v.null(), v.object({ jwt: v.string(), issuedAt: v.number() })),
  handler: async (ctx) => {
    const a = await ctx.db.query("apnsAuth").first();
    return a ? { jwt: a.jwt, issuedAt: a.issuedAt } : null;
  },
});

export const saveAuth = internalMutation({
  args: { jwt: v.string(), issuedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, a) => {
    const cur = await ctx.db.query("apnsAuth").first();
    if (cur) await ctx.db.patch(cur._id, a);
    else await ctx.db.insert("apnsAuth", a);
    return null;
  },
});
