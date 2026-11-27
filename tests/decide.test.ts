// The coach's turn rules (convex/inbox/decide.ts) as a plain function: the pressure cases that
// are about the rules, run without the engine.

import { describe, expect, test } from "vitest";
import { ACK, PREPARE_AHEAD_MS, rules, type App, type Decision, type Item, type Running, type State } from "../convex/inbox/decide";

const T0 = 1_000_000;
type S = State & { app: App };
function state(over: Partial<State> = {}, app: Partial<App> = {}): S {
  return {
    threadId: "th",
    userId: "u",
    now: T0,
    head: 4,
    recent: [],
    running: [],
    finished: [],
    lastAnswer: null,
    handles: [],
    held: [],
    ...over,
    app: { routine: null, startMark: null, jev: {}, models: { fast: "haiku", strong: "sonnet", classifier: "haiku-fast" }, timers: {}, clockStarted: false, ...app },
  };
}
let n = 0;
const user = (text: string, extra: Partial<Item> = {}): Item => ({ id: `u${n++}`, at: T0, kind: "user", text, clientId: `c${n}`, ...extra }) as Item;
const result = (effect: string, purpose: Running["purpose"], text: string, calls: any[] = [], extra: Partial<Item> = {}): Item =>
  ({ id: `r${n++}`, at: T0, kind: "result", effect, purpose, answer: { text, calls }, model: "m", tokens: { input: 100, output: 20 }, ...extra }) as Item;
const running = (effect: string, purpose: Running["purpose"], extra: Partial<Running> = {}): Running => ({ effect, purpose, at: 4, model: "m", forItems: [], assumes: [], startedAt: T0 - 100, streamedChars: 0, ...extra });
/** The rules over a test state, with the writes as the effects they become. */
const decide = (s: S, inbox: Item[]) => {
  const { writes, ...d } = rules(s, s.app, inbox);
  return { ...d, start: [...d.start, ...writes.map((fn) => ({ kind: "write", fn }) as any)] } as Decision;
};
const models = (d: Decision) => d.start.filter((e) => e.kind === "model").map((e: any) => e.purpose);
const lines = (d: Decision) => d.append.filter((e) => e.role === "line").map((e: any) => e.text);

describe("the fast fork and the main call", () => {
  test("a message starts both, routed by Jev", () => {
    const u = user("ok starting my plank");
    const d = decide(state({}, { jev: { [(u as any).clientId]: { strong: true, p: 0.9 } } }), [u]);
    expect(models(d)).toEqual(["main", "fast"]);
    expect((d.start[0] as any).model).toBe("sonnet");
  });

  test("fast finishes first: one mark and one 'Starting.', then the main answer is still adopted", () => {
    const s = state({ running: [running("M", "main"), running("F", "fast")] });
    const d1 = decide(s, [result("F", "fast", "", [{ id: "x", name: "startingNow", input: {} }])]);
    expect(d1.start).toEqual([{ kind: "write", fn: "startMark" }]);
    expect(lines(d1)).toEqual([ACK]);
    // "Starting." moved the head; the main call's answer is adopted anyway (lines only since).
    const s2 = state({ head: 5, recent: [{ pos: 4, role: "line", at: T0 }], running: [running("M", "main")] }, { startMark: { at: T0 } });
    const d2 = decide(s2, [result("M", "main", "Go.", [{ id: "t", name: "startTimer", input: { seconds: 30 } }])]);
    expect(d2.append.map((e) => e.role)).toEqual(["adopt"]);
    expect(models(d2)).toEqual([]); // spoke and started a countdown: no follow-up call
  });

  test("main finishes first and starts the countdown: the fast fork then does nothing", () => {
    const s = state({ running: [running("F", "fast")] }, { clockStarted: true });
    const d = decide(s, [result("F", "fast", "", [{ id: "x", name: "startingNow", input: {} }])]);
    expect(d.start).toEqual([]);
    expect(d.append).toEqual([]);
  });

  test("both in one batch, either order: one clock, and 'Starting.' only before the reply", () => {
    const main = () => result("M", "main", "Go.", [{ id: "t", name: "startTimer", input: { seconds: 30 } }]);
    const fast = () => result("F", "fast", "", [{ id: "x", name: "startingNow", input: {} }]);
    const s = () => state({ running: [running("M", "main"), running("F", "fast")] });
    // Fast first: the mark (the countdown in the main answer counts from it) and "Starting.",
    // then the answer.
    const a = decide(s(), [fast(), main()]);
    expect(a.start.filter((e) => e.kind === "write")).toHaveLength(1);
    expect(a.append.map((e: any) => e.text ?? e.role)).toEqual([ACK, "adopt"]);
    // Main first: its countdown is the clock. No mark, nothing said after the reply.
    const b = decide(s(), [main(), fast()]);
    expect(b.start.filter((e) => e.kind === "write")).toHaveLength(0);
    expect(b.append.map((e: any) => e.text ?? e.role)).toEqual(["adopt"]);
  });

  test("'done' while a routine waits moves the routine on", () => {
    const s = state({ running: [running("M", "main"), running("F", "fast")] }, { routine: { status: "waiting", ownClock: false } });
    const d = decide(s, [result("F", "fast", "", [{ id: "x", name: "finishedThis", input: {} }])]);
    expect(d.start).toEqual([{ kind: "write", fn: "routineNext" }]);
  });
});

