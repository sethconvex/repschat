import { httpRouter } from "convex/server";
import { registerStaticRoutes } from "@convex-dev/static-hosting";
import { getAuthUserId } from "@convex-dev/auth/server";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import { speakText, speechResponse } from "./coach";
import { isBudgetLimit } from "./budget";
import { resend } from "./email";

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

// One sentence of a streamed reply, spoken (convex/turnSpeech.ts). With the app's Convex auth
// token, either:
//   GET /speech?c=<clientId>&i=<n>  sentence n of the reply to what the app just sent. The app
//     asks before the sentence exists; this waits for it to be saved, then speaks it at once,
//     so its audio doesn't wait for the app to hear about the sentence first.
//   GET /speech?m=<messageId>&i=<n>  sentence n of a reply the app can see.
// The audio comes straight back as ElevenLabs sends it. Only a sentence already saved in the
// signed-in user's own reply can be spoken, and each is made once: a second request gets the
// stored recording. So this is never a way to speak arbitrary text. 204 with x-end: there is no
// sentence n (the reply was shorter); 204 without: no audio, read it in the phone's own voice.
// The web app fetches /speech too (web/src/audio.ts, speakFetched). On reps.chat it's the same
// origin; the dev server (localhost) needs CORS, and the page reads x-end, x-message and x-part.
const SPEECH_ORIGINS = /^(https:\/\/(www\.)?reps\.chat|http:\/\/localhost(:\d+)?|http:\/\/127\.0\.0\.1(:\d+)?)$/;
function speechCors(req: Request, res: Response) {
  const origin = req.headers.get("origin");
  if (!origin || !SPEECH_ORIGINS.test(origin)) return res;
  const out = new Response(res.body, res);
  out.headers.set("access-control-allow-origin", origin);
  out.headers.set("access-control-expose-headers", "x-end, x-message, x-part, x-text, x-audio, x-path, server-timing");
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

http.route({
  path: "/speech",
  method: "GET",
  handler: httpAction(async (ctx, req) => speechCors(req, await speech(ctx as unknown as ActionCtx, req))),
});

async function speech(ctx: ActionCtx, req: Request): Promise<Response> {
  {
    const asked = Date.now();
    const userId = (await getAuthUserId(ctx as any)) as Id<"users"> | null;
    if (!userId) return new Response("Not signed in", { status: 401 });
    const url = new URL(req.url);
    const clientId = url.searchParams.get("c") ?? undefined;
    const m = url.searchParams.get("m") ?? undefined;
    const index = Number(url.searchParams.get("i"));
    if ((!clientId && !m) || !Number.isInteger(index) || index < 0 || index > 100) return new Response("Bad request", { status: 400 });
    const timing: string[] = [`auth;dur=${Date.now() - asked}`];
    const mark = (name: string) => timing.push(`${name};dur=${Date.now() - asked}`);
    // `x-text`: the sentence, for the web app's echo filter and its browser voice. `web=1`: a
    // stored recording comes back as its URL in `x-audio` instead of a redirect, since a
    // cross-origin redirect would hide these headers from the page.
    const web = url.searchParams.get("web") === "1";
    let said = "";
    const headers = (messageId: string) => ({ "x-message": messageId, "x-part": String(index), "x-text": encodeURIComponent(said), "cache-control": "no-store" });
    // Wait for the sentence to be saved. Polled with a query (about 1 ms each); claiming it is a
    // mutation that can be retried while the agent keeps adding sentences to the same message,
    // so the recording starts alongside the claim instead of after it.
    let messageId: string | undefined = m;
    let early: Promise<Response> | null = null;
    let earlyAt = 0;
    if (clientId) {
      for (let tries = 0; ; tries++) {
        const p = await ctx.runQuery(internal.turnSpeech.partFor, { userId, clientId, index, waitedMs: Date.now() - asked });
        if (p.kind === "saved") {
          messageId = p.messageId;
          if (p.open) {
            earlyAt = Date.now();
            early = speechResponse(ctx as unknown as ActionCtx, p.text, p.voice, userId);
            early.catch(() => {});
          }
          break;
        }
        if (p.kind === "none" || Date.now() - asked > 30_000) return new Response(null, { status: 204, headers: { "x-end": "1" } });
        await new Promise((r) => setTimeout(r, tries < 300 ? 10 : 150));
      }
      mark("saved");
    }
    const c = await ctx.runMutation(internal.turnSpeech.claimPart, { messageId: messageId!, index, userId });
    // Lost the claim (the server took it): drop the recording started early.
    if (early && c?.kind !== "go") early.then((r) => r.body?.cancel()).catch(() => {});
    if (!c) return new Response("No such sentence", { status: 404 });
    mark("claim");
    const mid = messageId as Id<"messages">;
    // No audio (the recording failed, or the user turned the voice off): the app's own voice.
    said = c.text;
    // How this request was answered, for the web app's console (talk.ts logs it).
    let path: string = c.kind;
    const stored = (audioUrl?: string) =>
      !audioUrl
        ? new Response(null, { status: 204, headers: headers(mid) })
        : web
          ? new Response(null, { status: 200, headers: { ...headers(mid), "x-audio": audioUrl, "x-path": encodeURIComponent(path) } })
          : new Response(null, { status: 302, headers: { ...headers(mid), location: audioUrl } });
    if (c.kind === "ready") return stored(c.audioUrl);
    if (c.kind === "wait") {
      // The server is recording it (the app asked late): hand over that recording.
      while (Date.now() - asked < 30_000) {
        const p = await ctx.runQuery(internal.turnSpeech.partAudio, { messageId: mid, index });
        if (!p) break;
        if (p.ready) return stored(p.audioUrl);
        await new Promise((r) => setTimeout(r, 150));
      }
      return stored();
    }
    const ttsAt = early ? earlyAt : Date.now();
    let res: Response;
    try {
      res = await (early ?? speechResponse(ctx as unknown as ActionCtx, c.text, c.voice, userId));
    } catch (e) {
      // Over the spend cap: the phone's voice. Otherwise speakText tries again.
      console.error("Streamed speech failed, recording instead", e);
      path = `fallback: ${String(e).slice(0, 80)}`;
      const audioUrl = isBudgetLimit(e) ? null : await speakText(ctx as unknown as ActionCtx, c.text, c.voice, userId);
      await ctx.runMutation(internal.turnSpeech.partRecorded, { messageId: mid, index, ...(audioUrl ? { audioUrl } : {}) });
      return stored(audioUrl ?? undefined);
    }
    mark("tts");
    const ttsMs = Date.now() - asked;
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    let sentAt: number | null = null;
    const body = new ReadableStream<Uint8Array>({
      async pull(out) {
        const { done, value } = await reader.read();
        if (value) {
          sentAt ??= Date.now();
          chunks.push(value);
          out.enqueue(value);
        }
        if (!done) return;
        // Keep it as the sentence's recording, for other devices and replays.
        const all = new Uint8Array(chunks.reduce((n, x) => n + x.length, 0));
        let at = 0;
        for (const x of chunks) (all.set(x, at), (at += x.length));
        await ctx.scheduler.runAfter(0, internal.turnSpeech.keepPart, {
          messageId: mid,
          index,
          audio: all.buffer,
          userId,
          ttsMs,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          ...(c.t0 !== undefined && sentAt !== null ? { sentMs: sentAt - c.t0 } : {}),
          // Each step's time after the user's words were saved, for the X-ray.
          ...(c.t0 !== undefined && sentAt !== null
            ? { steps: { asked: asked - c.t0, ...(c.savedAt ? { saved: c.savedAt - c.t0 } : {}), tts: ttsAt - c.t0, firstByte: sentAt - c.t0 } }
            : {}),
        });
        out.close();
      },
    });
    return new Response(body, {
      headers: { ...headers(mid), "content-type": res.headers.get("content-type") ?? "audio/mpeg", "server-timing": timing.join(", ") },
    });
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
