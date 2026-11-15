// Sign-in, the way ar2kit (Sticky Floats) does it:
//
// Type your email. If it has a passkey, Face ID signs you in. Otherwise a 6-digit code goes to
// the address (the email's button opens the app with the code filled in). A correct code gives
// a one-time ticket: an existing account spends it on signInWithEmailTicket; a new address
// spends it on a passkey sign-up (the passkey's username is the address) and then claimEmail.

import { ConvexError, v, type ObjectType, type PropertyValidators, type Validator } from "convex/values";
import type { RegisteredMutation } from "convex/server";
import { components, internal } from "./_generated/api";
import { mutation, query, type MutationCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { setupConvexAuth } from "@convex-dev/auth/server";
import { setupUsernamePasskey } from "@convex-dev/auth/methods/username-passkey/server";
import { esc, resend, sender, siteUrl } from "./email";
import { requireUserId, verifiedUserByEmail } from "./users";
import { setUserLimits } from "./budget";

const auth = setupConvexAuth({ component: components.auth });
export const { signOut, refreshSession, isAuthenticated } = auth;

// Passkeys are bound to the relying party ID for good: reps.chat. The iOS app is associated
// with it (webcredentials:reps.chat, served in http.ts), so native passkeys use this origin.
export const {
  startSignInWithUsernamePasskey,
  startAutofillSignInWithUsernamePasskey,
  finishSignUpWithUsernamePasskey,
  finishSignInWithUsernamePasskey,
  listPasskeys,
  renamePasskey,
  startAddPasskey,
  verifyAddPasskey,
  finishAddPasskey,
  startRemovePasskey,
  finishRemovePasskey,
} = setupUsernamePasskey(auth, {
  component: components.authPasskey,
  usernameComponent: components.authUsername,
  rpId: process.env.PASSKEY_RP_ID ?? "reps.chat",
  rpName: "Coach",
  origin: process.env.PASSKEY_ORIGIN ?? "https://reps.chat",
}).attachUserCallbacks({ createUser: internal.users.createUser });

// ---------- email codes ----------

type EmailProfile = { email: string; userId?: Id<"users"> };
type Tokens = { accessToken: string; refreshToken: string; refreshTokenExpiresAt: number; userId: string };
type AuthCtx<Profile> = MutationCtx & {
  convexAuth: {
    completeSignUp(a: { providerAccountId: string; profile: Profile }): Promise<Tokens>;
    completeSignIn(a: { providerAccountId: string; profile: Profile }): Promise<Tokens>;
    resolveUserId(providerAccountId: string): Promise<string | null>;
  };
};
type EmailAuthCtx = AuthCtx<EmailProfile>;
// bindProvider is how auth v2's own methods are built. The beta hides it from its types
// ("not public until the API for custom methods is stable"), hence the cast. Same as ar2kit.
const emailProvider = (
  auth as unknown as {
    bindProvider(o: { name: "email"; createUser: typeof internal.users.createEmailUser }): {
      authMutation<A extends PropertyValidators, R>(fn: {
        args: A;
        returns: Validator<R, "required", string>;
        handler: (ctx: EmailAuthCtx, args: ObjectType<A>) => Promise<R>;
      }): RegisteredMutation<"public", ObjectType<A>, Promise<R>>;
    };
  }
).bindProvider({ name: "email", createUser: internal.users.createEmailUser });

// ---------- demo accounts ----------
// "Try it without an account" on the homepage. Each sign-in makes a new account; the browser
// keeps its session, so a visitor comes back to the same one until they sign out. Adding an
// email later (claimEmail) turns it into a normal account with its workouts.

const demoProvider = (
  auth as unknown as {
    bindProvider(o: { name: "demo"; createUser: typeof internal.users.createDemoUser }): {
      authMutation<A extends PropertyValidators, R>(fn: {
        args: A;
        returns: Validator<R, "required", string>;
        handler: (ctx: AuthCtx<Record<string, never>>, args: ObjectType<A>) => Promise<R>;
      }): RegisteredMutation<"public", ObjectType<A>, Promise<R>>;
    };
  }
).bindProvider({ name: "demo", createUser: internal.users.createDemoUser });

// Every demo account can spend DEMO_LIMITS a day, so new ones are capped per hour.
const DEMO_ACCOUNTS_PER_HOUR = 60;

const vSignInComplete = v.object({
  status: v.literal("complete"),
  tokens: v.object({
    accessToken: v.string(),
    refreshToken: v.string(),
    refreshTokenExpiresAt: v.number(),
    userId: v.string(),
  }),
});

const CODE_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 30 * 60_000;

function normEmail(raw: string): string {
  const e = raw.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || e.length > 200) {
    throw new ConvexError("That email doesn't look right.");
  }
  return e;
}

