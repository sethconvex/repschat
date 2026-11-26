// The page a shared workout overview opens (convex/sessionShare.ts): the copy saved when the
// user shared it, and nothing else of their account.

import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";

export function Session({ token }: { token: string }) {
  const page = useQuery(api.sessionShare.page, { token });
  if (page === undefined) return <div className="gift" />;
  if (page === null)
    return (
      <div className="gift">
        <div className="gift-card">
          <h1>This overview isn't available</h1>
          <p className="muted">The link has expired. Ask for a new one.</p>
        </div>
      </div>
    );
  const who = page.fromName ? `${page.fromName}'s workout` : "Workout";
  const about = [page.routineName, page.focus, page.length].filter(Boolean).join(" · ");
  return (
    <div className="gift">
      <div className="gift-card">
        <h1>
          {who}
          <br />
          <span className="muted">{page.day}</span>
        </h1>
        {about && <p className="muted">{about}</p>}
        {page.note && <p className="session-note">“{page.note}”</p>}
        <ol className="gift-steps">
          {page.exercises.map((e) => (
            <li key={e.exercise}>
              <strong>{e.exercise}</strong>
              <div className="fine">{e.sets.length > 1 ? `${e.sets.length} sets: ${e.sets.join(", ")}` : e.sets[0]}</div>
            </li>
          ))}
        </ol>
        <p className="fine">As logged with Coach on reps.chat.</p>
      </div>
    </div>
  );
}
