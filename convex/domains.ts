import { internalAction, internalQuery } from "./_generated/server";
import { components } from "./_generated/api";
import { Cloudflare } from "@convex-marketplace/cloudflare";
import { v } from "convex/values";

// Internal only: a public function that buys domains would let anyone spend
// the team's money.
const cloudflare = new Cloudflare(components.cloudflare);
const destination = v.optional(v.union(v.literal("convexSite"), v.literal("convexCloud")));

export const search = internalAction({
  args: { query: v.string() },
  returns: v.any(),
  handler: (ctx, { query }) => cloudflare.search(ctx, query, 10),
});

export const check = internalAction({
  args: { domains: v.array(v.string()) },
  returns: v.any(),
  handler: (ctx, { domains }) => cloudflare.check(ctx, domains),
});

export const buy = internalAction({
  args: { domain: v.string() },
  returns: v.object({ domain: v.string(), state: v.string() }),
  handler: (ctx, { domain }) => cloudflare.register(ctx, { domain }),
});

export const sync = internalAction({ args: {}, returns: v.number(), handler: (ctx) => cloudflare.sync(ctx) });

export const status = internalQuery({
  args: { domain: v.string() },
  returns: v.any(),
  handler: (ctx, { domain }) => cloudflare.getDomain(ctx, domain),
});

export const records = internalAction({
  args: { domain: v.string() },
  returns: v.any(),
  handler: (ctx, { domain }) => cloudflare.listRecords(ctx, domain),
});

export const addRecord = internalAction({
  args: { domain: v.string(), type: v.string(), name: v.string(), content: v.string(), priority: v.optional(v.number()) },
  returns: v.any(),
  handler: (ctx, { domain, ...record }) => cloudflare.createRecord(ctx, domain, record),
});

export const attach = internalAction({
  args: { domain: v.string(), hostname: v.optional(v.string()), deploymentName: v.optional(v.string()), destination },
  returns: v.any(),
  handler: (ctx, { destination, ...args }) => cloudflare.attach(ctx, { ...args, destination: destination ?? "convexSite" }),
});