async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** What typing an address leads to: its passkey, or a code by email. */
export const emailStep = query({
  args: { email: v.string() },
  returns: v.union(v.literal("passkey"), v.literal("code")),
  handler: async (ctx, { email }) => {
    let e: string;
    try {
      e = normEmail(email);
    } catch {
      return "code";
    }
    const id = await ctx.runQuery(components.authUsername.public.getUserIdByUsername, { username: e });
    return id ? "passkey" : "code";
  },
});

export const sendEmailCode = mutation({
  args: { email: v.string() },
  returns: v.null(),
  handler: async (ctx, { email }) => {
    const e = normEmail(email);
    const recent = await ctx.db
      .query("emailCodes")
      .withIndex("by_email", (q) => q.eq("email", e))
      .order("desc")
      .take(5);
    if (recent[0] && recent[0]._creationTime > Date.now() - 20_000) {
      throw new ConvexError("A code is on its way. Check your email.");
    }
    if (recent.length >= 5 && recent[4]._creationTime > Date.now() - 3600_000) {
      throw new ConvexError("Too many codes. Wait an hour.");
    }
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    await ctx.db.insert("emailCodes", {
      email: e,
      codeHash: await sha256(`${e}:${code}`),
      expiresAt: Date.now() + CODE_TTL_MS,
      attempts: 0,
    });
    // The code rides in the fragment, which never reaches a server. On the phone, reps.chat/signin
    // is a universal link that opens the app; anywhere else the page shows the code.
    const link = `${siteUrl()}/signin#c=${code}&e=${encodeURIComponent(e)}`;
    await resend.sendEmail(ctx, {
      from: sender(),
      to: e,
      subject: `${code} is your Coach code`,
      html:
        `<p><a href="${esc(link)}" style="display:inline-block;background:#ff6b35;color:#fff;font-weight:700;padding:12px 22px;border-radius:12px;text-decoration:none">Sign in to Coach</a></p>` +
        `<p>Or enter this code:</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p>` +
        `<p style="color:#888">It works for 10 minutes. If you didn't ask for it, ignore this email.</p>`,
      text: `Sign in to Coach: ${link}\n\nOr enter this code: ${code}. It works for 10 minutes.`,
    });
    return null;
  },
});

/**
 * Check a code. Returns a ticket and what it's for: "signin" when the address belongs to an
 * account, "passkey" when it's new. A passkey username that claims this address without owning
 * it is taken away, so the person who owns the address can use it.
 */
export const verifyEmailCode = mutation({
  args: { email: v.string(), code: v.string() },
  returns: v.union(
    v.object({ ok: v.literal(true), ticket: v.string(), next: v.union(v.literal("signin"), v.literal("passkey")) }),
    v.object({ ok: v.literal(false), error: v.string() }),
  ),
  handler: async (ctx, { email, code }) => {
    const e = normEmail(email);
    const row = await ctx.db
      .query("emailCodes")
      .withIndex("by_email", (q) => q.eq("email", e))
      .order("desc")
      .first();
    if (!row || row.ticketHash || row.expiresAt < Date.now()) {
      return { ok: false as const, error: "That code expired. Send a new one." };
    }
    if (row.attempts >= 5) return { ok: false as const, error: "Too many wrong tries. Send a new code." };
    if ((await sha256(`${e}:${code.replace(/\D/g, "")}`)) !== row.codeHash) {
      await ctx.db.patch(row._id, { attempts: row.attempts + 1 });
      return { ok: false as const, error: "That code isn't right. Check the latest email." };
    }
    const ticket = [...crypto.getRandomValues(new Uint8Array(24))]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    await ctx.db.patch(row._id, { ticketHash: await sha256(ticket), expiresAt: Date.now() + TICKET_TTL_MS });
    const owner = await verifiedUserByEmail(ctx, e);
    const holder = await ctx.runQuery(components.authUsername.public.getUserIdByUsername, { username: e });
    if (holder && holder !== owner?._id) {
      await ctx.runMutation(components.authUsername.public.deleteUsername, { userId: holder });
    }
    return { ok: true as const, ticket, next: owner ? ("signin" as const) : ("passkey" as const) };
  },
});

async function spendTicket(ctx: MutationCtx, email: string, ticket: string) {
  const e = normEmail(email);
  const row = await ctx.db
    .query("emailCodes")
    .withIndex("by_email", (q) => q.eq("email", e))
    .order("desc")
    .first();
  if (!row || row.used || !row.ticketHash || row.expiresAt < Date.now() || row.ticketHash !== (await sha256(ticket))) {
    throw new ConvexError("That sign-in expired. Start again.");
  }
  await ctx.db.patch(row._id, { used: true });
  return e;
}

/** Sign in with a ticket: the account that owns the address, or a new one without a passkey. */
export const signInWithEmailTicket: RegisteredMutation<
  "public",
  { email: string; ticket: string },
  Promise<{ status: "complete"; tokens: Tokens }>
