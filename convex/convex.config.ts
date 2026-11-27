import agent from "@convex-dev/agent/convex.config.js";
import workflow from "@convex-dev/workflow/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";
import auth from "@convex-dev/auth/convex.config.js";
import authPasskey from "@convex-dev/auth/components/passkey/convex.config.js";
import authUsername from "@convex-dev/auth/components/username/convex.config.js";
import resend from "@convex-marketplace/resend/convex.config.js";
import elevenlabs from "@convex-marketplace/elevenlabs/convex.config.js";
import cloudflare from "@convex-marketplace/cloudflare/convex.config.js";
import staticHosting from "@convex-dev/static-hosting/convex.config";
import aiBudget from "@convex-dev/ai-budget/convex.config";
import agentReview from "./agentReview/convex.config";
import agentLog from "@convex-dev/agent/log/convex.config";
import workpool from "@convex-dev/workpool/convex.config";
import agatha from "@convex-marketplace/agatha/convex.config.js";

const app = defineApp({
  env: {
    // All optional; defaults live in auth.ts and email.ts.
    SENDER_EMAIL: v.optional(v.string()),
    SENDER_NAME: v.optional(v.string()),
    SITE_URL: v.optional(v.string()),
    PASSKEY_RP_ID: v.optional(v.string()),
    PASSKEY_ORIGIN: v.optional(v.string()),
    RESEND_WEBHOOK_SECRET: v.optional(v.string()),
    // Push notifications (convex/pushSend.ts), same key as the other apps on this team.
    APNS_KEY: v.optional(v.string()),
    APNS_KEY_ID: v.optional(v.string()),
    APNS_TEAM_ID: v.optional(v.string()),
  },
});

app.use(auth);
app.use(authPasskey);
app.use(authUsername);
// No RESEND_API_KEY: email goes through the Convex Resend gateway.
app.use(resend);
// No ELEVENLABS_API_KEY: speech goes through the Convex ElevenLabs gateway.
app.use(elevenlabs);
app.use(cloudflare);
app.use(agent);
app.use(workflow);
// Routes registered from http.ts, so /resend-webhook stays at the root.
app.use(staticHosting);
// Per-user AI spend limits and the spend log (convex/budget.ts).
app.use(aiBudget);
// A model reviews recent turns for mistakes and slow spots (convex/review.ts).
app.use(agentReview);
// The coach's conversation: one event log per user with one inbox (convex/inbox/coach.ts), and
// the pool its model calls and action tools run on.
app.use(agentLog);
app.use(workpool, { name: "agentLogPool" });
// Agatha's deploy-time code review: no tables, one action (`npx agatha-push`).
app.use(agatha);

export default app;
