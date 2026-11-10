import { httpRouter } from "convex/server";
import { registerStaticRoutes } from "@convex-dev/static-hosting";
import { components } from "./_generated/api";
import { httpAction } from "./_generated/server";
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

// The web pages that emailed links open (they hand the code to the app).
registerStaticRoutes(http, components.staticHosting);

export default http;