> = emailProvider.authMutation({
  args: { email: v.string(), ticket: v.string() },
  returns: vSignInComplete,
  handler: async (ctx: EmailAuthCtx, { email, ticket }: { email: string; ticket: string }) => {
    const e = await spendTicket(ctx, email, ticket);
    const owner = await verifiedUserByEmail(ctx, e);
    if (owner) {
      const accountId = `user:${owner._id}`;
      const profile = { email: e, userId: owner._id };
      const tokens = (await ctx.convexAuth.resolveUserId(accountId))
        ? await ctx.convexAuth.completeSignIn({ providerAccountId: accountId, profile })
        : await ctx.convexAuth.completeSignUp({ providerAccountId: accountId, profile });
      return { status: "complete" as const, tokens };
    }
    const tokens = await ctx.convexAuth.completeSignUp({
      providerAccountId: `new:${crypto.randomUUID()}`,
      profile: { email: e },
    });
    return { status: "complete" as const, tokens };
  },
});

// ---------- Sign in with Apple (iPhone) ----------

type AppleProfile = { email?: string; emailVerified: boolean; userId?: Id<"users"> };
const appleProvider = (
  auth as unknown as {
    bindProvider(o: { name: "apple-native"; createUser: typeof internal.users.createAppleUser }): {
      authMutation<A extends PropertyValidators, R>(fn: {
        args: A;
        returns: Validator<R, "required", string>;
        handler: (ctx: AuthCtx<AppleProfile>, args: ObjectType<A>) => Promise<R>;
      }): RegisteredMutation<"public", ObjectType<A>, Promise<R>>;
    };
  }
).bindProvider({ name: "apple-native", createUser: internal.users.createAppleUser });

/**
 * Spend a ticket from appleSignIn.verify. The Apple account signs in to the account it made
 * before; a first sign-in joins the account that already owns Apple's verified address, or
 * makes a new one.
 */
export const signInWithAppleTicket: RegisteredMutation<"public", { ticket: string }, Promise<{ status: "complete"; tokens: Tokens }>> =
  appleProvider.authMutation({
    args: { ticket: v.string() },
    returns: vSignInComplete,
    handler: async (ctx: AuthCtx<AppleProfile>, { ticket }: { ticket: string }) => {
      const hash = await sha256(ticket);
      const row = await ctx.db
        .query("appleTickets")
        .withIndex("by_ticket", (q) => q.eq("ticketHash", hash))
        .unique();
      if (!row || row.used || row.expiresAt < Date.now()) throw new ConvexError("That sign-in expired. Try again.");
      await ctx.db.patch(row._id, { used: true });
      const accountId = `apple:${row.sub}`;
      const base = { emailVerified: row.emailVerified, ...(row.email ? { email: row.email } : {}) };
      if (await ctx.convexAuth.resolveUserId(accountId)) {
        return { status: "complete" as const, tokens: await ctx.convexAuth.completeSignIn({ providerAccountId: accountId, profile: base }) };
      }
      const owner = row.email && row.emailVerified ? await verifiedUserByEmail(ctx, row.email) : null;
      const tokens = await ctx.convexAuth.completeSignUp({
        providerAccountId: accountId,
        profile: owner ? { ...base, userId: owner._id } : base,
      });
      return { status: "complete" as const, tokens };
    },
  });

export const signInDemo: RegisteredMutation<"public", Record<string, never>, Promise<{ status: "complete"; tokens: Tokens }>> =
  demoProvider.authMutation({
    args: {},
    returns: vSignInComplete,
    handler: async (ctx: AuthCtx<Record<string, never>>) => {
      const recent = await ctx.db
        .query("users")
        .withIndex("by_demo", (q) => q.eq("demo", true).gt("_creationTime", Date.now() - 60 * 60_000))
        .take(DEMO_ACCOUNTS_PER_HOUR);
      if (recent.length >= DEMO_ACCOUNTS_PER_HOUR) {
        throw new ConvexError("A lot of people are trying the demo right now. Try again in a few minutes, or sign in with your email.");
      }
      const tokens = await ctx.convexAuth.completeSignUp({ providerAccountId: `demo:${crypto.randomUUID()}`, profile: {} });
      return { status: "complete" as const, tokens };
    },
  });

/**
 * The address is proven: right after a passkey sign-up with it as the username, or a demo
 * account adding its email to keep its workouts.
 */
export const claimEmail = mutation({
  args: { email: v.string(), ticket: v.string() },
  returns: v.null(),
  handler: async (ctx, { email, ticket }) => {
    const me = await requireUserId(ctx);
    const e = await spendTicket(ctx, email, ticket);
    const owner = await verifiedUserByEmail(ctx, e);
    if (owner && owner._id !== me) throw new ConvexError("That email belongs to another account.");
    const user = await ctx.db.get(me);
    await ctx.db.patch(me, { email: e, emailVerified: true, demo: undefined });
    // A demo account that added its email is a normal account now.
    if (user?.demo) await setUserLimits(ctx, me);
    return null;
  },
});