describe("speculation on drafts", () => {
  test("a draft starts a 'next' fork; matching final words adopt it with them", () => {
    const draft = { id: "d1", at: T0, kind: "draft", text: "log ten pushups", draftId: "D", clientId: "c" } as Item;
    expect(models(decide(state(), [draft]))).toEqual(["next"]);
    const fork = running("N", "next", { draftId: "D", assumes: [{ role: "user", text: "log ten pushups", clientId: "c", itemId: "d1" }] });
    const final = user("Log ten push-ups.", { draftId: "D" } as any);
    // The final words arrive first: held a moment for the fork's answer.
    const d1 = decide(state({ running: [fork] }), [final]);
    expect(d1.hold.map((h) => h.itemId)).toEqual([final.id]);
    // Then the answer: adopted strictly, with the draft's words; the final message is settled.
    const d2 = decide(state({ running: [fork] }), [result("N", "next", "Logged ten."), { ...final, held: true } as Item]);
    expect(d2.append).toEqual([{ role: "adopt", effect: "N", at: 4, assumes: fork.assumes, strict: true }]);
    expect(d2.drop).toContain(final.id);
    expect(models(d2)).toEqual([]);
  });

  test("stale: a timer cue was recorded after the fork started, so it isn't adopted", () => {
    const fork = running("N", "next", { draftId: "D", assumes: [{ role: "user", text: "how long left", clientId: "c", itemId: "d1" }] });
    const s = state({ head: 5, recent: [{ pos: 4, role: "line", at: T0 }], running: [fork] });
    const d = decide(s, [result("N", "next", "Twenty seconds."), user("how long left", { draftId: "D" } as any)]);
    expect(d.append.map((e) => e.role)).toEqual(["user"]);
    expect(models(d)).toEqual(["main", "fast"]);
    expect(d.wasted).toBe(120);
  });

  test("two forks on different models race: exactly one is adopted", () => {
    const assumes = [{ role: "user" as const, text: "what's next", clientId: "c", itemId: "d1" }];
    const s = state({ running: [running("A", "next", { draftId: "D", assumes, model: "haiku" }), running("B", "next", { draftId: "D", assumes, model: "sonnet" })] });
    const d = decide(s, [result("A", "next", "Lunges."), result("B", "next", "Lunges, three sets."), user("what's next", { draftId: "D" } as any)]);
    expect(d.append.filter((e) => e.role === "adopt").map((e: any) => e.effect)).toEqual(["A"]);
    expect(d.drop).toContain(d.drop.find((id) => id.startsWith("r")));
    expect(models(d)).toEqual([]);
  });

  test("different final words: the fork is cancelled and the words get a main call", () => {
    const fork = running("N", "next", { draftId: "D", assumes: [{ role: "user", text: "log ten", clientId: "c", itemId: "d1" }] });
    const d = decide(state({ running: [fork] }), [user("log ten squats at 135", { draftId: "D" } as any)]);
    expect(d.start).toContainEqual({ kind: "cancel", effect: "N" });
    expect(models(d)).toEqual(["main", "fast"]);
  });
});

