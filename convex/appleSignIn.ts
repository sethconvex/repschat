// Sign in with Apple from the iPhone app.
//
// The app asks Apple (ASAuthorizationAppleIDProvider) and gets an identity token: a JWT Apple
// signed, naming the person (`sub`), the app it was made for (`aud`, the bundle id) and the
// nonce the app chose. `verify` checks it against Apple's published keys and hands back a
// one-time ticket; auth.signInWithAppleTicket spends the ticket to sign in. No Services ID or
// private key: those are only for the web redirect flow.

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation } from "./_generated/server";

const ISSUER = "https://appleid.apple.com";
const AUDIENCES = (process.env.APPLE_AUDIENCES ?? "com.magicseth.repschat").split(",").map((s) => s.trim());
const TICKET_TTL_MS = 5 * 60_000;

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const json = (s: string) => JSON.parse(new TextDecoder().decode(b64url(s)));

async function sha256Hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

type Claims = { iss: string; aud: string; exp: number; sub: string; nonce?: string; email?: string; email_verified?: boolean | string };

/** The token's claims if Apple signed it for this app, it's unexpired, and it carries our nonce. */
async function verifyToken(token: string, nonce: string): Promise<Claims> {
  const [h, p, sig] = token.split(".");
  if (!h || !p || !sig) throw new ConvexError("Apple sign-in failed. Try again.");
  const header = json(h) as { kid: string; alg: string };
  if (header.alg !== "RS256") throw new ConvexError("Apple sign-in failed. Try again.");
  const { keys } = (await (await fetch(`${ISSUER}/auth/keys`)).json()) as { keys: Array<JsonWebKey & { kid: string }> };
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new ConvexError("Apple sign-in failed. Try again.");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(`${h}.${p}`));
  const c = json(p) as Claims;
  if (!ok || c.iss !== ISSUER || !AUDIENCES.includes(c.aud) || c.exp * 1000 < Date.now() || c.nonce !== (await sha256Hex(nonce))) {
    throw new ConvexError("Apple sign-in failed. Try again.");
  }
  return c;
}

/** Check the identity token; returns the ticket that signs in. */
export const verify = action({
  args: { identityToken: v.string(), nonce: v.string(), name: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, { identityToken, nonce, name }): Promise<string> => {
    const c = await verifyToken(identityToken, nonce);
    const ticket = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, "0")).join("");
    await ctx.runMutation(internal.appleSignIn.saveTicket, {
      ticketHash: await sha256Hex(ticket),
      sub: c.sub,
      ...(c.email ? { email: c.email.toLowerCase() } : {}),
      emailVerified: c.email_verified === true || c.email_verified === "true",
      ...(name?.trim() ? { name: name.trim().slice(0, 80) } : {}),
    });
    return ticket;
  },
});

export const saveTicket = internalMutation({
  args: { ticketHash: v.string(), sub: v.string(), email: v.optional(v.string()), emailVerified: v.boolean(), name: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("appleTickets", { ...args, expiresAt: Date.now() + TICKET_TTL_MS });
    return null;
  },
});

