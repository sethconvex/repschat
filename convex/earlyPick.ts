// Jev's model pick for the user's words, shared within one action. /talk (talk.ts) starts the
// reply's draft and `judged` (hear.ts), which asks Jev, at the same moment, and the draft's race
// (inbox/model.ts, coachModel) then needs the same pick. `judged` saves it in the `openers` table
// only once Jev answers, after the race has already asked, so every draft asked Jev twice. Here
// the race waits for `judged`'s answer instead, when both run in the same action.

const pending = new Map<string, { pick: Promise<boolean | null>; at: number }>();

/**
 * Called by `judged` before it asks Jev about the words `clientId`. Returns the function that
 * settles the pick: true for the strong model, false for the fast one, null when Jev wasn't
 * asked or failed (the race then asks itself). Only the first call counts.
 */
export function expectPick(clientId: string): (strong: boolean | null) => void {
  // Picks nobody took (the words' draft never started, or ran in another action) are dropped
  // here rather than by a timer, which would hold the action open.
  for (const [id, e] of pending) if (Date.now() - e.at > 10_000) pending.delete(id);
  let settle!: (strong: boolean | null) => void;
  pending.set(clientId, { pick: new Promise<boolean | null>((r) => (settle = r)), at: Date.now() });
  return settle;
}

/** `judged`'s pick for the words `clientId` if it runs in this action, or undefined. */
export function earlyPick(clientId: string): Promise<boolean | null> | undefined {
  const e = pending.get(clientId);
  pending.delete(clientId);
  return e?.pick;
}
