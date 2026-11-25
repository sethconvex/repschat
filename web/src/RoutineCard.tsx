// A saved routine shown under a coach reply (convex/library.ts, routineCards): its steps, and an
// editor for its name and steps. The card shows the routine as it is now, so an edit here shows
// in every message that shows it, and the coach sees it in its state on the next turn.

import { useAction, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { ExercisePicture } from "./App";

type Item = Doc<"routines">["items"][number];
export type Card =
  | { _id: Id<"routines">; name: string; items: Item[] }
  | { _id: Id<"routines">; deleted: true };

export function stepWords(it: Item) {
  const bits: string[] = [];
  if (it.sets && it.sets > 1) bits.push(`${it.sets} sets`);
  if (it.reps) bits.push(`${it.reps} reps`);
  if (it.weight) bits.push(`${it.weight} ${it.weightUnit ?? ""}`.trim());
  if (it.durationSec)
    bits.push(
      it.durationSec >= 60 && it.durationSec % 60 === 0
        ? `${it.durationSec / 60} min`
        : `${it.durationSec} s`,
    );
  if (it.perSide) bits.push("per side");
  return bits.join(" · ");
}

export function RoutineCard({ card }: { card: Card }) {
  const [editing, setEditing] = useState(false);
  if ("deleted" in card)
    return <div className="rcard gone">This routine was deleted.</div>;
  if (editing)
    return <RoutineEditor card={card} onDone={() => setEditing(false)} />;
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
            <div className="rstep">
              <div>
                <span>{it.exercise}</span>
                <span className="muted">{stepWords(it)}</span>
                {it.cues?.length ? (
                  <div className="rcues">{it.cues.join(" ")}</div>
                ) : null}
              </div>
              <div className="rpic small">
                <ExercisePicture name={it.exercise} />
              </div>
            </div>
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
  controls,
}: {
  items: Item[];
  setItems: (f: (xs: Item[]) => Item[]) => void;
  /** What each step's exercise looks like, beside it (the trainer's page). */
  picture?: (name: string) => ReactNode;
  /** Under each step's name: its picture with Redraw and Upload (the signed-in editor). */
  controls?: (name: string) => ReactNode;
}) {
  const set = (i: number, patch: Partial<Item>) =>
    setItems((xs) =>
      xs.map((x, j) => {
        if (j !== i) return x;
        const next: Item = { ...x, ...patch };
        // An empty field clears the value rather than saving undefined over it.
        for (const k of Object.keys(next) as (keyof Item)[])
          if (next[k] === undefined) delete next[k];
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
              {picture && it.exercise.trim() && (
                <div className="rpic">{picture(it.exercise)}</div>
              )}
              <input
                className="rex"
                value={it.exercise}
                placeholder="Exercise"
                onChange={(e) => set(i, { exercise: e.target.value })}
                aria-label="Exercise"
              />
            </div>
            {controls && it.exercise.trim() && controls(it.exercise)}
            <div className="rnums">
              <label>
                sets
                <input
                  inputMode="numeric"
                  value={it.sets ?? ""}
                  onChange={(e) => set(i, { sets: num(e.target.value) })}
                />
              </label>
              <label>
                reps
                <input
                  inputMode="numeric"
                  value={it.reps ?? ""}
                  onChange={(e) => set(i, { reps: num(e.target.value) })}
                />
              </label>
              <label>
                secs
                <input
                  inputMode="numeric"
                  value={it.durationSec ?? ""}
                  onChange={(e) => set(i, { durationSec: num(e.target.value) })}
                />
              </label>
              <label className="rside">
                <input
                  type="checkbox"
                  checked={!!it.perSide}
                  onChange={(e) =>
                    set(i, { perSide: e.target.checked || undefined })
                  }
                />
                per side
              </label>
            </div>
            <CuesBox cues={it.cues} onChange={(cues) => set(i, { cues })} />
            <input
              className="rnote"
              value={it.notes ?? ""}
              placeholder="Notes (optional)"
              onChange={(e) => set(i, { notes: e.target.value || undefined })}
              aria-label="Notes"
            />
            <div className="rrow-btns">
              <button
                className="ghost small"
                onClick={() => move(i, -1)}
                disabled={i === 0}
                aria-label="Move up"
              >
                ↑
              </button>
              <button
                className="ghost small"
                onClick={() => move(i, 1)}
                disabled={i === items.length - 1}
                aria-label="Move down"
              >
                ↓
              </button>
              <button
                className="ghost small"
                onClick={() => setItems((xs) => xs.filter((_, j) => j !== i))}
                aria-label="Remove step"
              >
                Remove
              </button>
            </div>
          </li>
        ))}
      </ol>
      <button
        className="ghost small"
        onClick={() => setItems((xs) => [...xs, { exercise: "" }])}
      >
        + Add a step
      </button>
    </>
  );
}

