import { httpRouter } from "convex/server";
import { registerStaticRoutes } from "@convex-dev/static-hosting";
import { getAuthUserId } from "@convex-dev/auth/server";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import { speechResponse } from "./coach";
import { isBudgetLimit } from "./budget";
import { resend } from "./email";
import { talk } from "./talk";

const http = httpRouter();

// The Resend gateway posts delivery events here; the path must be exact.
http.route({
  path: "/resend-webhook",
  method: "POST",
  handler: httpAction(async (ctx, req) => await resend.handleResendEventWebhook(ctx, req)),
});

// Apple's association file: reps.chat/signin opens the app (universal link), and passkeys
// for reps.chat work in it.
const APP = "TCU64E3XV4.com.magicseth.repschat";
http.route({
  path: "/.well-known/apple-app-site-association",
  method: "GET",
  handler: httpAction(async () =>
    Response.json({
      applinks: { details: [{ appIDs: [APP], components: [{ "/": "/signin" }] }] },
      webcredentials: { apps: [APP] },
    }),
  ),
});

// The server's clock, for devices to line up countdown audio with each other (to a few ms).
http.route({
  path: "/clock",
  method: "GET",
  handler: httpAction(async () =>
    Response.json(
      { now: Date.now() },
      { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } },
    ),
  ),
});

// One sentence of the coach's reply, spoken (convex/inbox/speech.ts). With the app's Convex
// auth token: GET /speech?n=<model call>&i=<sentence>. The page asks before the sentence
// exists; this waits for it to be saved, then streams its audio as ElevenLabs sends it. Only
// text the engine saved in the signed-in user's own thread can be spoken, so this is never a
// way to speak arbitrary text. 204 with x-end: call n has no sentence i. The page reads
// x-text (for its echo filter) and x-start (where the sentence starts in the answer, for
// coach.truncate when the user talks over it).
const SPEECH_ORIGINS = /^(https:\/\/(www\.)?reps\.chat|http:\/\/localhost(:\d+)?|http:\/\/127\.0\.0\.1(:\d+)?)$/;
function speechCors(req: Request, res: Response) {
  const origin = req.headers.get("origin");
  if (!origin || !SPEECH_ORIGINS.test(origin)) return res;
  const out = new Response(res.body, res);
  out.headers.set("access-control-allow-origin", origin);
  out.headers.set("access-control-expose-headers", "x-end, x-wait, x-talk, x-text, x-start, server-timing");
  out.headers.set("vary", "origin");
  return out;
}
http.route({
  path: "/speech",
  method: "OPTIONS",
  handler: httpAction(async (_ctx, req) => {
    const res = new Response(null, { status: 204, headers: { "access-control-allow-headers": "authorization", "access-control-allow-methods": "GET", "access-control-max-age": "86400" } });
    return speechCors(req, res);
  }),
});

// A spoken turn in one request: the words, then the reply's audio (talk.ts). POST the WAV, with
// the header `x-talk: c=<clientId>` (and `&text=…&s=<seconds>` for words the page transcribed).
http.route({
  path: "/talk",
  method: "OPTIONS",
  handler: httpAction(async (_ctx, req) => {
    const res = new Response(null, { status: 204, headers: { "access-control-allow-headers": "authorization, content-type, x-talk", "access-control-allow-methods": "POST", "access-control-max-age": "86400" } });
    return speechCors(req, res);
  }),
});
http.route({
  path: "/talk",
  method: "POST",
  handler: httpAction(async (ctx, req) => speechCors(req, await talk(ctx as unknown as ActionCtx, req))),
});

http.route({
  path: "/speech",
  method: "GET",
  handler: httpAction(async (ctx, req) => speechCors(req, await speech(ctx as unknown as ActionCtx, req))),
});

async function speech(ctx: ActionCtx, req: Request): Promise<Response> {
  const asked = Date.now();
  const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
  if (!userId) return new Response("Not signed in", { status: 401 });
  const url = new URL(req.url);
  // Old iPhone builds ask by their words' client ID (`c`) or a copied reply's ID (`m`).
  if (url.searchParams.has("c") || url.searchParams.has("m")) return await legacySpeech(ctx, userId, url, asked);
  const n = Number(url.searchParams.get("n"));
  const i = Number(url.searchParams.get("i"));
  if (!Number.isInteger(n) || n < 0 || !Number.isInteger(i) || i < 0 || i > 100) return new Response("Bad request", { status: 400 });
  const threadId: string | null = await ctx.runQuery(internal.inbox.public.threadFor, { userId });
  if (!threadId) return new Response(null, { status: 204, headers: { "x-end": "1" } });
  // Polled with a query, about 1 ms each: the sentence is spoken the moment its text is saved.
  for (let tries = 0; ; tries++) {
    const s = await ctx.runQuery(internal.inbox.speech.sentence, { threadId, n, i });
    if (s.kind === "end") return new Response(null, { status: 204, headers: { "x-end": "1", "cache-control": "no-store" } });
    // /talk speaks this call (talk.ts): the page plays it from there and moves on to the next call.
    if (s.kind === "talk") return new Response(null, { status: 204, headers: { "x-talk": "1", "x-end": "1", "cache-control": "no-store" } });
    if (s.kind === "ready") {
      const savedMs = Date.now() - asked;
      // For the latency comparison (PRESSURE-TEST.md): when the sentence was first readable.
      console.log(JSON.stringify({ event: "speechReady", threadId, n, i, readyAt: Date.now(), chars: s.text.length }));
      const { voice, textOnly } = await ctx.runQuery(internal.users.speechOf, { userId });
      // Text only (users.textOnly): no audio is made. The page doesn't ask then; this is the guard.
      if (textOnly) return new Response(null, { status: 204, headers: { "x-end": "1", "cache-control": "no-store" } });
      const headers = { "x-text": encodeURIComponent(s.text), "x-start": String(s.start), "cache-control": "no-store" };
      try {
        const res = await speechResponse(ctx, s.text, voice, userId);
        console.log(JSON.stringify({ event: "speechHeaders", threadId, n, i, at: Date.now() }));
        return new Response(res.body, {
          headers: { ...headers, "content-type": res.headers.get("content-type") ?? "audio/mpeg", "server-timing": `saved;dur=${savedMs}, tts;dur=${Date.now() - asked}` },
        });
      } catch (e) {
        // No audio (over the spend cap, or the call failed): the page reads it in its own voice.
        console.error("Streamed speech failed", isBudgetLimit(e) ? "over budget" : e);
        return new Response(null, { status: 204, headers });
      }
    }
    if (Date.now() - asked > 25_000) return new Response(null, { status: 204, headers: { "x-wait": "1", "cache-control": "no-store" } });
    await new Promise((r) => setTimeout(r, tries < 400 ? 15 : 150));
  }
}

