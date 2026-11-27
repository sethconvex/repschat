// The coach's turn rules (convex/inbox/handlers.ts) against a fake `t`: each case checks the
// calls `on` makes on `t` and the app writes it asks for. What the engine does with those calls
// (committing a draft or refusing it as stale, adding words after the running answer, one call
// per advance) is tested against the real engine in tests/handlers.engine.test.ts.

import { describe, expect, test } from "vitest";
import { ACK, DRAFT_AHEAD_MS, followUpKey, on, onStep, type Ctx, type Event, type Input, type StepEnd, type Thread } from "../convex/inbox/handlers";

const T0 = 1_000_000;

type State = {
  routine?: ReturnType<Ctx["routine"]>;
  mark?: boolean;
  clockAt?: number;
  replying?: boolean;
  /** The call going into the thread: when it started and what the client heard of it. */
  running?: { since: number; heard: number } | null;
  lastMessageAt?: number | null;
  lastAnswerAt?: number | null;
  now?: number;
  held?: { handle: string; at: number; said?: boolean } | null;
  /** Drafts that can still be committed. */
  drafts?: Array<{ key: string; user?: string }>;
  /** `draft` refuses (a call runs), or `commit` refuses (the draft is stale). */
  draftRefused?: boolean;
  commitRefused?: boolean;
};

function setup(state: State = {}) {
  const ops: string[] = [];
  const writes: string[] = [];
  const drafts = [...(state.drafts ?? [])];
  const ctx: Ctx = {
    routine: () => state.routine ?? null,
    startMark: () => !!state.mark,
    clockSince: (at) => state.clockAt !== undefined && state.clockAt > at,
    replyOptions: () => ({ model: "turn" }),
    followUpOptions: () => ({ model: "followUp" }),
    held: () => state.held ?? null,
    setHeld: (h) => {
      state.held = h;
      writes.push(h ? `held ${h.handle} at ${h.at}${h.said ? " said" : ""}` : "held none");
    },
    setTurn: (id, kept) => void writes.push(`turn ${id}${kept === undefined ? "" : kept ? " kept" : " not kept"}`),
    setStartMark: (ack) => {
      writes.push(ack ? `startMark then ${ack}` : "startMark");
      state.mark = true;
    },
    dropStartMark: () => {
      writes.push("dropMark");
      state.mark = false;
    },
    routineDone: (step) => void writes.push(step === undefined ? "routineDone" : `routineDone from step ${step}`),
    classify: (m) => void writes.push(`classify ${m.text}`),
  };
  const t: Thread = {
    threadId: "th",
    get now() {
      return state.now ?? T0;
    },
    reply: (o = {}) => void ops.push(`reply ${o.model}${o.appState ? " with note" : ""}`),
    say: (text) => void ops.push(`say ${text}`),
    truncate: () => void ops.push("stop"),
    later: (delay, e) => void ops.push(`later ${delay} ${e.type}`),
    draft: (key, o = {}) => {
      if (state.draftRefused) return false;
      ops.push(`draft ${key} ${o.model}${o.user ? ` "${o.user}"` : ""}${o.appState ? " with note" : ""}`);
      drafts.push({ key, ...(o.user ? { user: o.user } : {}) });
      return true;
    },
    commit: (key) => {
      const ok = !state.commitRefused && drafts.some((d) => d.key === key);
      ops.push(`commit ${key}${ok ? "" : " refused"}`);
      return ok;
    },
    drop: (key) => void ops.push(`drop ${key}`),
    get drafts() {
      return drafts.map((d) => ({ ...d, since: T0 - 500, done: false }));
    },
    get running() {
      return state.running ? { n: 1, ...state.running } : null;
    },
    get replying() {
      return !!state.replying || !!state.running;
    },
    get lastMessageAt() {
      return state.lastMessageAt ?? null;
    },
    get lastAnswerAt() {
      return state.lastAnswerAt ?? null;
    },
  };
  // An `Event` goes to `on` as the engine hands it over: `{ event: { type, ...fields } }`. An
  // answer goes to `onStep`, as the engine's `onStepEnd` gets it.
  const run = async (input: Input | Event | { answer: StepEnd }) => {
    if ("answer" in input) return onStep(ctx, input.answer);
    if (typeof (input as Event).event === "string") {
      const { event, ...fields } = input as Event;
      return on(ctx, t, { event: { type: event, ...fields } } as Input);
    }
    return on(ctx, t, input as Input);
  };
  return { ops, writes, state, run };
}
const words = (text: string, id = `c-${text}`): Input => ({ text, id });
const partial = (text: string, id: string): Event => ({ event: "partial", id, text });
const answer = (tools: string[] = [], more = false): { answer: StepEnd } => ({ answer: { n: 0, text: "Done.", tools, more, open: 0 } });