/** Cues, one per line. Kept as typed while editing; blank lines go when saved (`cleanSteps`). */
function CuesBox({
  cues,
  onChange,
}: {
  cues: string[] | undefined;
  onChange: (c: string[] | undefined) => void;
}) {
  const [text, setText] = useState((cues ?? []).join("\n"));
  return (
    <textarea
      className="rcues-edit"
      value={text}
      rows={Math.max(2, text.split("\n").length)}
      placeholder={
        "Cues, one per line\nRibs down.\nSqueeze your glutes at the top."
      }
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

function RoutineEditor({
  card,
  onDone,
}: {
  card: Extract<Card, { name: string }>;
  onDone: () => void;
}) {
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
      setError(
        e instanceof ConvexError ? String(e.data) : "Couldn't save. Try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rcard editing">
      <input
        className="rname"
        value={name}
        onChange={(e) => setName(e.target.value)}
        aria-label="Routine name"
      />
      <StepsEditor
        items={items}
        setItems={setItems}
        controls={(name) => <PictureControls name={name} />}
      />
      {error && <p className="error">{error}</p>}
      <div className="rcard-foot">
        {confirmDelete ? (
          <span className="rdelete">
            Delete {card.name}?{" "}
            <button
              className="small danger"
              onClick={() => remove({ routineId: card._id })}
            >
              Delete
            </button>
            <button
              className="ghost small"
              onClick={() => setConfirmDelete(false)}
            >
              Keep
            </button>
          </span>
        ) : (
          <button
            className="ghost small"
            onClick={() => setConfirmDelete(true)}
          >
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

/**
 * A step's picture in the routine editor, with Redraw (convex/images.ts, redrawPicture: a new
 * drawing that avoids what they say is wrong) and Upload (their own picture, which
 * images.usePicture checks shows the exercise before it replaces the shared one).
 */
function PictureControls({ name: typed }: { name: string }) {
  // The name a second after it stops changing: each lookup of a new name may draw a picture.
  const [name, setName] = useState(typed);
  useEffect(() => {
    const t = setTimeout(() => setName(typed), 1000);
    return () => clearTimeout(t);
  }, [typed]);
  const redraw = useMutation(api.images.redrawPicture);
  const uploadUrl = useMutation(api.images.pictureUploadUrl);
  const usePicture = useAction(api.images.usePicture);
  const live = useQuery(api.images.current, { name });
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const errText = (e: unknown) =>
    e instanceof ConvexError
      ? String((e.data as any)?.message ?? e.data)
      : "That didn't work. Try again.";

  async function draw() {
    setAsking(false);
    setStatus(null);
    try {
      await redraw({
        name,
        ...(problem.trim() ? { problem: problem.trim() } : {}),
      });
      setProblem("");
    } catch (e) {
      setStatus(errText(e));
    }
  }

  async function upload(f: File) {
    setStatus("Checking your picture…");
    try {
      const blob = await shrink(f);
      const url = await uploadUrl({});
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": blob.type },
        body: blob,
      });
      const { storageId } = await r.json();
      const res = await usePicture({ name, file: storageId });
      setStatus(res.ok ? null : `Not used: ${res.wrong}`);
    } catch (e) {
      setStatus(errText(e));
    }
  }

  return (
    <div className="rpic-edit">
      <ExercisePicture name={name} />
      <div className="rpic-btns">
        <button
          className="ghost small"
          disabled={live?.fixing}
          onClick={() => setAsking((a) => !a)}
        >
          Redraw
        </button>
        <button
          className="ghost small"
          onClick={() => fileRef.current?.click()}
        >
          Upload
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void upload(f);
          }}
        />
      </div>
      {asking && (
        <div className="rpic-ask">
          <input
            value={problem}
            placeholder="What's wrong with it? (optional)"
            onChange={(e) => setProblem(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void draw()}
            autoFocus
          />
          <button className="small" onClick={() => void draw()}>
            Draw
          </button>
        </div>
      )}
      {(live?.fixing || status) && (
        <div className="rpic-status">
          {live?.fixing ? "Drawing a new picture… about half a minute" : status}
        </div>
      )}
    </div>
  );
}

/** A photo from the phone, at most 1024 pixels on a side as JPEG, so the upload and the check stay small. */
async function shrink(f: File): Promise<Blob> {
  const img = await createImageBitmap(f);
  const scale = Math.min(1, 1024 / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  return await new Promise((r, x) =>
    c.toBlob((b) => (b ? r(b) : x(new Error("no image"))), "image/jpeg", 0.85),
  );
}
