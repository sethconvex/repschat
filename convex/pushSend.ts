"use node";
// Sends to Apple's push service (APNs) over HTTP/2 with token auth, the same way ar2kit does.
// Needs APNS_KEY (the .p8 key's contents), APNS_KEY_ID and APNS_TEAM_ID. Without them it does
// nothing, so the app works the same, just without pushes.

import { connect } from "node:http2";
import { createSign } from "node:crypto";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";

const HOSTS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };

function b64url(b: Buffer | string) {
  return Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signJwt(key: string, keyId: string, teamId: string, iat: number) {
  const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const body = b64url(JSON.stringify({ iss: teamId, iat }));
  const sig = createSign("SHA256").update(`${head}.${body}`).sign({ key, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64url(sig)}`;
}

function post(host: string, path: string, headers: Record<string, string>, body: string) {
  return new Promise<{ status: number; reason?: string }>((resolve, reject) => {
    const client = connect(host);
    client.on("error", reject);
    const req = client.request({ ":method": "POST", ":path": path, ...headers, "content-type": "application/json" });
    let status = 0;
    let data = "";
    req.on("response", (h) => {
      status = Number(h[":status"]);
    });
    req.on("data", (c) => {
      data += c;
    });
    req.on("end", () => {
      client.close();
      let reason: string | undefined;
      try {
        reason = data ? JSON.parse(data).reason : undefined;
      } catch {
        // empty body on success
      }
      resolve({ status, reason });
    });
    req.on("error", (e) => {
      client.close();
      reject(e);
    });
    req.end(body);
  });
}

export const toUser = internalAction({
  args: { userId: v.id("users"), title: v.string(), body: v.string(), thread: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { userId, title, body, thread }) => {
    const key = process.env.APNS_KEY?.replace(/\\n/g, "\n");
    const keyId = process.env.APNS_KEY_ID;
    const teamId = process.env.APNS_TEAM_ID;
    if (!key || !keyId || !teamId) return null;
    const tokens = await ctx.runQuery(internal.push.tokensFor, { userId });
    if (tokens.length === 0) return null;
    const now = Math.floor(Date.now() / 1000);
    const cached = await ctx.runQuery(internal.push.cachedAuth, {});
    let jwt = cached && now - cached.issuedAt < 50 * 60 ? cached.jwt : null;
    if (!jwt) {
      jwt = signJwt(key, keyId, teamId, now);
      await ctx.runMutation(internal.push.saveAuth, { jwt, issuedAt: now });
    }
    const payload = JSON.stringify({
      aps: { alert: { title, body }, sound: "default", "interruption-level": "time-sensitive", ...(thread ? { "thread-id": thread } : {}) },
    });
    for (const t of tokens) {
      const r = await post(
        HOSTS[t.env],
        `/3/device/${t.token}`,
        { authorization: `bearer ${jwt}`, "apns-topic": t.bundleId, "apns-push-type": "alert", "apns-priority": "10" },
        payload,
      ).catch((e) => ({ status: 0, reason: String(e) }));
      if (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered") {
        await ctx.runMutation(internal.push.drop, { token: t.token });
      } else if (r.status !== 200) {
        console.warn(`push to …${t.token.slice(-6)} failed: ${r.status} ${r.reason ?? ""}`);
      }
    }
    return null;
  },
});
