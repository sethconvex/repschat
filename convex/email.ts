import { Resend } from "@convex-marketplace/resend";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";

// Gateway mode: no RESEND_API_KEY, billed to the Convex team. The sending domain (reps.chat)
// was added through this deployment; the gateway only lets that deployment send from it.
export const resend: Resend = new Resend(components.resend, { testMode: false });

export function siteUrl() {
  return process.env.SITE_URL ?? "https://reps.chat";
}

export function sender() {
  return `${process.env.SENDER_NAME ?? "Coach"} <${process.env.SENDER_EMAIL ?? "coach@reps.chat"}>`;
}

export function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// Sending-domain setup, run from the CLI (internal only).
export const createDomain = internalAction({
  args: { name: v.string() },
  returns: v.any(),
  handler: async (ctx, { name }) => await resend.createDomain(ctx, { name }),
});

export const verifyDomain = internalAction({
  args: { id: v.string() },
  returns: v.any(),
  handler: async (ctx, { id }) => await resend.verifyDomain(ctx, id),
});

export const getDomain = internalAction({
  args: { id: v.string() },
  returns: v.any(),
  handler: async (ctx, { id }) => await resend.getDomain(ctx, id),
});

export const listDomains = internalAction({
  args: {},
  returns: v.any(),
  handler: async (ctx) => await resend.listDomains(ctx),
});

export const webhookSecret = internalAction({
  args: {},
  returns: v.any(),
  handler: async (ctx) => await resend.webhookSecret(ctx),
});

/** Send a test email: `npx convex run email:sendTest '{"to":"delivered@resend.dev"}'`. */
export const sendTest = internalMutation({
  args: { to: v.string() },
  returns: v.string(),
  handler: async (ctx, { to }) =>
    await resend.sendEmail(ctx, {
      from: sender(),
      to,
      subject: "Coach test",
      text: "If you can read this, Coach can send email.",
    }),
});

export const emailStatus = internalQuery({
  args: { id: v.string() },
  returns: v.any(),
  handler: async (ctx, { id }) => await resend.status(ctx, id as any),
});
