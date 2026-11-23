// The page a user's trainer opens to set the week's assignments (convex/assign.ts). It shows the
// client's first name and what this link sent last, and nothing else of their account.

import { useEffect, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "../../convex/_generated/api";
import { stepWords } from "./RoutineCard";

const PLACEHOLDER = `For example:
- Hollow body holds, 3 x 30 seconds
- Squats, high reps, abs and glutes engaged
- Lacrosse ball in traps
Every day, with the PT routine.`;

export function Assign({ token }: { token: string }) {
  const page = useQuery(api.assign.preview, { token });
  const submit = useMutation(api.assign.submit);
  const [text, setText] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  // Last week's words, to edit rather than start over.
  useEffect(() => {
    if (page && text === null) setText(page.lastText ?? "");
  }, [page, text]);

  if (page === undefined) return <div className="gift" />;
  if (page === null)
    return (
      <div className="gift">
        <div className="gift-card">
          <h1>This link was turned off</h1>
          <p className="muted">Ask your client to send a new one.</p>
        </div>
      </div>
    );

  const who = page.clientName ?? "your client";
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await submit({ token, text: text ?? "", ...(name.trim() && !page.trainerName ? { trainerName: name.trim() } : {}) });
      setSent(true);
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "Couldn't send. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gift">
      <div className="gift-card assign">
        <h1>This week's assignments for {who}</h1>
        <p className="muted">
          Write them however you like. {page.clientName ?? "Your client"}'s coach turns them into a routine and talks them through it.
        </p>
        <textarea value={text ?? ""} onChange={(e) => setText(e.target.value)} placeholder={PLACEHOLDER} rows={10} aria-label="Assignments" />
        {!page.trainerName && <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your first name (optional)" aria-label="Your first name" />}
        <button className="primary xl" onClick={send} disabled={busy || !(text ?? "").trim()}>
          {busy ? "Sending…" : page.lastAt ? "Send this week's" : "Send"}
        </button>
        {error && <p className="error">{error}</p>}
        {(sent || page.lastAt) && (
          <div className="assign-result">
            {page.working ? (
              <p className="muted">Turning it into a routine…</p>
            ) : page.noSteps ? (
              <p className="error">No exercises found in that. Name each one, with a count or time if there is one.</p>
            ) : page.routine ? (
              <>
                <p className="muted">
                  {sent ? "Sent. " : `Last sent ${new Date(page.lastAt!).toLocaleDateString(undefined, { month: "short", day: "numeric" })}. `}
                  {who} has it as <strong>{page.routine.name}</strong>:
                </p>
                <ol className="gift-steps">
                  {page.routine.items.map((it, i) => (
                    <li key={i}>
                      {it.exercise}
                      {stepWords(it) && <span className="muted"> · {stepWords(it)}</span>}
                      {it.notes && <div className="fine">{it.notes}</div>}
                    </li>
                  ))}
                </ol>
              </>
            ) : null}
          </div>
        )}
        <p className="fine">This link only sends assignments. It doesn't show anything else of {who}'s.</p>
      </div>
    </div>
  );
}
