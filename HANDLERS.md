# The coach's turn rules: `on` compared with decide

`convex/inbox/handlers.ts` holds the rules from `convex/inbox/decide.ts` as one function, `on(ctx, t, input)`, for the engine's `on` option in `@convex-dev/agent/log` (build cb4e7d49, `docs/event-log.mdx`). The engine runs it once per input inside the `advance` that writes the thread, and applies the calls on `t` when it returns. `convex/inbox/rules.ts` builds `ctx` from the app's tables. handlers.ts imports only the engine's types and its `isMessage` and `isTurnDone` guards, so `tests/handlers.test.ts` runs it against a fake `t` (26 cases). `tests/handlers.engine.test.ts` runs the same rules through the real engine with scripted models (16 cases).

`convex/inbox/routineWorkflow.ts` replaces the routine clock in `routineRun.ts` with a Convex Workflow, including pause and resume. `tests/routineWorkflow.test.ts` drives whole routines through it with fake timers.

| File | Lines | Code lines |
| --- | --- | --- |
| `convex/inbox/handlers.ts` | 180 | 98 |
| `convex/inbox/rules.ts` (the app's tables for `on`) | 109 | 90 |
| `convex/inbox/decide.ts` | 473 | 313 |
| `convex/inbox/routineWorkflow.ts` (replaces the 472-line clock in `routineRun.ts`) | 186 | 140 |

## The rules

A user says "log ten pushups" and pauses. The page sends the words with `partial: true`, and `on` calls `t.reply(replyOptions)`, which starts a speculative race of Haiku and Sonnet. When the final words match, the engine keeps it and `on` gets the message with `kept: true`, so it does nothing more. Other final words get `t.reply()`. If the coach is replying, hasn't played anything (`t.heard === 0`) and its model call started under 1.5 s ago (`t.replyingSince`), `on` calls `t.stop()` first, so "wait", "stop", "ok go" get one answer.

The fast classifier sends `starting` when the words start an exercise. `on` marks the start, with "Starting." only while `t.lastAnswerAt` is older than `t.lastMessageAt`, and drops the mark at the next `turnDone` if no clock took it.

A countdown's follow-up starts 15 s before the end (`endingSoon`) as `t.reply({ at, early })`, with `at` 500 ms after the end, and `t.later` at the end's moment says "Time!" (`timeUp`). "Ten seconds." is only a `say`, so the held call keeps running. Words before the end cancel the follow-up, and the end then gets a reply of its own.

## What cb4e7d49 removed

On 55d5374e, `on` read the thread's newest messages to learn whether the coach had answered and whether a speculative reply was kept, and polled every 2 s with `t.later` to drop a start mark. `t.lastAnswerAt`, `kept` and `turnDone` replaced all three. Thinking per model moved from model middleware into each race entry's `providerOptions`. `pickReply` reads the race's `messageId` in place of matching the prompt's last text. The follow-up starts 15 s before the end in place of 8 s, now that a `say` leaves a held call running.

## Rules that are still awkward

**Jev's pick is a second lookup.** `hear.ts` asks Jev during transcription and saves the pick under the words' client id, and `pickReply` reads it back by `messageId`. When nothing is saved under the id yet, as in the latency runs, `pickReply` asks Jev itself. The pick took a median 151 ms inside the race on dev, and it never held a turn back.

**The end's line needs its own wake.** The app's `outcome` for a countdown's end comes from its workflow, and a held follow-up can show before it lands. `timeUp` puts the line in from a `t.later` wake instead, and the hold row remembers it was said so the app's `outcome` adds nothing. A late wake can still lose to the held call (gap 14 in PRESSURE-TEST.md), so `timeUp` leaves the line out when it runs past the follow-up's `at`.

**A routine step's "done or timeout" is built by hand.** `awaitEvent` has no timeout. Each step creates its own event and keeps the id on the run row. Its scheduled end, "done", skip and stop all call `endStep`, which sends the event only while the id is still there. The same design makes pause easy: pause cancels the scheduled end and keeps the time left, and the workflow never knows.

## What the API could still add

1. `publish` waiting for a `t.later` wake due at or before a held call's `at` (gap 14). That would remove the 500 ms offset and the late-wake check in `timeUp`.
2. Keeping a speculative reply when only `seen:` records were appended since the partial words (gap 12).
3. Matching partial and final words on letters and digits (gap 9). That would remove the page's text swap in `web/src/talk.ts`.

## A bug the tests found in both specs

`same()` compared words after stripping punctuation, so "Start a two-minute plank." didn't match the draft "start a two minute plank", and the speculative reply was thrown away. Both specs compared letters and digits only after the fix, so "push-ups" matches "pushups" and "two-minute" matches "two minute". The engine compares trimmed text, so the page sends the partial's own text when they match that way (gap 9).

## decide.ts features `on` didn't need

- **Forks.** The fast classifier is an action that sends events. Speculation is the engine's partial reply.
- **Adoption checks.** The engine keeps or drops the speculative reply; `on` reads `kept`.
- **Engine holds and expiry.** The engine holds an early reply until its `at`; the app keeps which countdown it's for.
- **Effect tags and wake items.** Events carry the handle; `t.later` covers the wake-up.
