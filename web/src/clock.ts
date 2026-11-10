// The server's clock, estimated the way NTP does it: ask for the time, assume the answer was
// made halfway through the round trip, and keep the sample with the shortest round trip (the
// least room for error). Devices that all do this agree on "now" to within a few milliseconds
// on a good connection, which lets the phone and the web play a countdown cue together.

const URL_ = `${import.meta.env.VITE_CONVEX_SITE_URL as string}/clock`;

let offset = 0; // server time minus local time, ms
let bestRtt = Infinity;
let syncedAt = 0;

async function sample(): Promise<{ offset: number; rtt: number } | null> {
  try {
    const t0 = performance.now();
    const r = await fetch(URL_, { cache: "no-store" });
    const t1 = performance.now();
    const { now } = (await r.json()) as { now: number };
    const localMid = performance.timeOrigin + (t0 + t1) / 2;
    return { offset: now - localMid, rtt: t1 - t0 };
  } catch {
    return null;
  }
}

// One tight sample is enough: performance.now() is a monotonic clock, so the offset holds.
// Re-sync when it may not: a loose sample (slow network), the tab waking after being hidden
// (some systems pause the clock in sleep), or every half hour against slow drift.
const TIGHT_RTT_MS = 150;
const RESYNC_MS = 30 * 60_000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export async function syncClock() {
  // A burst of samples; the first one pays for the connection, so it rarely wins.
  const samples: Array<{ offset: number; rtt: number }> = [];
  for (let i = 0; i < 6; i++) {
    const s = await sample();
    if (s) samples.push(s);
  }
  if (samples.length) {
    const best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    offset = best.offset;
    bestRtt = best.rtt;
    syncedAt = Date.now();
  }
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(syncClock, samples.length && bestRtt <= TIGHT_RTT_MS ? RESYNC_MS : 60_000);
}

/** A server timestamp in local `performance.now()` terms. */
export const serverToPerf = (serverMs: number) => serverMs - offset - performance.timeOrigin;
export const serverNow = () => performance.timeOrigin + performance.now() + offset;
export const clockInfo = () => ({ offset: Math.round(offset), rtt: Math.round(bestRtt), syncedAt });

let started = false;
export function keepClockSynced() {
  if (started) return;
  started = true;
  syncClock();
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (Date.now() - hiddenAt > 60_000) syncClock();
  });
  window.addEventListener("online", () => syncClock());
}
