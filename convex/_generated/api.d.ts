/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as account from "../account.js";
import type * as agent from "../agent.js";
import type * as agentReviewClient from "../agentReviewClient.js";
import type * as appLines from "../appLines.js";
import type * as appleSignIn from "../appleSignIn.js";
import type * as assign from "../assign.js";
import type * as audioLog from "../audioLog.js";
import type * as auth from "../auth.js";
import type * as awaySchema from "../awaySchema.js";
import type * as budget from "../budget.js";
import type * as cacheProbe from "../cacheProbe.js";
import type * as camera from "../camera.js";
import type * as catalog from "../catalog.js";
import type * as coach from "../coach.js";
import type * as coachPrompt from "../coachPrompt.js";
import type * as conversation from "../conversation.js";
import type * as crons from "../crons.js";
import type * as device from "../device.js";
import type * as devtools from "../devtools.js";
import type * as domains from "../domains.js";
import type * as email from "../email.js";
import type * as evals from "../evals.js";
import type * as fast from "../fast.js";
import type * as gifts from "../gifts.js";
import type * as goals from "../goals.js";
import type * as health from "../health.js";
import type * as hear from "../hear.js";
import type * as heartRate from "../heartRate.js";
import type * as http from "../http.js";
import type * as images from "../images.js";
import type * as jevProbe from "../jevProbe.js";
import type * as latency from "../latency.js";
import type * as latencyProbe from "../latencyProbe.js";
import type * as library from "../library.js";
import type * as loadtest from "../loadtest.js";
import type * as modelCalls from "../modelCalls.js";
import type * as planner from "../planner.js";
import type * as pose from "../pose.js";
import type * as poseShape from "../poseShape.js";
import type * as push from "../push.js";
import type * as pushSend from "../pushSend.js";
import type * as repEvals from "../repEvals.js";
import type * as repShape from "../repShape.js";
import type * as reps from "../reps.js";
import type * as review from "../review.js";
import type * as router from "../router.js";
import type * as routineRun from "../routineRun.js";
import type * as sessionShare from "../sessionShare.js";
import type * as settings from "../settings.js";
import type * as timerFlow from "../timerFlow.js";
import type * as training from "../training.js";
import type * as turnSpeech from "../turnSpeech.js";
import type * as turns from "../turns.js";
import type * as ui from "../ui.js";
import type * as uiNodes from "../uiNodes.js";
import type * as units from "../units.js";
import type * as users from "../users.js";
import type * as voices from "../voices.js";
import type * as watch from "../watch.js";
import type * as watchdog from "../watchdog.js";
import type * as xray from "../xray.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  account: typeof account;
  agent: typeof agent;
  agentReviewClient: typeof agentReviewClient;
  appLines: typeof appLines;
  appleSignIn: typeof appleSignIn;
  assign: typeof assign;
  audioLog: typeof audioLog;
  auth: typeof auth;
  awaySchema: typeof awaySchema;
  budget: typeof budget;
  cacheProbe: typeof cacheProbe;
  camera: typeof camera;
  catalog: typeof catalog;
  coach: typeof coach;
  coachPrompt: typeof coachPrompt;
  conversation: typeof conversation;
  crons: typeof crons;
  device: typeof device;
  devtools: typeof devtools;
  domains: typeof domains;
  email: typeof email;
  evals: typeof evals;
  fast: typeof fast;
  gifts: typeof gifts;
  goals: typeof goals;
  health: typeof health;
  hear: typeof hear;
  heartRate: typeof heartRate;
  http: typeof http;
  images: typeof images;
  jevProbe: typeof jevProbe;
  latency: typeof latency;
  latencyProbe: typeof latencyProbe;
  library: typeof library;
  loadtest: typeof loadtest;
  modelCalls: typeof modelCalls;
  planner: typeof planner;
  pose: typeof pose;
  poseShape: typeof poseShape;
  push: typeof push;
  pushSend: typeof pushSend;
  repEvals: typeof repEvals;
  repShape: typeof repShape;
  reps: typeof reps;
  review: typeof review;
  router: typeof router;
  routineRun: typeof routineRun;
  sessionShare: typeof sessionShare;
  settings: typeof settings;
  timerFlow: typeof timerFlow;
  training: typeof training;
  turnSpeech: typeof turnSpeech;
  turns: typeof turns;
  ui: typeof ui;
  uiNodes: typeof uiNodes;
  units: typeof units;
  users: typeof users;
  voices: typeof voices;
  watch: typeof watch;
  watchdog: typeof watchdog;
  xray: typeof xray;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  auth: import("@convex-dev/auth/_generated/component.js").ComponentApi<"auth">;
  authPasskey: import("@convex-dev/auth/components/passkey/_generated/component.js").ComponentApi<"authPasskey">;
  authUsername: import("@convex-dev/auth/components/username/_generated/component.js").ComponentApi<"authUsername">;
  resend: import("@convex-marketplace/resend/_generated/component.js").ComponentApi<"resend">;
  elevenlabs: import("@convex-marketplace/elevenlabs/_generated/component.js").ComponentApi<"elevenlabs">;
  cloudflare: import("@convex-marketplace/cloudflare/_generated/component.js").ComponentApi<"cloudflare">;
  agent: import("@convex-dev/agent/_generated/component.js").ComponentApi<"agent">;
  workflow: import("@convex-dev/workflow/_generated/component.js").ComponentApi<"workflow">;
  staticHosting: import("@convex-dev/static-hosting/_generated/component.js").ComponentApi<"staticHosting">;
  aiBudget: import("@convex-dev/ai-budget/_generated/component.js").ComponentApi<"aiBudget">;
  agentReview: import("../agentReview/_generated/component.js").ComponentApi<"agentReview">;
};