describe("merging quick messages", () => {
  test("'wait', 'stop', 'ok go' in one batch: one main call answers all three", () => {
    const d = decide(state(), [user("wait"), user("stop"), user("ok go")]);
    expect(d.append.map((e: any) => e.text)).toEqual(["wait", "stop", "ok go"]);
    expect(models(d).filter((p) => p === "main")).toHaveLength(1);
    expect((d.start.find((e: any) => e.purpose === "main") as any).forItems).toHaveLength(3);
  });

  test("words just after a call started that hasn't spoken: it's cancelled and one call answers both", () => {
    const d = decide(state({ running: [running("M", "main", { startedAt: T0 - 400 })] }), [user("ok go")]);
    expect(d.start).toContainEqual({ kind: "cancel", effect: "M" });
    expect(models(d)).toEqual(["main"]);
  });

  test("words after the coach began talking wait for its answer, then go in the next call", () => {
    const m = running("M", "main", { streamedChars: 40 });
    const u = user("and then?");
    const d1 = decide(state({ running: [m] }), [u]);
    expect(d1.hold.map((h) => h.itemId)).toEqual([u.id]);
    const d2 = decide(state({ running: [m] }), [result("M", "main", "Squats first."), { ...u, held: true } as Item]);
    expect(d2.append.map((e) => e.role)).toEqual(["adopt", "user"]);
    expect(models(d2)).toContain("main");
  });
});

describe("the follow-up written ahead", () => {
  const timers = { T: { endsAt: T0 + 60_000, inRoutine: false } };
  test("a countdown asks to be woken before its end", () => {
    const d = decide(state({ running: [running("M", "main")] }), [result("M", "main", "Go.", [{ id: "T", name: "startTimer", input: { seconds: 60 } }])]);
    expect(d.start).toContainEqual({ kind: "wake", at: T0 + 60_000 - PREPARE_AHEAD_MS, reason: "prepareFollowUp", handle: "T" });
  });

  test("written ahead, held, then recorded with the countdown's outcome: no model call", () => {
    const d1 = decide(state({}, { timers }), [{ id: "w", at: T0, kind: "wake", reason: "prepareFollowUp", handle: "T" } as Item]);
    expect(models(d1)).toEqual(["followUp"]);
    const f = running("F", "followUp", { handle: "T", startedAt: T0 });
    const r = result("F", "followUp", "Nice hold. Rest a minute.", [], { handle: "T" } as any);
    const d2 = decide(state({ running: [f] }, { timers }), [r]);
    expect(d2.hold).toEqual([{ itemId: r.id, until: T0 + 65_000 }]);
    const out = { id: "o", at: T0 + 60_000, kind: "outcome", handle: "T", tool: "startTimer", result: { status: "ended" } } as Item;
    const d3 = decide(state({ held: [{ item: { ...r, held: true } as Item, until: T0 + 65_000 }], finished: [f] }, { timers }), [{ ...r, held: true } as Item, out]);
    expect(d3.append.map((e: any) => e.role + ":" + (e.text ?? ""))).toEqual(["outcome:", "line:Nice hold. Rest a minute."]);
    expect(models(d3)).toEqual([]);
  });

  test("they spoke after it was written: dropped, and the outcome gets a model call", () => {
    const f = running("F", "followUp", { handle: "T", startedAt: T0 - 5_000 });
    const d = decide(state({ running: [f], recent: [{ pos: 4, role: "user", at: T0 - 1_000 }] }, { timers }), [result("F", "followUp", "Nice.", [], { handle: "T" } as any)]);
    expect(d.drop).toHaveLength(1);
    expect(d.wasted).toBe(120);
  });
});

describe("prompt shape", () => {
  test("an app line between a tool call and its result waits for the result", () => {
    const line = { id: "l", at: T0, kind: "line", text: "Ten seconds.", source: "timer" } as Item;
    const d = decide(state({ lastAnswer: { spoke: true, open: ["call1"] } }), [line]);
    expect(d.append).toEqual([]);
    expect(d.hold.map((h) => h.itemId)).toEqual(["l"]);
  });

  test("stop cancels the main call at what they heard and any speculation", () => {
    const d = decide(state({ running: [running("M", "main"), running("N", "next", { draftId: "D" })] }), [{ id: "s", at: T0, kind: "stop", heard: 12 } as Item]);
    expect(d.start).toEqual([{ kind: "cancel", effect: "M", heard: 12 }, { kind: "cancel", effect: "N" }]);
  });
});