/**
 * `/speech?c=<clientId>&i=<n>` or `?m=<messageId>&i=<n>` from an old iPhone build: sentence n of
 * the coach's reply to those words, from legacy.turn, the same list the build's copied reply
 * shows as `parts`. 204 with `x-end` when there's no such sentence; 204 without it means "use
 * the phone's own voice".
 */
async function legacySpeech(ctx: ActionCtx, userId: Id<"users">, url: URL, asked: number): Promise<Response> {
  const i = Number(url.searchParams.get("i"));
  if (!Number.isInteger(i) || i < 0 || i > 100) return new Response("Bad request", { status: 400 });
  const m = url.searchParams.get("m");
  const clientId = url.searchParams.get("c") ?? (m ? await ctx.runQuery(internal.legacy.clientOfReply, { userId, messageId: m }) : null);
  const end = () => new Response(null, { status: 204, headers: { "x-end": "1", "cache-control": "no-store" } });
  if (!clientId) return end();
  for (let tries = 0; ; tries++) {
    const t = await ctx.runQuery(internal.legacy.turn, { userId, clientId });
    const text = t.parts[i];
    if (text !== undefined) {
      const { voice, textOnly } = await ctx.runQuery(internal.users.speechOf, { userId });
      const headers = { "x-text": encodeURIComponent(text), "x-part": String(i), "cache-control": "no-store" };
      if (textOnly) return new Response(null, { status: 204, headers });
      try {
        const res = await speechResponse(ctx, text, voice, userId);
        return new Response(res.body, { headers: { ...headers, "content-type": res.headers.get("content-type") ?? "audio/mpeg" } });
      } catch (e) {
        console.error("Streamed speech failed", isBudgetLimit(e) ? "over budget" : e);
        return new Response(null, { status: 204, headers });
      }
    }
    if (t.done || Date.now() - asked > 30_000) return end();
    await new Promise((r) => setTimeout(r, tries < 300 ? 15 : 150));
  }
}

// Gift and trainer links (convex/gifts.ts, convex/assign.ts): the site's page, with the link
// preview's title and description filled in from the link. Link previews (iMessage, WhatsApp,
// Slack) don't run the page's script, so they'd otherwise show the site's own card.
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
type Card = { title: string; description: string; image?: string } | null;
const cards: Record<string, (ctx: ActionCtx, token: string) => Promise<Card>> = {
  "/gift/": (ctx, token) => ctx.runQuery(internal.gifts.card, { token }),
  "/session/": (ctx, token) => ctx.runQuery(internal.sessionShare.card, { token }),
  "/assign/": async (ctx, token) => {
    const c = await ctx.runQuery(internal.assign.card, { token });
    if (!c) return null;
    // The first exercise with a picture already found: the preview shows what's in it.
    for (const name of c.exercises.slice(0, 6)) {
      const url = (await ctx.runQuery(internal.images.lookup, { userId: c.userId, name })).saved?.urls[0];
      if (url) return { title: c.title, description: c.description, image: url };
    }
    return { title: c.title, description: c.description };
  },
};
for (const [prefix, cardFor] of Object.entries(cards)) {
  http.route({
    pathPrefix: prefix,
    method: "GET",
    handler: httpAction(async (ctx, req) => {
      const url = new URL(req.url);
      const page = await fetch(new URL("/", process.env.CONVEX_SITE_URL ?? url.origin));
      let html = await page.text();
      const card = await cardFor(ctx, url.pathname.slice(prefix.length).replace(/\/$/, ""));
      if (card) {
        const site = process.env.SITE_URL ?? "https://reps.chat";
        const set = (attr: string, key: string, value: string) => {
          const tag = `<meta ${attr}="${key}" content="${esc(value)}" />`;
          const re = new RegExp(`<meta ${attr}="${key}"[^>]*>`);
          html = re.test(html) ? html.replace(re, tag) : html.replace("</head>", `  ${tag}\n</head>`);
        };
        html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(card.title)}</title>`);
        set("name", "description", card.description);
        set("property", "og:title", card.title);
        set("property", "og:description", card.description);
        set("property", "og:url", `${site}${url.pathname}`);
        set("property", "og:image:alt", card.title);
        if (card.image) {
          // A square exercise picture, not the site's wide one.
          set("property", "og:image", card.image);
          html = html.replace(/\s*<meta property="og:image:(width|height)"[^>]*>/g, "");
          set("name", "twitter:card", "summary");
        }
      }
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    }),
  });
}

// The web pages that emailed links open (they hand the code to the app).
registerStaticRoutes(http, components.staticHosting);

export default http;
