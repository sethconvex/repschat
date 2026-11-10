// Sign-in, the same flow as the iPhone app: type your email. If it has a passkey, the browser
// asks for it. Otherwise a 6-digit code goes to the address; a new address then makes a
// passkey (or skips it).

import { useEffect, useState } from "react";
import { useConvex, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { useSignInWithUsernamePasskey } from "@convex-dev/auth/methods/username-passkey/react";
import { useAuthActions } from "@convex-dev/auth/react";
import { api } from "../../convex/_generated/api";

type Step =
  | { k: "email" }
  | { k: "passkey-failed"; email: string; error: string | null }
  | { k: "code"; email: string }
  | { k: "new-passkey"; email: string; ticket: string };

/** The email's link: /signin#c=<code>&e=<address>. Read once, then cleared from the URL. */
function takeEmailLink(): { email: string; code: string } | null {
  if (location.pathname.replace(/\/$/, "") !== "/signin") return null;
  const h = new URLSearchParams(location.hash.slice(1));
  const code = h.get("c"), email = h.get("e");
  history.replaceState(null, "", "/");
  return code && email ? { email, code } : null;
}
export const EMAIL_LINK = takeEmailLink();
// The link's code is checked once per page load (dev StrictMode runs effects twice; a second
// check would find the code spent).
let linkChecked = false;
const IOS = /iPhone|iPad/.test(navigator.userAgent);

export function SignIn() {
  const start = EMAIL_LINK;
  const convex = useConvex();
  const { signIn, pending, autofill } = useSignInWithUsernamePasskey(api.auth);
  const { setSession } = useAuthActions();
  const sendCode = useMutation(api.auth.sendEmailCode);
  const verify = useMutation(api.auth.verifyEmailCode);
  const ticketSignIn = useMutation(api.auth.signInWithEmailTicket);
  const claimEmail = useMutation(api.auth.claimEmail);
  const demo = useMutation(api.auth.signInDemo);
  const [step, setStep] = useState<Step>(start ? { k: "code", email: start.email } : { k: "email" });
  const [input, setInput] = useState("");
  const [code, setCode] = useState(start?.code ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (autofill.lastError) setError(message(autofill.lastError));
  }, [autofill.lastError]);

  async function run(f: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "Something went wrong. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const emailCode = (email: string) =>
    run(async () => {
      await sendCode({ email });
      setCode("");
      setStep({ k: "code", email });
    });

  const submitEmail = () =>
    run(async () => {
      const email = input.trim().toLowerCase();
      if ((await convex.query(api.auth.emailStep, { email })) === "passkey") {
        const r = await signIn({ username: email });
        if (r.status !== "complete") setStep({ k: "passkey-failed", email, error: message(r.userError) });
        return;
      }
      await sendCode({ email });
      setCode("");
      setStep({ k: "code", email });
    });

  const submitCode = (email: string, c: string) =>
    run(async () => {
      const r = await verify({ email, code: c });
      if (!r.ok) {
        setError(r.error);
        setCode("");
        return;
      }
      if (r.next === "signin") {
        await setSession((await ticketSignIn({ email, ticket: r.ticket })).tokens);
        return;
      }
      setStep({ k: "new-passkey", email, ticket: r.ticket });
    });

  // From the email's link the code is already here. On an iPhone, let them pick the app first.
  useEffect(() => {
    if (start && !IOS && !linkChecked) {
      linkChecked = true;
      submitCode(start.email, start.code);
    }
  }, []);

  const makePasskey = (email: string, ticket: string) =>
    run(async () => {
      const r = await signIn({ username: email });
      if (r.status !== "complete") {
        setError(message(r.userError) ?? "No passkey was made.");
        return;
      }
      await claimEmail({ email, ticket });
    });

  const tryDemo = () =>
    run(async () => {
      await setSession((await demo({})).tokens);
    });

  const skipPasskey = (email: string, ticket: string) =>
    run(async () => {
      await setSession((await ticketSignIn({ email, ticket })).tokens);
    });

  const working = busy || pending;
  return (
    <form
      className="card signin"
      onSubmit={(e) => {
        e.preventDefault();
        if (step.k === "email") submitEmail();
        else if (step.k === "code") submitCode(step.email, code);
      }}
    >
      <h3>{step.k === "code" ? "Check your email" : step.k === "new-passkey" ? "One more step" : "Sign in"}</h3>

      {step.k === "email" && (
        <>
          <input
            autoFocus
            type="email"
            inputMode="email"
            placeholder="you@example.com"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            autoComplete="username webauthn"
            autoCapitalize="none"
            required
            disabled={working}
          />
          <p className="fine">No password. You'll use a passkey, or a code we email you.</p>
          {error && <p className="error">{error}</p>}
          <div className="row between">
            <button type="button" className="linkish" disabled={working} onClick={tryDemo}>
              Try it without an account
            </button>
            <button className="primary" type="submit" disabled={working || !input.includes("@")}>
              {pending ? "Waiting for your passkey…" : busy ? "…" : "Continue"}
            </button>
          </div>
        </>
      )}

      {step.k === "passkey-failed" && (
        <>
          <p>{step.error ?? "Your passkey didn't open."} You can get a code by email instead.</p>
          <div className="row between">
            <button type="button" onClick={() => setStep({ k: "email" })}>Back</button>
            <button type="button" className="primary" disabled={working} onClick={() => emailCode(step.email)}>
              Email me a code
            </button>
          </div>
          {error && <p className="error">{error}</p>}
        </>
      )}

      {step.k === "code" && (
        <>
          <p>
            We sent a 6-digit code to <b>{step.email}</b>.
          </p>
          <input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="123456"
            className="code-input"
            value={code}
            disabled={working}
            onChange={(e) => {
              const c = e.target.value.replace(/\D/g, "").slice(0, 6);
              setCode(c);
              if (c.length === 6) submitCode(step.email, c);
            }}
          />
          {start && IOS && (
            <p className="fine">
              Have the iPhone app?{" "}
              <a href={`repschat://signin?c=${encodeURIComponent(start.code)}&e=${encodeURIComponent(start.email)}`}>
                Sign in there instead
              </a>
              .
            </p>
          )}
          {error && <p className="error">{error}</p>}
          <div className="row between">
            <button type="button" className="linkish" disabled={working} onClick={() => emailCode(step.email)}>
              Send a new code
            </button>
            <button className="primary" type="submit" disabled={working || code.length !== 6}>
              {busy ? "Checking…" : "Sign in"}
            </button>
          </div>
        </>
      )}

      {step.k === "new-passkey" && (
        <>
          <p>
            Make a passkey for <b>{step.email}</b>, so next time you sign in without a code.
          </p>
          {error && <p className="error">{error}</p>}
          <div className="row between">
            <button type="button" disabled={working} onClick={() => skipPasskey(step.email, step.ticket)}>
              Not now
            </button>
            <button type="button" className="primary" disabled={working} onClick={() => makePasskey(step.email, step.ticket)}>
              {pending ? "Waiting for your passkey…" : "Make a passkey"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

type PasskeyError = { error: string };
function message(e: PasskeyError): string | null {
  switch (e.error) {
    case "ALREADY_PENDING":
      return null;
    case "CHALLENGE_EXPIRED":
      return "That took too long. Try again.";
    case "UNKNOWN_CREDENTIAL":
      return "This passkey isn't registered here.";
    case "PASSKEY_ALREADY_REGISTERED":
      return "This device already has a passkey here.";
    case "CEREMONY_ABORTED":
      return "Cancelled. Try again when ready.";
    case "WEBAUTHN_UNSUPPORTED":
      return "This browser doesn't support passkeys. Use the emailed code.";
    default:
      console.error("sign-in failed", e);
      return "Something went wrong. Try again.";
  }
}