describe("a message", () => {
  test("starts the turn's reply, and the classifier", async () => {
    const { ops, writes, run } = setup();
    await run(words("ok starting my plank"));
    expect(ops).toEqual(["reply turn"]);
    expect(writes).toEqual(["turn c-ok starting my plank", "classify ok starting my plank"]);
  });

  test("with a start already marked: no classifier", async () => {
    const { writes, run } = setup({ mark: true });
    await run(words("go"));
    expect(writes).not.toContain("classify go");
  });
});

describe("partial words", () => {
  test("a pause drafts a reply to the words so far, under the final words' id", async () => {
    const { ops, writes, run } = setup();
    await run(partial("log ten", "D"));
    expect(ops).toEqual(['draft D turn "log ten"']);
    expect(writes).toEqual(["turn D"]);
  });

  test("the same words again keep the draft that runs", async () => {
    const { ops, run } = setup({ drafts: [{ key: "D", user: "log ten" }] });
    await run(partial("log ten", "D"));
    expect(ops).toEqual([]);
  });

  test("newer words replace the draft under the same id", async () => {
    const { ops, run } = setup({ drafts: [{ key: "D", user: "log ten" }] });
    await run(partial("log ten pushups", "D"));
    expect(ops).toEqual(['draft D turn "log ten pushups"']);
  });

  test("final words the same in letters and digits: the draft is the reply, and the classifier still hears them", async () => {
    const { ops, writes, run } = setup({ drafts: [{ key: "D", user: "log ten push-ups" }] });
    await run(words("Log ten pushups.", "D"));
    expect(ops).toEqual(["commit D"]);
    expect(writes).toEqual(["turn D kept", "classify Log ten pushups."]);
  });

  test("different final words: the draft goes and the words get a reply", async () => {
    const { ops, writes, run } = setup({ drafts: [{ key: "D", user: "log ten" }] });
    await run(words("log ten pushups", "D"));
    expect(ops).toEqual(["drop D", "reply turn"]);
    expect(writes).toContain("turn D not kept");
  });

  test("the engine refuses a stale draft: the words get a reply", async () => {
    const { ops, run } = setup({ drafts: [{ key: "D", user: "log ten" }], commitRefused: true });
    await run(words("log ten", "D"));
    expect(ops).toEqual(["commit D refused", "drop D", "reply turn"]);
  });
});

describe("words while the coach works", () => {
  test("before anything played and within 1.5 s of the reply's start: stop and reply to all the words", async () => {
    const { ops, run } = setup({ running: { since: T0 - 300, heard: 0 } });
    await run(words("stop"));
    expect(ops).toEqual(["stop", "reply turn"]);
  });

  test("once the coach is audible: a reply after its answer, nothing stopped", async () => {
    const { ops, run } = setup({ running: { since: T0 - 300, heard: 40 } });
    await run(words("and then?"));
    expect(ops).toEqual(["reply turn"]);
  });

  test("long after the reply started: a reply after its answer, nothing stopped", async () => {
    // The last words came just now, but the reply is for something older (a countdown's end).
    const { ops, run } = setup({ running: { since: T0 - 2_000, heard: 0 }, lastMessageAt: T0 - 300 });
    await run(words("and then?"));
    expect(ops).toEqual(["reply turn"]);
  });
});

describe("the fast classifier's 'starting'", () => {
  test("before the coach answered: a mark with 'Starting.'", async () => {
    const { ops, writes, run } = setup({ lastMessageAt: T0 - 500, lastAnswerAt: T0 - 5_000 });
    await run({ event: "starting", clientId: "c-go" });
    expect(writes).toEqual([`startMark then ${ACK}`]);
    expect(ops).toEqual([]);
  });

  test("after the coach answered: a silent mark", async () => {
    const { writes, run } = setup({ lastMessageAt: T0 - 500, lastAnswerAt: T0 - 100 });
    await run({ event: "starting", clientId: "c-ok" });
    expect(writes).toEqual(["startMark"]);
  });

  test("while the coach is audible: a silent mark", async () => {
    const { writes, run } = setup({ running: { since: T0 - 800, heard: 10 }, lastMessageAt: T0 - 500 });
    await run({ event: "starting", clientId: "c-ok" });
    expect(writes).toEqual(["startMark"]);
  });

  test("the reply already started a clock for these words: nothing", async () => {
    const { ops, writes, run } = setup({ lastMessageAt: T0 - 500, clockAt: T0 - 100 });
    await run({ event: "starting", clientId: "c-go" });
    expect([...ops, ...writes]).toEqual([]);
  });

  test("a mark already, or a routine: nothing", async () => {
    for (const s of [{ mark: true }, { routine: { status: "countdown" as const, ownClock: false } }]) {
      const { ops, writes, run } = setup(s);
      await run({ event: "starting", clientId: "c-go" });
      expect([...ops, ...writes]).toEqual([]);
    }
  });
});

