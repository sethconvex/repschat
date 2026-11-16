// A routine a friend made for this visitor (convex/gifts.ts). Shows who it's from and the steps;
// Start makes a demo account if they have none, copies the routine in, and opens the coach,
// which greets them by name and runs it when they say "let's go".

import { useEffect, useState } from "react";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import { App } from "./App";
import { unlockAudio } from "./audio";

const hour = new Date().getHours();

export function Gift({ token }: { token: string }) {
  const gift = useQuery(api.gifts.preview, { token, hour });
  const { isAuthenticated, isLoading } = useConvexAuth();
  const demo = useMutation(api.auth.signInDemo);
  const accept = useMutation(api.gifts.accept);
  const { setSession } = useAuthActions();
  const [phase, setPhase] = useState<"idle" | "signingIn" | "accepting" | "open">("idle");
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    unlockAudio(); // the tap counts as the gesture, so the coach can talk right away
    try {
      sessionStorage.setItem("listenOnArrival", "1"); // and the mic is on for "let's go"
    } catch {}
    setError(null);
    if (isAuthenticated) return setPhase("accepting");
    setPhase("signingIn");
    try {
      await setSession((await demo({})).tokens);
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "Couldn't start. Try again.");
      setPhase("idle");
    }
  };

  // Once signed in (a new session takes a moment to reach the server), take the gift.
  useEffect(() => {
    if (!isAuthenticated) return;
    if (phase === "signingIn") setPhase("accepting");
    if (phase !== "accepting") return;
    accept({ token, hour })
      .then(() => {
        history.replaceState(null, "", "/");
        setPhase("open");
      })
      .catch((e) => {
        setError(e instanceof ConvexError ? String(e.data) : "Couldn't start. Try again.");
        setPhase("idle");
      });
  }, [isAuthenticated, phase, accept, token]);

  if (phase === "open") return <App />;
  if (gift === undefined || isLoading) return <div className="gift" />;
  if (gift === null)
    return (
      <div className="gift">
        <div className="gift-card">
          <h1>This link has expired</h1>
          <p className="muted">Ask your friend to send it again.</p>
          <a href="/">Go to Coach</a>
        </div>
      </div>
    );
  return (
    <div className="gift">
      <div className="gift-card">
        <h1>{gift.greeting}</h1>
        <ol className="gift-steps">
          {gift.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
        <p className="muted">Your coach talks you through it, out loud. Turn your sound on.</p>
        <button className="primary xl" onClick={start} disabled={phase !== "idle"}>
          {phase === "idle" ? "Start" : "Starting…"}
        </button>
        {error && <p className="error">{error}</p>}
        <p className="fine">No signup. Runs in your browser.</p>
      </div>
    </div>
  );
}
