// A saved routine shown under a coach reply (convex/library.ts, routineCards): its steps, and an
// editor for its name and steps. The card shows the routine as it is now, so an edit here shows
// in every message that shows it, and the coach sees it in its state on the next turn.

import { useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { useState, type ReactNode } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";

type Item = Doc<"routines">["items"][number];
export type Card = { _id: Id<"routines">; name: string; items: Item[] } | { _id: Id<"routines">; deleted: true };

export function stepWords(it: Item) {
  const bits: string[] = [];
  if (it.sets && it.sets > 1) bits.push(`${it.sets} sets`);
  if (it.reps) bits.push(`${it.reps} reps`);
  if (it.weight) bits.push(`${it.weight} ${it.weightUnit ?? ""}`.trim());
  if (it.durationSec) bits.push(it.durationSec >= 60 && it.durationSec % 60 === 0 ? `${it.durationSec / 60} min` : `${it.durationSec} s`);
  if (it.perSide) bits.push("per side");
  return bits.join(" · ");
}

export function RoutineCard({ card }: { card: Card }) {
  const [editing, setEditing] = useState(false);
  if ("deleted" in card) return <div className="rcard gone">This routine was deleted.</div>;
  if (editing) return <RoutineEditor card={card} onDone={() => setEditing(false)} />;
  return (
    <div className="rcard">
      <div className="rcard-head">
        <strong>{card.name}</strong>
        <button className="ghost small" onClick={() => setEditing(true)}>
          Edit
        </button>
      </div>
      <ol>
        {card.items.map((it, i) => (
          <li key={i}>
            <span>{it.exercise}</span>
            <span className="muted">{stepWords(it)}</span>
            {it.cues?.length ? <div className="rcues">{it.cues.join(" ")}</div> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

const num = (s: string) => {
  const n = Number(s);
  return s.trim() && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Edit a routine's steps: exercise, counts, per side, cues (one per line), order. */
export function StepsEditor({
  items,
  setItems,
  picture,
}: {
  items: Item[];
  setItems: (f: (xs: Item[]) => Item[]) => void;
  /** What each step's exercise looks like, beside it (the trainer's page). */
  picture?: (name: string) => ReactNode;
}) {
  const set = (i: number, patch: Partial<Item>) =>
    setItems((xs) =>
      xs.map((x, j) => {
        if (j !== i) return x;
        const next: Item = { ...x, ...patch };
        // An empty field clears the value rather than saving undefined over it.
        for (const k of Object.keys(next) as (keyof Item)[]) if (next[k] === undefined) delete next[k];
        return next;
      }),
    );
  const move = (i: number, by: number) =>
    setItems((xs) => {
      const j = i + by;
      if (j < 0 || j >= xs.length) return xs;
      const out = [...xs];
      [out[i], out[j]] = [out[j], out[i]];
      return out;
    });
  return (
    <>
      <ol className="steps-edit">
        {items.map((it, i) => (
          <li key={i} className="redit">
            <div className="rex-row">
              {picture && it.exercise.trim() && <div className="rpic">{picture(it.exercise)}</div>}
              <input className="rex" value={it.exercise} placeholder="Exercise" onChange={(e) => set(i, { exercise: e.target.value })} aria-label="Exercise" />
            </div>
            <div className="rnums">
              <label>
                sets
                <input inputMode="numeric" value={it.sets ?? ""} onChange={(e) => set(i, { sets: num(e.target.value) })} />
              </label>
              <label>
                reps
                <input inputMode="numeric" value={it.reps ?? ""} onChange={(e) => set(i, { reps: num(e.target.value) })} />
              </label>
              <label>
                secs
                <input inputMode="numeric" value={it.durationSec ?? ""} onChange={(e) => set(i, { durationSec: num(e.target.value) })} />
              </label>
              <label className="rside">
                <input type="checkbox" checked={!!it.perSide} onChange={(e) => set(i, { perSide: e.target.checked || undefined })} />
                per side
              </label>
            </div>
            <CuesBox cues={it.cues} onChange={(cues) => set(i, { cues })} />
            <input className="rnote" value={it.notes ?? ""} placeholder="Notes (optional)" onChange={(e) => set(i, { notes: e.target.value || undefined })} aria-label="Notes" />
            <div className="rrow-btns">
              <button className="ghost small" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">
                ↑
              </button>
              <button className="ghost small" onClick={() => move(i, 1)} disabled={i === items.length - 1} aria-label="Move down">
                ↓
              </button>
              <button className="ghost small" onClick={() => setItems((xs) => xs.filter((_, j) => j !== i))} aria-label="Remove step">
                Remove
              </button>
            </div>
          </li>
        ))}
      </ol>
      <button className="ghost small" onClick={() => setItems((xs) => [...xs, { exercise: "" }])}>
        + Add a step
      </button>
    </>
  );
}

/** Cues, one per line. Kept as typed while editing; blank lines go when saved (`cleanSteps`). */
function CuesBox({ cues, onChange }: { cues: string[] | undefined; onChange: (c: string[] | undefined) => void }) {
  const [text, setText] = useState((cues ?? []).join("\n"));
  return (
    <textarea
      className="rcues-edit"
      value={text}
      rows={Math.max(2, text.split("\n").length)}
      placeholder={"Cues, one per line\nRibs down.\nSqueeze your glutes at the top."}
      onChange={(e) => {
        setText(e.target.value);
        const lines = e.target.value.split("\n");
        onChange(lines.some((l) => l.trim()) ? lines : undefined);
      }}
      aria-label="Cues"
    />
  );
}

/** Steps as saved: no blank exercises or cues. */
export function cleanSteps(items: Item[]): Item[] {
  return items
    .filter((it) => it.exercise.trim())
    .map((it) => {
      const cues = it.cues?.map((c) => c.trim()).filter(Boolean);
      const { cues: _, ...rest } = it;
      return cues?.length ? { ...rest, cues } : rest;
    });
}

function RoutineEditor({ card, onDone }: { card: Extract<Card, { name: string }>; onDone: () => void }) {
  const update = useMutation(api.library.updateRoutine);
  const remove = useMutation(api.library.deleteRoutine);
  const [name, setName] = useState(card.name);
  const [items, setItems] = useState<Item[]>(card.items);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await update({ routineId: card._id, name, items: cleanSteps(items) });
      onDone();
    } catch (e) {
      setError(e instanceof ConvexError ? String(e.data) : "Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rcard editing">
      <input className="rname" value={name} onChange={(e) => setName(e.target.value)} aria-label="Routine name" />
      <StepsEditor items={items} setItems={setItems} />
      {error && <p className="error">{error}</p>}
      <div className="rcard-foot">
        {confirmDelete ? (
          <span className="rdelete">
            Delete {card.name}?{" "}
            <button className="small danger" onClick={() => remove({ routineId: card._id })}>
              Delete
            </button>
            <button className="ghost small" onClick={() => setConfirmDelete(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button className="ghost small" onClick={() => setConfirmDelete(true)}>
            Delete routine
          </button>
        )}
        <span className="spacer" />
        <button className="ghost small" onClick={onDone} disabled={busy}>
          Cancel
        </button>
        <button className="primary small" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