describe("a turn's end and the start mark", () => {
  test("a clock took the mark: nothing", async () => {
    const { ops, writes, run } = setup({ mark: false });
    await run(answer(["startTimer"]));
    expect([...ops, ...writes]).toEqual([]);
  });

  test("the turn ended with no clock: the mark goes", async () => {
    const { ops, writes, run } = setup({ mark: true });
    await run(answer(["logSet"]));
    expect(writes).toEqual(["dropMark"]);
    expect(ops).toEqual([]);
  });

  test("an answer the turn goes on from (more: true): the mark stays", async () => {
    const { writes, run } = setup({ mark: true });
    await run(answer(["lookUpExercise"], true));
    expect(writes).toEqual([]);
  });

  test("no mark: nothing, and no reply", async () => {
    const { ops, writes, run } = setup();
    await run(answer());
    expect([...ops, ...writes]).toEqual([]);
  });
});

describe("app events", () => {
  test("'done' while a routine waits moves the routine on", async () => {
    const { writes, run } = setup({ routine: { status: "waiting", ownClock: false } });
    await run({ event: "finished", clientId: "c" });
    expect(writes).toEqual(["routineDone"]);
  });

  test("'done' moves the routine on only from the step it was said on", async () => {
    const { writes, run } = setup({ routine: { status: "waiting", ownClock: false } });
    await run({ event: "finished", clientId: "c", step: 1 });
    expect(writes).toEqual(["routineDone from step 1"]);
  });

  test("a cue is a plain say", async () => {
    const { ops, run } = setup({ replying: true });
    await run({ event: "cue", text: "Ten seconds." });
    expect(ops).toEqual(["say Ten seconds."]);
  });
});

describe("a countdown's follow-up", () => {
  const endsAt = T0 + DRAFT_AHEAD_MS;
  const key = followUpKey("T");
  const held = { handle: "T", at: endsAt };

  test("8 s before the end: the follow-up is drafted, and the end comes back as timeUp", async () => {
    const { ops, writes, run } = setup();
    await run({ event: "endingSoon", handle: "T", endsAt, line: "Time!", note: "<app_event>...</app_event>" });
    expect(ops).toEqual([`draft ${key} followUp with note`, `later ${DRAFT_AHEAD_MS} timeUp`]);
    expect(writes).toEqual([`held T at ${endsAt}`]);
  });

  test("'Ten seconds.' in between: a say, which leaves the draft good", async () => {
    const { ops, writes, run } = setup({ held, drafts: [{ key }] });
    await run({ event: "cue", text: "Ten seconds." });
    expect(ops).toEqual(["say Ten seconds."]);
    expect(writes).toEqual([]);
  });

  test("at the end: 'Time!', then the draft, and the app's end adds nothing", async () => {
    for (const order of [["timeUp", "outcome"], ["outcome", "timeUp"]]) {
      const { ops, writes, run } = setup({ held, drafts: [{ key }] });
      for (const e of order) await run(e === "timeUp" ? { event: "timeUp", handle: "T", line: "Time!" } : { event: "outcome", handle: "T", text: "Time!", inRoutine: false });
      expect(ops).toEqual(["say Time!", `commit ${key}`]);
      expect(writes).toEqual([`held T at ${endsAt} said`]);
    }
  });

  test("the draft is gone at the end (it failed): 'Time!' and a model call", async () => {
    const { ops, run } = setup({ held });
    await run({ event: "timeUp", handle: "T", line: "Time!" });
    expect(ops).toEqual(["say Time!", `commit ${key} refused`, "reply followUp"]);
  });

  test("the coach is talking near the end: no draft, and the end gets a reply", async () => {
    const { ops, run } = setup({ draftRefused: true });
    await run({ event: "endingSoon", handle: "T", endsAt, line: "Time!", note: "" });
    expect(ops).toEqual([]);
    await run({ event: "outcome", handle: "T", text: "Time!", inRoutine: false });
    expect(ops).toEqual(["say Time!", "reply turn"]);
  });

  test("words after the end's line: the committed follow-up stays the end's reply", async () => {
    const { ops, writes, run } = setup({ held: { ...held, said: true } });
    await run(words("thanks"));
    await run({ event: "outcome", handle: "T", text: "Time!", inRoutine: false });
    expect(ops).toEqual(["reply turn"]);
    expect(writes).not.toContain("held none");
  });

  test("they spoke before the end: the draft is dropped, and the end gets a reply", async () => {
    const { ops, run } = setup({ held, drafts: [{ key }] });
    await run(words("how much longer"));
    await run({ event: "timeUp", handle: "T", line: "Time!" });
    await run({ event: "outcome", handle: "T", text: "Time!", inRoutine: false });
    expect(ops).toEqual([`drop ${key}`, "reply turn", "say Time!", "reply turn"]);
  });

  test("the end moved: the draft is dropped; another countdown's move changes nothing", async () => {
    const { ops, run } = setup({ held, drafts: [{ key }] });
    await run({ event: "endMoved", handle: "U" });
    expect(ops).toEqual([]);
    await run({ event: "endMoved", handle: "T" });
    expect(ops).toEqual([`drop ${key}`]);
  });

  test("in a routine: only the end, since the routine says what's next", async () => {
    const { ops, run } = setup();
    await run({ event: "outcome", handle: "T", text: "Time!", inRoutine: true });
    expect(ops).toEqual(["say Time!"]);
  });
});
