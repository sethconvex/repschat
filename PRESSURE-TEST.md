# Pressure test: the coach on the event-log engine

The first part is the baseline: the coach's conversation loop ported to engine build `d920869a` (the inbox build, before decide). Then the port to the thread build `054f245c`, with the turn rules in `convex/inbox/handlers.ts`. The last section is the port to the simple build `cb4e7d49`, where the code now is. The port is on branch `inbox-engine`. The engine is unpatched in `vendor/`.

Every input goes through the engine's inbox, and only `advance` writes the thread. The old queue and turn rows (`turns.ts`, `turnSpeech.ts`, `fast.ts`) are deleted. Timers, stopwatches, phone requests and `sayIf` are handle tools completed by `coach.complete` from a mutation (`convex/inbox/handles.ts`). Stop calls `truncate` at the character the user heard, then `stop`. The web page reads through `useThread`. iOS is not ported, so nothing here was deployed to grand-loris-783.

Tests run the real coach backend in convex-test with a scripted model (`tests/harness.ts`):

```
npx vitest run tests/pressure.test.ts tests/long.test.ts tests/decide.test.ts   # pass
npx vitest run tests/engine-bugs.test.ts                                          # fails until the engine is fixed
```

## Engine bugs

**The thread view shows a barge-in above the answer it interrupted.** Fixed in `054f245c`: the repro passes there. The user says "what's first?", and while the answer streams they say "actually lunges". The next prompt has the right order: question, answer, "actually lunges". `coach.messages` puts "actually lunges" before the answer, so the screen and the model disagree about what was said when. Repro: `tests/engine-bugs.test.ts`.

```
  "user: what's first?",
- "assistant: Squats today. Keep your chest up and go slow.",
  "user: actually lunges",
+ "assistant: Squats today. Keep your chest up and go slow.",
  "assistant: Okay, lunges instead.",
```

No other engine bug turned up. The case that hung ("stop while a countdown runs, then a new message right away") was an app bug, described next.

## App bugs the engine exposed

**A stopped model call never ended its action.** The app's budget middleware (`metered` in `convex/budget.ts`) settled the call's cost in a `TransformStream`'s `flush`. When `stop` aborts the stream, `flush` never runs, so the settlement promise never resolved and the `callModel` action waited until it timed out. The old loop never aborted a stream, so this never showed up. In the test, the hung action left a fake timer running, so `settle()` never returned. The fix reads the stream through a `ReadableStream` with a `cancel` handler, which settles on either end. Any app whose middleware taps the stream will hit this, so it belongs in the engine's docs.

**A stopped call and the next one can share one `inflight` entry.** The engine's `model` option gets only `(ctx, { threadId, userId })`, so the app wraps `callModel` to learn `n` and keeps a `Map` keyed by thread (`convex/inbox/coach.ts`). After a stop, the aborted call 0 can still be finishing when call 1 starts. Call 0's `finally` then deletes call 1's entry, and call 1's cost settlement goes unwaited. The decide engine's per-call arguments remove the wrapper and this bug with it.

One thing I couldn't explain: while that action hung, convex-test listed the app's scheduled `advance` as `inProgress` forever. A direct `advance` call finished at once.

## What each case did

| Case | Result |
| --- | --- |
| User talks while a countdown runs | Answered at once; the countdown's end answered later. 4 model calls (old loop: 3). |
| User talks while the answer streams | The answer finishes, then one call answers the new words. Prompt order right; view order wrong (bug above). |
| Countdown ends during a model call | Delivered after that call, as a status call and result. Set logged once. |
| Two handles end in one transaction | One model call answers both. 3 calls in total. |
| Two handles end 50 ms apart while idle | Each gets its own model call. 4 calls in total. |
| Double-tapped send (same `clientMsgId`) | One message, one model call. |
| The same `complete` twice, and `finishTimer` run twice | The second `complete` returns false; no extra model call; one set. |
| Model call dies after a `logSet` | Retried; the set isn't logged again. |
| Stop during the answer, before its `startTimer` call | Cut at "Sixty seco" (10 characters heard); no countdown starts; the next message gets its own answer. |
| 600 exchanges, then a summary | Prompt 1,201 lines before the summary, 4 after. The newest page holds at most 50 messages, and reading it took the same time at 1 exchange and at 600. |

convex-test counts no rows or bytes, so the per-turn reads and writes still need a run on the dev deployment (below).

## Numbers

Model calls per turn on the scripted cases, against the old loop:

| Turn | Old loop | Engine d920869a |
| --- | --- | --- |
| "five squats at 225" → says "Logged." and calls `logSet` | 1 | 2 |
| "time a 30 second plank" → "Go." and `startTimer` | 1 | 2 |
| Countdown ends | 1 (or 0 with the follow-up written ahead) | 1 |

Every answer with a tool call gets another model call, even when the coach already said everything. With a real model that second call often repeats itself ("Logged. Nice set.").

First spoken audio on the old loop, 15 real turns through `latency:run` on grand-loris-783:

| Run | Median | p90 | Model calls |
| --- | --- | --- | --- |
| Main, run 2 | 1,990 ms | 2,838 ms | 17 |
| Main, run 3 | 2,073 ms | ~4,223 ms | 20 |

### The baseline the port has to beat: 10 typical turns on main

These are the same two runs, cut to 10 typical turns. Latency runs from the message reaching the server to the first sentence's audio being ready (`latency:run`, "first sentence recorded"). Transcription comes before that and is the same on both loops, so it isn't included. "Silent" means the first model call only called tools, so a second call said the first words.

| Turn | Run 2 | Run 3 | Model |
| --- | --- | --- | --- |
| Hey coach, I'm doing legs today | 1,937 ms, 2 calls | 1,859 ms, 2 calls | Haiku |
| Did ten squats at one thirty five | 1,891 ms, 1 call | 4,361 ms, 2 calls, silent | Haiku |
| Same again | 2,150 ms, 1 call | 4,077 ms, 2 calls, silent | Haiku |
| Start a ninety second rest | 1,836 ms, 1 call | 1,903 ms, 1 call | Haiku |
| How much time is left | 1,880 ms, 1 call | 1,897 ms, 1 call | Haiku |
| What should I do next | 2,032 ms, 1 call | 1,896 ms, 1 call | Haiku |
| I hurt my left shoulder last month, remember that | 2,608 ms, 1 call | 2,552 ms, 1 call | Sonnet (Jev) |
| What can I do instead of overhead press | 3,743 ms, 1 call | 3,501 ms, 1 call | Sonnet (Jev) |
| I weigh one eighty two | 1,908 ms, 1 call | 4,224 ms, 2 calls, silent | Haiku |
| Start a one minute plank | 1,967 ms, 1 call | 1,781 ms, 1 call | Haiku |

Over these 20 turns, the median is 1,952 ms, the p90 is 4,077 ms, and the mean is 1.25 model calls per turn. Every turn over 4 s is a silent first call. The port beats main if its median is under about 1,950 ms, its p90 under about 4,100 ms, and it makes no more than 1.25 calls per turn on the same lines.

The port's numbers are under "Results on the deployed port" below.

## API friction, with the code

**No way to add a line without a model call.** Timer cues, routine steps and Jev's opener can't go in the log, so the app puts them in an `<app_state>` block on every call (`convex/inbox/model.ts`):

```ts
const said = inputs.spoken.length ? `The app said aloud on its own, oldest first: ${inputs.spoken.map(...)}` : "";
prompt.push({ role: "user", content: [{ type: "text", text: `<app_state>\n${...}\n</app_state>` }] });
```

**Static instructions; everything per call is middleware.** App state, cache marks, effort, Jev routing and metering are AI SDK middleware wrapped around the model, plus the `callModel` wrapper for `n`:

```ts
return wrapLanguageModel({ model: gateway(S.fast), middleware: [appState, cachedHistory, metered(ctx, { ..., pending: call.pending }), ...(route ? [routed(route)] : [])] });
```

**Tools lose their field descriptions.** Convex validators carry none, so `fromSpec` in `convex/inbox/coach.ts` folds each zod `.describe()` into the tool's description text.

**`argsFor` gets no user.** Every tool looks the user up from the thread (`userOf` in `convex/inbox/tools.ts`, through the `by_logThread` index).

**Handle tools can't say what started.** The model gets the engine's generic text ("Started. The result will be posted to this conversation when it finishes…") instead of "Started a 30 second plank; it logs Plank when it ends."

**Images can't be tool results.** `lookAtCamera` returns no picture, so the coach can't see what it asked to look at.

**Tools can't see which answer they belong to.** `sayIf` matches the results it waits on by `Date.now()` inside the transaction that saved the answer (`convex/inbox/handles.ts`), which works only because all of one answer's mutation tools run in that one transaction.

**`beforeModelCall` can only refuse.** It can't reserve budget and settle it after, so the app still meters in middleware.

**The thread queries need the app's own auth.** `useThread` passes `threadId` to both queries, and the engine checks nothing, so `convex/inbox/public.ts` wraps them with `own(ctx, threadId)`.

## What the old loop did that this can't express

- Held drafts: a reply started on the words at a pause, kept back until the user was done, and dropped if they kept talking.
- The fast path: Haiku racing the main call to mark the start of a countdown and say "Starting.", with one clock whichever finished first.
- The follow-up written 15 seconds before a countdown ends and said right after "Time!", with no model wait. It's still written ahead (`timerFlow.ts`), but only for countdowns the coach didn't start, since a handle's end always gets a model call.
- Ending a turn when the coach already spoke alongside its writes.
- Jev's opener ("Got it.") as a line in the thread.
- After-lines such as "New best", keyed to the turn.
- X-ray traces per turn, keep-warm calls, and reusing a crashed turn's model call by key.

## The decide engine

The coach's rules for the next engine build are in `convex/inbox/decide.ts`: a plain function over (state, inbox), with no engine types. `tests/decide.test.ts` runs the pressure cases that are about the rules: the fast fork and the main call in either order, a stale speculative fork, two forks racing, three quick messages, the follow-up held for its countdown, and an app line between a tool call and its result. The state it needs that the engine doesn't have is listed at the bottom of that file. The most important item is that adoption needs two checks. A fork needs the strict one: the head is still `at`. The main call needs a weaker one: nothing but app lines since `at`. With only the strict check, every timer cue or "Starting." recorded during a main call would make its answer impossible to adopt.

## The port on the thread build (054f245c)

The coach's turn rules now run in the engine. `defineThread` in `convex/inbox/coach.ts` gets `onMessage`, `onEvent`, `onAnswer` and `callOptions` from `convex/inbox/rules.ts`, which runs the rules in `handlers.ts` against the app's tables inside `advance`'s transaction. What the rules remember between inputs is one `turnRows` row per thread. It's deployed on `dev/inbox-engine`; the results are under "Results on the deployed port" below.

| File | Lines | Code lines |
| --- | --- | --- |
| `convex/inbox/handlers.ts` (the rules) | 246 | 149 |
| `convex/inbox/rules.ts` (the rules on the app's tables) | 108 | 88 |
| `convex/inbox/classify.ts` (the fast classifier) | 85 | 64 |
| `convex/inbox/model.ts` (was 77) | 41 | 27 |

`timerFlow.ts`, `handles.ts`, `model.ts`, `appLines.ts` and `public.ts` lost 263 lines and gained 55.

### What came back from the old loop

- **One model call for "Logged." plus `logSet`, and for "Go." plus `startTimer`.** `onAnswer` appends an answer with words and only quiet tools with `reply: false`. d920869a made 2 calls for each.
- **The follow-up written 15 seconds before a countdown ends.** It's said right after "Time!" with no model call, for every countdown, not only the ones the coach didn't start. If the user spoke after the line was written, the end gets a model call instead. Both are tested on the real backend.
- **The fast classifier.** "ok starting my plank" gets the start tone and "Starting." before the answer, and the countdown counts from that moment.
- **App lines in the thread.** Timer cues, routine lines and sayIf lines are `cue` events, which the rules `say` into the thread. The model reads each where it happened, not in a list in the app state.
- **Jev's routing.** It's `callOptions`, applied to every call, including the calls the engine starts itself.

The user talking during a countdown now takes 3 model calls, as the old loop did. d920869a took 4.

### Bugs the port found in the app

**The start mark was lost in the d920869a port.** No caller of `timerFromMark` or `stopwatchFromMark` was left when `turns.ts` was deleted. A countdown never counted from when the user said "starting", and an unused mark was never dropped. `startTimer` and `startStopwatch` now use a pending mark (`convex/inbox/handles.ts`), and `onAnswer` drops one the turn didn't use.

**timerFlow's "nobody spoke since" check read a table the port no longer writes.** `usablePrepared` and `playPrepared` looked for user rows in `messages`, which only the old loop wrote, so a follow-up written ahead would have played even after the user spoke. The check is now the rules' `lastUserAt`, and the timerFlow code is gone.

**A countdown ended another way still sent its end.** When the coach's `cancelTimers` or `finishTimer` ended a countdown early, its scheduled end later ran `fire` anyway. `fire` now sends the outcome only when it is what ended the countdown.

### What the API still makes awkward

**A handle's outcome never reaches the handlers.** `complete` always makes the engine start a model call (`startReply`, engine mail), and only an `answerRequest` can be quiet. So a countdown can't be a handle tool if its follow-up is to be said without a call. Countdowns are plain mutation tools now, and timerFlow sends their end as an event. Stopwatches, phone requests and sayIf are still handles. An `onOutcome` handler, or `complete({ quiet: true })`, would let all of them follow the same rules.

**`callOptions` runs in a mutation, so Jev can't race the fast model at call time.** The old `routed` middleware did that when no pick was saved. Now a call uses the pick made while the words were transcribed (hear.ts), and typed words always go to the fast model.

**Playback is reported from the web page only.** `web/src/talk.ts` calls `played` as each sentence starts, which calls `coach.reportHeard`, so `thread.heard` is set on the web. The iOS app doesn't report it yet.

**The rules read `Ctx` synchronously, so `rules.ts` loads everything first.** That's 5 to 6 reads before every handler call, and the user's full state on every `callOptions`. convex-test counts no reads, so the cost per turn needs the dev deployment.

### Results on the deployed port

All 72 tests pass (`npx vitest run`, run twice). That includes `tests/engine-bugs.test.ts` and 16 handler cases against the real engine (`tests/handlers.engine.test.ts`). One case used to fail only in the full file. "main first, with a countdown" left its countdown's end scheduled, and that end ran in the next case, against the next case's scripted model. `tests/harness.ts` now finishes each case's scheduled work in an `afterEach` while fake timers are still on (`sequence: { hooks: "list" }` in vitest.config.ts runs it before the file's own `afterEach`). One run in six still failed the first case of two files, and I haven't found why.

The port is on `dev/inbox-engine` (rugged-shrimp-979). `convex/inbox/latency.ts` says the baseline's lines on new accounts with the same pinned settings. Its clock starts when `sendAs` commits and stops at the first byte of the first sentence's audio, made as `/speech` makes it. Main's clock runs from the turn's start to "first sentence recorded", so the two differ by a mutation or so.

| The 10 baseline turns | Main (runs 2 and 3) | Port, first version | Port, app state and budget moved |
| --- | --- | --- | --- |
| Median first audio | 1,952 ms | 2,297 ms | 1,894 ms |
| p90 first audio | 4,077 ms | 4,426 ms | 3,293 ms |
| Model calls per turn | 1.25 | 1.20 | 1.15 |
| Silent first calls | 3 of 20 | 1 of 20 | 1 of 20 |

Each column is two runs of the same lines, so a difference of 100 ms or so can be noise. The first version started talking about 350 ms later than main. Two changes on the app's side brought it level:

- **The app state is read in the call's action.** The engine runs `callOptions` inside `advance`, so the rules built the full app state there, and the call couldn't start until that transaction ended. `coach.ts` `callModel` now starts `inbox/rules:appStateOf` when the action starts, at the same time as the engine reads the call's context, and `withAppState` in `inbox/model.ts` adds it as the last message. The cost: the engine no longer saves the app state with the call's context, so a prompt rebuilt from the log lacks it, and a retried call gets the state as it is then.
- **The request goes out while the budget reserves.** `metered` (budget.ts) waited on `aiBudget`'s `startRequest` before sending. It now sends at once and cancels the stream if the budget refuses, as speech already did.

The function log splits a first call's start, from the user's words being saved:

| Step | Time | Whose |
| --- | --- | --- |
| `inbox/coach:advance` starts | +5 to +25 ms | |
| inside `advance`, before the first handler | ~140 ms | engine |
| `onMessage` (rules.ts and handlers.ts) | ~10 ms | app |
| between `onMessage` and `callOptions` | ~75 ms | engine |
| `callOptions` | ~3 ms | app |
| after the handlers, to the end of `advance` | ~100 ms | engine |
| workpool hop to `callModel` | ~120 ms | engine |
| in `callModel` before the request | ~100 ms | both |
| **request sent** | **~650 ms** | |

Main sends its request at a median of 427 ms. The port still starts its request about 200 ms later, and still matches main at first audio. My guess is the port's path from a saved sentence to speech is shorter, but I haven't measured it. Everything left before the request is the engine: about 315 ms in `advance` (its nested `inner` mutation and component calls) and the workpool hop.

### Bugs the deployed port showed

**The model takes the app's "Starting." for its own words.** In the leg-day run, "Start a ninety second rest" got the reply "I said I'd start the rest, but I never called the timer, so no countdown is running." The engine log shows why. The user's words are event 19, the app's "Starting." is event 20, and the model call starts at event 22. `onMessage` called `reply()` at event 19, but the call started about 1.4 s later and was sent the log as it stood then. `thread.say` writes an assistant record, and `APP_LINES_NOTE` is added only when an app line ends the prompt. Once anything follows it, the model can't tell an app line from its own words. The engine should mark app lines in every prompt, not only the last one.

**"Starting." comes after the coach has already said it.** In three more runs of that line the coach answered "Starting your ninety second rest now." first, then the tone played, then "Starting.". The rules allow "Starting." only before the coach answers (`!row.answered`), but they check that when the mark is made. The line plays 780 ms later (`START_LEAD_MS` plus the tone), and a Haiku answer is usually there first. The check belongs where the line is played (timerFlow.ts, `fire`), and I haven't moved it.

**A second "Starting." after the mark was dropped.** In the same leg-day turn the first mark was cancelled before `startTimer` ran, and the classifier's `starting` event then made a second mark with its own "Starting.". Only `dropStartMark` in `onAnswer` cancels a pending mark, and the log shows no answer in between. I haven't found the cause.

### Where the API made the port work around it

- **The handler ctx is untyped.** `defineThread` takes `onMessage`, `onEvent`, `onAnswer` and `callOptions` with the engine's own `ctx` type, which doesn't carry the app's `MutationCtx`. `coach.ts` spreads `coachRules(...) as any` into `defineThread`, and every table read in `rules.ts` relies on that cast.
- **Events are untyped.** `onEvent` gets `ThreadEvent`, which knows nothing of the app's event union, so `rules.ts` casts it: `e as unknown as rules.Event`. A type parameter on `defineThread` for the event union would remove the cast and type `coach.send(ctx, { event })` too.
- **`thread.userId` is a string.** `rules.ts` casts it to `Id<"users">` in every handler.
- **The rules read state synchronously.** `rules.ts` loads every table a handler might read before calling it (5 to 6 reads per call, and the full app state on every `callOptions`).
- **Handle outcomes always start a call.** Countdowns had to become plain tools so that their end could be quiet (above).
- **Playback.** The web page now reports each sentence as it starts playing (`web/src/talk.ts` calls `played`, which calls `coach.reportHeard`). The iOS app doesn't report yet.
- **A confirmed draft keeps the draft's words.** After `confirmDraft()` the thread shows the user's words as the partial transcript had them ("log ten pushups"), not the final transcript ("Log ten push-ups."). That's what the answer was written from, so it may be intended, but the chat then shows words the user didn't finish saying.

### Not done

- **The chat shows app lines.** `say` lines are assistant messages, so "Ten seconds.", "Time!" and "Paused." appear in the web chat. That's untested in a browser.
- **The iOS app** isn't ported.

## For the next build: the three-way race and early starts

### Latency breakdown on main, 10 typical turns

Two sources go into this. Main never runs both models on one turn, so `convex/inbox/race.ts` (on rugged-shrimp-979) sends Jev, Haiku and Sonnet the same prompt at the same moment for each baseline line, with every coach tool. It then sends the line through the coach as usual, so the next prompt has a real history. First audio is main's own number from the baseline runs. The race prompts have no cache marks, so their first tokens can be slower than a real turn's.

| Turn | Jev | Haiku first token | Sonnet first token | Jev picks | First audio on main (runs 2, 3) |
| --- | --- | --- | --- | --- | --- |
| Hey coach, I'm doing legs today | 147 ms (0.25) | 1,313 ms | 3,153 ms | Haiku | 1,937 / 1,859 ms |
| Did ten squats at one thirty five | 81 ms (0.38) | 1,212 ms, tool | 556 ms, tool | Haiku | 1,891 / 4,361 ms |
| Same again | 159 ms (0.41) | 825 ms, tool | 524 ms, tool | Haiku | 2,150 / 4,077 ms |
| Start a ninety second rest | 114 ms (0.28) | 1,594 ms | 3,130 ms | Haiku | 1,836 / 1,903 ms |
| How much time is left | 126 ms (0.45) | 2,116 ms | 4,432 ms | Haiku | 1,880 / 1,897 ms |
| What should I do next | 98 ms (0.44) | 2,367 ms | 3,266 ms | Haiku | 2,032 / 1,896 ms |
| I hurt my left shoulder last month, remember that | 110 ms (0.84) | 518 ms, tool | 553 ms, tool | Sonnet | 2,608 / 2,552 ms |
| What can I do instead of overhead press | 120 ms (0.81) | 1,336 ms | 3,175 ms | Sonnet | 3,743 / 3,501 ms |
| I weigh one eighty two | 111 ms (0.49) | 527 ms, tool | 1,765 ms, tool | Haiku | 1,908 / 4,224 ms |
| Start a one minute plank | 72 ms (0.15) | 974 ms | 473 ms | Haiku | 1,967 / 1,781 ms |

"Tool" means the first thing the model sent was a tool call, so no words came from that call. Speech took 241 to 332 ms from a finished sentence to its first audio byte.

Jev answered after the chosen model's first token in 0 of 10 turns. Its median was 112 ms, against 1,263 ms for Haiku's first token. Over the last week of main's turns, Jev's 379 timed answers had a median near 100 ms, and the slowest took 387 ms. None of them reached the 1,500 ms timeout.

Sonnet's words arrive all at once: in every turn where it wrote words first, its first token and its first full sentence came within 6 ms of each other, about 3.1 s in. Haiku streams. So Sonnet costs about 1.8 s more than Haiku before the first sentence, whatever the engine does.

End of speech to final transcript can't come from these typed lines, so it comes from the app's `heard` rows on grand-loris-783 over the last week (36 utterances). The page writes one when the realtime transcript is final, with how long after the last new word that was. The median is 620 ms, the p90 is 1,021 ms, and the slowest was 2,441 ms. From the same week of real turns:
- **First sentence:** saved a median 1,490 ms after the turn started, and its audio began 421 ms after that.
- **Before the model:** a median of 427 ms passed before the first call (`⏱ Before the model`), 140 ms of it in the queue.
- **Early starts:** the page started a reply on a partial transcript 164 times. It kept 32 and dropped 128.

### How router.ts runs the "strong" setup on main

Routing is on when `COACH_STRONG_MODEL` is set and differs from the user's fast model. `agent.ts` builds a `Route` for the turn and adds the `routed(route)` middleware to every model call.

In the app, Jev picks before the turn starts. `hear.ts` (`judged`) runs `askJev` on the final transcript, at the same moment as `askFinished` (done talking, and which opener). It saves `{ strong, p }` with the opener under the message's `clientId` (`conversation.setOpener`). At the same time it schedules the held reply (`agent.talkAs` with `draft: true`). That reply's first call claims the opener and the pick (`turns.takeFirstOpener`) about 250 ms later and sets `route.chosen`. With `route.chosen` set, `routed` sends the call straight to that model, with no race. While a routine runs, `route.chosen` is always the strong model.

When no pick is saved (typed words, the latency runner, or Jev late in `hear.ts`), `routed.wrapStream` races. It starts the fast model's stream and `askJev` at once. With `COACH_ROUTE_RACE=strong` it starts the strong model's stream too. It awaits Jev, with `AbortSignal.timeout(1500)`, and nothing from either stream reaches the agent, the meter or speech until Jev answers. Then:
- **Fast model picked:** it aborts the strong request's controller and cancels its stream, and returns the fast stream, which has been buffering.
- **Strong model picked:** it does the same to the fast stream, and returns the raced strong stream, or starts the strong model then if it wasn't raced.
- **Jev fails or times out at 1,500 ms:** `route.error` is set and the fast model answers. The turn waits the full 1,500 ms first, and a raced strong stream is thrown away.

The pick holds for the rest of the turn (`route.chosen`). Later calls in the turn don't ask again, and `wrapGenerate` (calls that don't stream) never races.

The opener is the line said the instant the user stops ("Got it.", "Okay."). `askFinished` asks Jev which kind of thing they said, picks a line of that kind at random, and leaves out lines said lately. It says nothing when the reply will plainly be a word or two (`quick` ≥ 0.6). The page plays it at once and paces it by the model pick. The first call puts it in the prompt as said (`contextMessage`).

The engine must keep these:
1. **A pick made before the call wins.** When Jev picks during transcription, the call must not race or ask again: the page has already paced the opener by that pick.
2. **The routine rule wins over Jev.**
3. **Jev failing or late means the fast model,** with no thread write from the loser.
4. **The loser leaves no trace.** Nothing it streamed may be saved, metered or spoken, and its tool calls must never run. Main gets this by not returning the loser's stream at all.
5. **The pick holds for the turn's later calls.**
6. **The 1,500 ms timeout.** It should come from the setting, since it decides how long a turn can stall.
7. **The opener is in the first prompt as said.**

### Barge-in mid-answer

`tests/handlers.engine.test.ts`, "barge-in mid-answer", runs two cases on the real engine. The coach streams "Squats first, three sets of eight, slow on the way down." one word per 300 ms. The page reports the first sentence playing, then reports `chars` at "Squats first, three sets". The user talks over it (`interruptAs`) and says "make it twenty". In the first case the stop carries `heard`. In the second it carries nothing, so the engine uses the reported position. Both pass: the next prompt is exactly `user: what's first`, `assistant: Squats first, three sets`, `user: make it twenty`, and the thread shows the same. Nothing went into engine-bugs.test.ts.

### Interruption cases the app needs

Each case gives what the user hears and what the next prompt must hold.

1. **Talking before Jev picks.** The user hears nothing from the coach yet, or only the opener. The reply in progress is restarted with all the words. The prompt has both user messages and no assistant words. The model is picked on the newest message (`callOptions` reads `lastClientId`), and a pick made for the first message is dropped.
2. **Talking during the opener.** The opener plays out or is cut. The reply hasn't played (`heard` is 0), so it restarts with the new words. The prompt has the opener as an app line, marked as the app's, then both user messages. The opener must not read as the model's own answer, which is the "Starting." bug above.
3. **Talking mid-answer.** The coach stops where the user cut in. The prompt has the answer cut at the heard character, then the new words (tested above). The unheard rest of the answer must not appear.
4. **Talking during a tool call.** The user heard the words before the call, or part of them. A tool that already ran stays done (a logged set stays logged). The prompt has the heard words, the call and its result, then the new words. A call is never left without its result. A tool that hadn't run when the user cut in must not run.
5. **Talking while a follow-up is held.** A countdown's line written ahead is stale once they speak: they hear "Time!" and then a fresh answer, not the old line. The prompt has the cues where they happened ("Ten seconds.", "Time!"), the user's words, and no stale line. An outcome held while the coach talked goes in after that answer, in the order things happened.
6. **A partial transcript that changes.** A reply started on "log ten" plays nothing until it's confirmed. If the final words differ ("log ten squats at 135"), it's cancelled and its tool calls never run. The prompt has only the final words. If they match, the reply stands, and the thread shows the partial's words (see "A confirmed draft keeps the draft's words" above). An app line said after the reply started (a cue) makes it stale, and it's refused even when the words match (tested).

### What each change would save

These estimates come from the numbers above and haven't been measured on the new build.

- **Starting on the partial transcript.** A kept early reply saves the wait for the final transcript: a median 620 ms, up to about 1 s. Main already does this, and it kept only 32 of 164 early replies (20%), so it saves about 120 ms per turn on average. The gain is in keeping more of them, for example by ending the wait sooner when the final words match the partial.
- **The three-way race.** Jev was never slower than the chosen model's first token (0 of 10, median 112 ms against 1,263 ms for Haiku). Racing Jev against the models saves Jev's ~110 ms over picking first and then starting the model. On main's app path the pick is already made during transcription, so it saves about nothing there. Racing Sonnet as well saves the same ~110 ms on turns Jev sends to Sonnet (about a third of real turns), and costs a discarded request on every turn. Sonnet's 3.1 s first sentence is the bigger cost on those turns, and no race removes it.
- **Skipping the workpool on the first call.** The hop from the end of `advance` to `callModel` takes about 120 ms (above), so skipping it saves about that. Once, in the leg-day run, the first call started about 1.4 s after `reply()`. A bigger saving would come from `advance` itself: about 315 ms of engine work happens before the call can start, against about 13 ms for the app's handlers.
- **50 ms stream flushes instead of 250 ms.** Speech starts once the first sentence is saved, and a sentence waits half a flush on average. 250 ms costs about 125 ms on average and 50 ms costs about 25 ms, so the change saves about 100 ms on average and up to 200 ms. Against the port's 100 ms setting it saves about 25 ms. Main saves each sentence as soon as it's written (`turnSpeech.streamPart`).

### What the next build should record

The log's events carry no times, so a turn's latency can't be split from the log alone. The split above came from the deployment's function log. A time on `user`, `modelStart`, the first saved chunk and `modelDone` would let an app measure this itself.

## The port on the simple build (cb4e7d49)

The coach runs on `threadFor<DataModel>()(components.agentLog, { model, instructions, tools, on })` from `vendor/convex-dev-agent-simple-cb4e7d49.tgz`, written from its `docs/event-log.mdx`. The turn rules are one function, `on(t, input)` in `convex/inbox/handlers.ts`, which `convex/inbox/rules.ts` runs on the app's tables. The engine saves every message, runs the tools and starts the call after their results. It hands `on` three kinds of input, told apart with `isMessage` and `isTurnDone` from `@convex-dev/agent/log`: the user's words, the app's events, and `{ turnDone: { text, tools } }` when a turn ends.

Each turn's reply races Haiku and Sonnet: `reply({ models: { fast: { model, providerOptions }, strong: { model, providerOptions } }, pick: internal.router.pickReply, pickTimeoutMs: 1500, fallback: "fast" })`. Both models start on the same prompt as `pickReply`. That action reads the race's `messageId`, uses the pick and opener `hear.ts` saved under it, and asks Jev when there is none. Each entry carries its model's own thinking setting from the user's settings. A routine's turns use Sonnet alone, as before. This replaces `routed()` in router.ts for the coach's thread.

A countdown's follow-up is the coach's own model with its usual prompt. `timerFlow.endingSoon` runs 15 s before the end and sends `endingSoon`, and `on` calls `reply({ at, early, appState: note })` with `at` 500 ms after the end. In the same `on` it sets `t.later` for the end's moment, and that wake (`timeUp`) says "Time!" in the thread. The "Ten seconds." cue only says a line, so the held call keeps running through it. This replaces the follow-up writer (`prepareFollowUp`, `composeFollowUp`). `stopTimerFlow` sends `endMoved` when a countdown that may have a follow-up held is cancelled or its end moves, and `on` stops that follow-up.

At a pause the page sends the words so far through `inbox.public.sendPartial` (`coach.send(..., { partial: true })`), and `on` asks for a speculative reply. The final words go under the same id. When they keep it, `on` gets `kept: true` and asks for nothing more.

The start mark goes when a turn ends without a clock (`turnDone`), and "Starting." is said only while `t.lastAnswerAt` is older than `t.lastMessageAt`. The 1.5 s merge rule compares against `t.replyingSince`. Nothing in `on` reads the thread's messages any more.

### Tests

All pass but one, 77 of 78: the 17 decide cases (`tests/decide.test.ts`), 26 rule cases against a fake `t` (`tests/handlers.test.ts`), 16 cases on the real engine (`tests/handlers.engine.test.ts`, with both barge-in cases), the 12 pressure tests, and the long, routine and smoke tests. In `tests/engine-bugs.test.ts` the old case passes and the new one fails (gap 14 below). Bare `logSet` and `startTimer` calls are back in the tests, and the follow-up tests expect "Ten seconds.", "Time!", then the follow-up.

The new same-moment test is "the follow-up starts before the end and shows right after 'Time!'" in `tests/pressure.test.ts`. It passes, but only because convex-test fires timers due at the same moment in the order they were set, and the wake was set first. The engine-bugs case delays every timer except the held call's own by 40 ms, as a deployment's scheduler does, with the app's 500 ms offset off. Then the follow-up shows before "Time!". It passes with 0 or 5 ms of lag and fails from 15 ms up. With the 500 ms offset on, it passes with 40 and 150 ms of lag.

### Latency on dev/inbox-engine

`inbox/latency.ts` starts the clock at the end of speech, sends the final words 620 ms later (the median wait for the final transcript on real turns), and stops at the first audio byte. Jev picks inside the race, so nothing happens before the clock. Each build ran the 15 lines twice in each mode on fresh accounts; the numbers below are the 10 baseline lines from both runs pooled. In "same" the partial words are the final words, and in "cut" they lack the last word, so the speculative reply is dropped.

| Build | Partial words | Median first audio | p90 | Partial reply kept | Lines with no audio |
| --- | --- | --- | --- | --- | --- |
| main | none (Jev before the clock) | 2,587 ms | 4,844 ms | — | 0 of 20 |
| 55d5374e | none | 2,538 ms | 4,219 ms | — | 3 of 20 |
| 55d5374e | same | 2,088 ms | 2,432 ms | 16 of 20 | 2 of 20 |
| 55d5374e | cut (one run) | 3,139 ms | 4,112 ms | 0 of 10 | 0 of 10 |
| cb4e7d49 | none | 2,912 ms | 4,733 ms | — | 0 of 20 |
| cb4e7d49 | same | 2,022 ms | 3,057 ms | 20 of 20 | 0 of 20 |
| cb4e7d49 | cut | 3,401 ms | 4,285 ms | 0 of 20 | 0 of 20 |

Main's row is its first audio from the send (runs 2 and 3) plus the 620 ms transcript wait. The next section runs main on the same runner instead.

A kept partial reply saves about the transcript wait, and every partial that matched was kept. 55d5374e kept 16 of 20, losing the rest to an app event that moved the log (gap 12). A partial that changes costs about 490 ms over sending nothing; the next section shows where that time goes.

55d5374e's "none" median looks 370 ms faster, but it leaves out "Same again" and "I weigh one eighty two", which it didn't answer out loud (gap 2) and which take a tool call and a second model call. The two runs of each build differed by about 250 ms.

`pickReply` held each race a median 151 ms (77 to 290 ms, 117 picks, 58 of them on partial words), of which Jev took a median 100 ms. On 55d5374e it took 222 ms, because `pickInputs` read the thread to find the message; it now reads the opener by `messageId`. Haiku's first token comes about 1.3 s in, so the pick never held a turn back.

Publish waited on a queued input in 4 of the 155 model calls in the function log, and all 4 were countdown follow-ups. Each one's first publish at its `at` found the app's own `outcome` for the end in the inbox and polled once, 100 ms later. No user turn waited.

On dev the end's line came before the follow-up in 8 of the first 11 countdown ends, with the follow-up 250 ms after the end. In the other 3 the scheduler ran the wake's `advance` late, once 530 ms after the end, and the follow-up showed first. With the 500 ms offset, and `timeUp` leaving the line out when it runs past the follow-up's `at`, 9 more ends ran: 7 had the line and then the follow-up, 2 had the follow-up with no line, and none had them in the wrong order. Two late wakes in nine means the scheduler ran more than 500 ms late about a fifth of the time, so the offset alone can't fix this; the engine has to (gap 14).

### Main and cb4e7d49 on one runner

Both builds ran the same runner on rugged-shrimp-979 with real models, one after the other: main as release 4468ea0 with timing logs (`latency:runFixed` on the scratch branch `fake-latency-main`), then the port (`inbox/latency:run`). The clock starts at the end of speech, the final words go in 620 ms later, and it stops at the first audio byte from `speechResponse`. In main's "same" mode the runner sends a draft at the end of speech and commits it at 620 ms (`commitDraftAs`). In "cut" it drops the draft (`dropDraftAs`) and sends the full words. Each build ran every mode twice, and the tables pool the 10 baseline lines from both runs. Main never spoke for "Did ten squats at one thirty five" in any run, so its rows have 18 turns, not 20.

| Partial words | Main median | Main p90 | cb4e7d49 median | cb4e7d49 p90 |
| --- | --- | --- | --- | --- |
| none | 2,188 ms | 3,193 ms | 2,857 ms | 3,861 ms |
| same (main commits, the port keeps) | 1,569 ms | 4,277 ms | 1,694 ms (20 of 20 kept) | 3,302 ms |
| cut | 2,540 ms | 3,239 ms | 3,085 ms | 4,761 ms |

With no partial, the port is 670 ms slower. The medians of each step:

| Step, no partial | Main | cb4e7d49 |
| --- | --- | --- |
| Final words to the model request | 334 ms (talk to the turn's action 165 ms, thread read 105 ms) | 534 ms (first `advance` 402 ms, hop to `callModel` 19 ms, `callModel` to the request about 110 ms) |
| Request to first token | 542 ms | 510 ms |
| First token to the first sentence saved | 283 ms | 566 ms |
| Sentence saved to the first audio byte | 216 ms | 257 ms |

The model is no slower on the port. The time goes before the request (200 ms) and between the first token and the first saved sentence (280 ms).

The 280 ms comes from where the first sentence ends. A rerun that logged every stream part (`modelParts` in `inbox/model.ts`) shows the gateway sending text in bursts about 170 ms apart. The engine saves each burst within 3 ms (`chunks:add`, 18 ms each). Both builds split the first sentence at its first clause, and both need the space after the period, which comes a burst later. When the first sentence is the last text before a tool call or the end of the answer ("Logging ten squats at 135 pounds."), main counts it as done at once: `runGeneration` in `agent.ts` flushes the buffer on `tool-call` or `finish-step`. The port reads only the engine's saved text (`speech.sentence`), which has no mark for the end of a text part. So that sentence waits for the answer to be logged, which means the call ending, `onComplete` and an `advance`. Those turns saw the sentence 550 to 670 ms after the text arrived, against 150 to 350 ms for the others. Six of the ten baseline turns end their text in a tool call. A `done` flag on the live chunk row, set at the stream's `text-end`, would let `speech.sentence` treat the rest as a sentence.

Per turn, no partial, averaged over the two runs:

| Turn | Main first audio | Main before the request | Main request to token | cb first audio | cb first advance | cb hop to `callModel` | cb request to token | cb advances to first audio |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Hey coach, I'm doing legs today | 2,264 | 484 | 503 | 2,443 | 394 | 93 | 513 | 4 |
| Did ten squats at one thirty five | — | — | — | 3,082 | 372 | 18 | 490 | 4 |
| Same again | 2,153 | 417 | 497 | 3,164 | 384 | 16 | 492 | 5 |
| Start a ninety second rest | 1,964 | 334 | 599 | 2,778 | 413 | 17 | 496 | 6 |
| How much time is left | 2,171 | 323 | 663 | 2,319 | 343 | 70 | 453 | 5 |
| What should I do next | 2,043 | 316 | 537 | 2,838 | 411 | 367 | 491 | 5 |
| I hurt my left shoulder last month, remember that | 2,928 | 448 | 961 | 3,032 | 398 | 18 | 749 | 3 |
| What can I do instead of overhead press | 2,910 | 301 | 1,385 | 3,951 | 300 | 107 | 2,086 | 4 |
| I weigh one eighty two | 2,692 | 313 | 724 | 3,267 | 375 | 58 | 598 | 5 |
| Start a one minute plank | 2,004 | 324 | 468 | 2,406 | 324 | 95 | 502 | 6 |

#### Advance

Each `advance` took a median 245 ms in the function log, and the app's own code (`on` and `rules.ts`) was 43 ms of that. The rest is the engine's component calls and the commit. The log doesn't list component calls made inside a mutation, so it can't count them. The first `advance` after the final words, the one that starts the call, took a median 402 ms. Between the final words and first audio, 4 advances ran with no partial (3 to 6), 2 when the partial was kept, and 8 when it was dropped (up to 17).

The dropped partial is what makes "cut" slow on the port. With no partial, 12 of 20 turns sent the request from the first `advance`. In "cut", 5 of 20 did, and most waited behind 4 or 5 more, so the request went out a median 1,012 ms after the final words, against 534 ms. In one turn the final words' `advance` (291 ms) was followed by a second one (268 ms) before `callModel` started. An earlier version of this file said the final words' call started 465 ms after they were sent. That measured the wrong call.

#### Partials

In the runs, every partial that could be kept was kept (20 of 20 in "same"). Every "cut" partial was dropped because the words changed, which is how that mode is built. No classifier event landed between the partial and the final words in any run. The port runs the classifier only on final words (`on` in handlers.ts), so the only event that can land there is the previous turn's verdict (gap 12).

Real speech comes from main's drafts on grand-loris-783 over the last 7 days (read-only). There were 120 drafts. Main committed 80 of them (67%), dropped 37, and 3 were left held. Of the 37 drops, the user added words in 22 and changed words in 14. None differed only in case, spacing or punctuation. One had no final words within 15 s. The engine keeps a reply only for the exact trimmed words, so on that speech it could have kept about the same 80. Main runs its fast classifier only after a commit, so no classifier event could come between.

#### The race

Jev answered before the chosen model's first token on every turn, 0 of 60 on the port and 0 of 53 on main. `pickReply` took a median 147 ms, and Jev 98 ms on main. Sonnet was picked on 12 of the port's 60 turns. On those, Sonnet's request went out a median 175 ms before Jev answered (150 to 198 ms). That is the time the race saves against main's `routed()` in router.ts, which starts Haiku with Jev but starts Sonnet only once Jev picks it. On the 48 Haiku turns the race saves nothing.

### Partials, the race and the follow-up on draft, commit and drop

These are sketches for actor-agent-core, written against the calls as described: `t.draft(key, opts)` runs a model call beside the log with no tools and no log writes, `t.commit(key)` appends its answer unless a message, answer or tool result was logged since the draft started, and `t.drop(key)` discards it.

#### Partials

```ts
if (isMessage(input) && input.partial) {
  t.drop("partial"); // the previous words' draft, if any
  t.draft("partial", { ...ctx.replyOptions(), pending: [{ role: "user", content: input.text }] });
  ctx.setPartial(input.text);
  return;
}
if (isMessage(input)) {
  const p = ctx.partial();
  ctx.setPartial(null);
  if (p !== null && sameWords(p, input.text) && t.commit("partial")) return;
  t.drop("partial");
  t.reply(ctx.replyOptions());
}
```

The three calls can't say these things:

- The draft has to answer words that aren't in the log yet. The sketch passes them as `pending`; `draft` needs some option like it.
- The final words are a message logged after the draft started, so `commit` as described returns false on the very message it's meant to answer. It needs to skip the message being handled, or append the words and the answer together.
- The phone needs the draft's first sentence before the commit so it can fetch audio, as it does with the speculative reply on cb4e7d49. That needs a way to read the draft's stream by key.
- A commit made while the draft is still streaming has to wait for the draft or carry on streaming into the log. The description doesn't say which.

The app keeps `sameWords` (letters and digits), so gap 9 goes away.

#### The race

```ts
// model.ts: one LanguageModel that races inside doStream.
const raced = (threadId: string, messageId?: string): LanguageModelV4 => ({
  ...base,
  doStream: async (opts) => {
    const fast = timedModel(S.fast).doStream({ ...opts, providerOptions: optionsFor(S.fastThinkingOff) });
    const strong = timedModel(S.strong).doStream({ ...opts, providerOptions: strongOptions, abortSignal: strongAbort.signal });
    const pick = await pickReply({ threadId, messageId, prompt: opts.prompt }); // Jev, or the saved pick
    (pick === "strong" ? fastAbort : strongAbort).abort();
    return pick === "strong" ? strong : fast;
  },
});
```

The wrapper can do all of this. Its arguments are the prompt and its options, so `threadId` and `messageId` come from a closure that `coachModel` builds for each call. Dropping `PickArgs` costs nothing, because the app already has both ids when it builds the call. A draft gets its own wrapper, so a partial's draft races too. Main's `router.ts` `routed()` has the same shape, except that main waits for Jev before it starts Sonnet.

#### The countdown follow-up

```ts
case "endingSoon": // 15 s before the end
  t.draft(`followUp:${e.handle}`, { ...ctx.followUpOptions(), appState: e.note });
  ctx.setHeld({ handle: e.handle });
  t.later(Math.max(0, e.endsAt - t.now), { event: "timeUp", handle: e.handle, line: e.line }, { key: `timeUp:${e.handle}` });
  return;
case "timeUp":
  if (ctx.held()?.handle !== e.handle) return;
  ctx.setHeld(null);
  t.say(e.line); // "Time!"
  if (!t.commit(`followUp:${e.handle}`)) t.reply(ctx.followUpOptions());
  return;
case "endMoved":
  t.drop(`followUp:${ctx.held()?.handle}`); // then draft again for the new end
// Words during the countdown: t.drop(`followUp:${handle}`) and reply as usual.
```

This removes gap 14 and the 500 ms offset. The end's own wake commits the draft, so the follow-up can't show before "Time!". The calls can't say these things:

- "Ten seconds." and "Time!" are app `say`s logged after the draft started. If a `say` counts as an answer, `commit` always fails here. It needs to ignore the app's own lines, or take the line to say first (`t.commit(key, { after: e.line })`).
- A follow-up drafted 15 s early can still be streaming at the end on a slow Sonnet turn. As with partials, the description doesn't say what `commit` does with an unfinished draft.
- The note the draft was made from is 15 s old by the end. That's fine for a countdown, because the end was known when the note was made.

### Where the API made the port work around it

Gaps 1 to 8 are fixed in cb4e7d49, and their workarounds are gone. Each one still needed is marked `TODO(gap N)` in the code.

- **9. A speculative reply is kept only for the exact partial words (trimmed).** Two transcripts of the same speech differ in case and punctuation. The page sends the partial's own text as the final words when the letters and digits match (`web/src/talk.ts`).
- **10. `coach.stop` with no `heard` ignores the reported playback position.** `t.stop()` uses it, but the public `stop` cuts at the text streamed so far. `interrupt` reads the reported position from the engine's reply row and passes it (`public.ts`).
- **12. An event that changes nothing still moves the log.** Every app event leaves a `seen:` record, and `keepSpeculation` drops the step when the log moved since the partial words (`row.seq !== run.s.lastSeq`). So the classifier's verdict on the previous message, landing between the partial words and the final ones, drops a reply for identical words. No workaround.
- **13. A dropped speculative call keeps its action running.** In the cut runs it ended a median 603 ms after the final words (433 ms to 2 s). The next call doesn't wait for it. Part of that time may be `callModel` in `coach.ts` waiting for the call's cost settlement; the log can't separate the two. No workaround.
- **14. A held call shows without waiting for a `t.later` wake due at its `at`.** `publish` waits only while `u:`, `p:` or `ev:` rows sit in the inbox, and an `advance` handles the inbox's `x:pub` before the due wakes it takes. The held call's own timer fires on time while a scheduled `advance` starts late, so a line due at the same moment lands after the answer. The app shows the follow-up 500 ms after the end (`followUpTiming` in handlers.ts), and `timeUp` leaves "Time!" out when it runs at or after the follow-up's `at`, so the thread never has them in the wrong order. A fix in the engine would be for `publish` to wait while a wake due at or before `at` is untaken.

Gap 11 (an early reply can't say a line before its answer) needs nothing now that say-only events leave a held call running, apart from gap 14.

## The port on the core build (d970fa0c)

This port is on branch `agent-core` (worktree `coach-agent-core`), made from the cb4e7d49 port, which stays as it was in `coach-inbox-engine`. The engine is `vendor/convex-dev-agent-core-d970fa0c.tgz`, written from its `docs/event-log.mdx` and the example's `race.ts` and `workoutRules.ts`.

The race is a model again. A reply asks for the model id `race` (`rules.ts`, `RACE`), and `coachModel` in `model.ts` returns `raced(...)` from `convex/inbox/raced.ts`. That wrapper starts Haiku and Sonnet, each with its own thinking setting, and asks `pickReply` at the same moment. It returns the stream of the model Jev picks and aborts the other. An opener line `pickReply` returns goes in front of the chosen model's first text. Jev's pick is saved on the turn's `coachTurns` row (`savePick`), so the calls after the turn's tool results use that model alone. On cb4e7d49 the engine did that.

Partial words are an event. `public.sendPartial` sends `{ event: "partial", id, text }`, and `on` drafts a reply under the final words' id with `t.draft(id, { ...replyOptions, user: text })`. When the final words arrive, `on` commits that draft if `sameWords` says they match in letters and digits. Otherwise it drops the draft and replies. The page no longer swaps in the partial's text (gap 9), because the comparison is the app's own.

A countdown's follow-up is drafted 8 s before the end (`DRAFT_AHEAD_MS`), with the note as `appState`. The same `on` sets `t.later` for the end. At the end, `timeUp` says "Time!" and commits the draft, and replies if the commit is refused. A `say` doesn't make a draft stale, so "Ten seconds." in between leaves it good. Words before the end drop it. `turnDone` became the `{ answer }` input: the start mark goes when an answer arrives with `more: false`. The 1.5 s merge rule reads `t.running.since` and `t.running.heard`. Gaps 9, 10, 12 and 14 need nothing here: `stop` with no `heard` cuts at the reported playback position, and a line said between the partial and the final words no longer drops the draft.

### Tests

All 83 pass. `tests/handlers.test.ts` has 31 rule cases against a fake `t` with `draft`, `commit`, `drop` and `drafts`. `tests/handlers.engine.test.ts` runs 16 cases on the real engine. Its partial cases send the event, and a cue said in between now keeps the draft (one call, the cue before the words). The gap 14 case in `tests/engine-bugs.test.ts` delays every timer by 40 ms and checks that "Time!" still comes before the follow-up. It passes by construction, because the end's own wake commits the follow-up.

### Latency: main, cb4e7d49 and d970fa0c on one runner

The runner, accounts, lines and pooling are the same as in "Main and cb4e7d49 on one runner" above, on rugged-shrimp-979 with real models. Before the push, the agentLog component's tables on rugged-shrimp-979 were emptied, because d970fa0c's schema rejects cb4e7d49's saved events (a `turnDone` event).

LATENCY_TABLE

| Partial words | Main median / p90 | cb4e7d49 median / p90 | d970fa0c median / p90 | Partials kept on d970fa0c |
| --- | --- | --- | --- | --- |
| none | 2,188 / 3,193 ms | 2,857 / 3,861 ms | 2,543 / 4,169 ms | — |
| same | 1,569 / 4,277 ms | 1,694 / 3,302 ms | 2,039 / 3,763 ms | 20 of 20 (30 of 30 over all 15 lines) |
| cut | 2,540 / 3,239 ms | 3,085 / 4,761 ms | 3,224 / 5,198 ms | 0 of 20 (the words changed) |

| Step, medians | Main | cb4e7d49 | d970fa0c |
| --- | --- | --- | --- |
| One `advance` (app code in it) | — | 245 ms (43 ms) | none 213 ms, same 160 ms, cut 243 ms (46 ms) |
| First `advance` after the final words | — | 402 ms | 319 ms |
| Hop to `callModel` | — | 19 ms | 15 ms |
| Final words to the model request | 334 ms | 534 ms | 456 ms |
| Request to first token | 542 ms | 510 ms | 661 ms |
| First token to first saved sentence | 283 ms | 566 ms | 527 ms |
| Advances from the final words to first audio | — | 4 (same 2, cut 8) | 2 (same 3, cut 4) |
| Cut: final words to the new request | — | 1,012 ms | 955 ms |

With no partial, d970fa0c is 314 ms faster than cb4e7d49 and 355 ms slower than main. The advance before the request is 80 ms shorter, and a turn runs half as many advances. The app's code is still about 45 ms of each, and the rest is the engine: `advance` runs `on` as a nested mutation for every input, on top of its two component calls. The request to first token was 150 ms slower than in the cb4e7d49 runs. The model and gateway are the same, so I read that as gateway spread between the two evenings, not the wrapper. The wrapper starts both models before it awaits the pick, and Jev answered before the chosen model's first token in all 60 turns.

Kept partials are slower on d970fa0c (2,039 against 1,694 ms). The draft's request goes out about 440 ms after the end of speech, about the same as cb4e7d49's speculative call, but its first token came 135 ms later (1,066 against 931 ms). The first sentence then took 635 ms against 480 ms. A test on the real engine shows `streaming()` and `speech.sentence` reading a committed draft's text word by word while it streams. So the extra time isn't a missing stream. On dev, 15 of 18 kept turns showed their first sentence only after the draft's call had ended. Those are mostly replies whose first sentence is the last text before a tool call or the end, which wait for the answer to be logged (the text-end gap above). The rest wait for the gateway's next burst. Cut mode still runs 4 advances before the new request, against 1 to 2 with no partial.

Per turn, no partial, averaged over the two runs:

| Turn | First audio | First `advance` | Hop to `callModel` | Request to first token | Advances to first audio |
| --- | --- | --- | --- | --- | --- |
| Hey coach, I'm doing legs today | 2,339 | 318 | 16 | 645 | 1 |
| Did ten squats at one thirty five | 2,634 | 311 | 15 | 565 | 3 |
| Same again | 2,464 | 303 | 14 | 572 | 3 |
| Start a ninety second rest | 2,687 | 317 | 14 | 558 | 4 |
| How much time is left | 2,473 | 282 | 49 | 670 | 3 |
| What should I do next | 2,426 | 331 | 22 | 673 | 2 |
| I hurt my left shoulder last month, remember that | 2,635 | 321 | 14 | 769 | 2 |
| What can I do instead of overhead press | 4,322 | 325 | 17 | 2,521 | 2 |
| I weigh one eighty two | 3,137 | 305 | 17 | 574 | 3 |
| Start a one minute plank | 2,454 | 311 | 17 | 631 | 4 |

The race picked Sonnet on 13 of 60 turns and saved a median 176 ms on those against main's `routed()`, the same as on cb4e7d49. `pickReply` took a median 150 ms.

### A throw in `on`

A throw in `on` rolls back that input's writes and calls and appends an `err:` event, and nothing retries it. None happened in the runs. Going through the rules, these are the inputs where a throw loses something:

- **A message.** The words stay in the thread, but they get no reply until the next input arrives, and a partial's draft for them is neither committed nor dropped. This is the only case that loses a response to the user's words.
- **`timeUp`.** The held row's `said` rolls back, so the app's `outcome` for the same end sees a follow-up still held and says nothing. The end gets neither "Time!" in the thread nor a follow-up.
- **`outcome`.** "Time!" and the reply to the end are lost.
- **`endingSoon`.** The follow-up is never drafted and `timeUp` never comes, but `outcome` then says "Time!" and replies, so nothing is lost.
- **`partial`.** No draft is made, and the final words get a normal reply.
- **`starting`.** No start mark and no "Starting."
- **An answer with `more: false`.** The start mark stays, so the next countdown starts from the old mark.

Things in `on` that can throw are the table reads in `rules.ts`, `markStart`, a routine's `control`, and options that name an unknown tool.

### What draft, commit and drop couldn't express

- **A sentence that ends where the text ends.** The live text has no mark for the end of a text part. A first sentence followed by a tool call or the end of the answer waits for the answer to be logged. This affects 6 of the 10 baseline turns, and it's the same on cb4e7d49.
- **Which draft is calling the model.** The model function gets `n = -1` for every draft, and a partial's draft and a countdown's follow-up can run at once. `coachModel` keeps per-call state (the app state read when the action starts, and pending cost settlements) by `${threadId}:-1:${reply}` in `coach.ts`. `callFor` in `model.ts` then takes the oldest draft entry no model has claimed, which is a guess.
- **The race's pick for the rest of the turn.** The call after an answer's tool results reuses the reply's options, so it would race again. The app saves Jev's pick under the newest words' id (`coachTurns`, `savePick`), and `coachModel` reads it back.
- **An opener line before the answer.** A model wrapper can only add it as text in the model's stream, so it goes into the answer's saved text. On cb4e7d49 the race's gate did the same.
- **A draft while the coach replies.** `draft` starts nothing while a call or its tools run, so partial words during a reply get no draft, and neither does a countdown ending during one. The same was true on cb4e7d49.

### App code against the cb4e7d49 port

Code lines (no comments or blanks) in the files that changed:

| File | cb4e7d49 | d970fa0c |
| --- | --- | --- |
| `convex/inbox/handlers.ts` | 98 | 112 |
| `convex/inbox/rules.ts` | 90 | 117 |
| `convex/inbox/model.ts` | 73 | 115 |
| `convex/inbox/raced.ts` | — | 66 |
| `convex/inbox/public.ts` | 152 | 149 |
| `convex/schema.ts` (`coachTurns`) | 516 | 522 |

That's 146 more lines, almost all for the race. The race wrapper is 66 lines, and saving and reading the pick and building each model with its own options is about 70 more. The turn rules grew by 14 lines: a draft and commit in place of `reply({ at, early })`, and a commit in place of the engine's `kept`. The gap workarounds went: `followUpTiming` and the late-wake check in `timeUp`, the reported-position lookup in `interrupt`, and the page's text swap.

## The core port on the fast build (98e15bc5)

Branch `agent-fast` (worktree `coach-agent-fast`) is the d970fa0c port with `vendor/convex-dev-agent-fast-98e15bc5.tgz`. It ran unchanged and passed all 83 tests. Three app changes use the new build. `speech.sentence` passes `live.done` to `sentences()`, so a sentence that ends a text part is spoken without waiting for more text. `coachModel` finds its call's entry under the engine's `call` id (`callKey` in `model.ts`) in place of `callFor`'s guess. The abort listener in `raced.ts` swallows a throw from the gateway when the engine aborts a finished stream; 20 calls logged that throw in the runs. The race's opener still goes in as text; `lead` isn't used yet.

| Partial words | Main | cb4e7d49 | d970fa0c | 98e15bc5 | Partials kept on 98e15bc5 |
| --- | --- | --- | --- | --- | --- |
| none | 2,188 / 3,193 ms | 2,857 / 3,861 ms | 2,543 / 4,169 ms | 2,317 / 4,042 ms | — |
| same | 1,569 / 4,277 ms | 1,694 / 3,302 ms | 2,039 / 3,763 ms | 1,757 / 3,324 ms | 30 of 30 |
| cut | 2,540 / 3,239 ms | 3,085 / 4,761 ms | 3,224 / 5,198 ms | 2,600 / 4,194 ms | 0 of 30 |

| Step, medians | Main | cb4e7d49 | d970fa0c | 98e15bc5 |
| --- | --- | --- | --- | --- |
| One `advance` (app code in it) | — | 245 ms (43) | 213 ms (46) | 215 ms (46) |
| First `advance` after the final words | — | 402 ms | 319 ms | 321 ms |
| Final words to the model request | 334 ms | 534 ms | 456 ms | 458 ms |
| Request to first token | 542 ms | 510 ms | 661 ms | 519 ms |
| First token to first saved sentence | 283 ms | 566 ms | 527 ms | 452 ms |
| Sentence to first audio | about 250 ms | 257 ms | 233 ms | 241 ms |
| Advances from the final words to first audio (none / same / cut) | — | 4 / 2 / 8 | 2 / 3 / 4 | 3 / 2 / 4 |

With no partial, 98e15bc5 is 226 ms faster than d970fa0c and 129 ms slower than main. Most of the gain is in the request to first token, which is gateway spread, and in the done flag (75 ms off first token to sentence). The advance is no faster: 215 ms, the first one after the final words 321 ms, and still about 3 per turn with no partial. The 2-call, 1.5 KB advance didn't show up in these numbers. One turn ("Hey coach") had a 2 s hop to `callModel` on one run; the other turns' hops are 13 to 19 ms.

Kept partials gained 282 ms over d970fa0c and are 188 ms behind main. The rest of the gap has one cause. `LogAgent.streaming()` with no key returns a committed draft only while it runs. In 17 of 28 kept turns the call finished within 60 ms of text-end (a one-sentence reply, or a sentence then a tool call). From then until the next `advance` logs the answer, `speech.sentence` sees neither the live text nor an answer. From the draft's done chunk to the runner seeing the sentence took a median 256 ms, at most 443 ms. The engine build has this as fix F.

Per turn, no partial, averaged over the two runs:

| Turn | First audio | First `advance` | Hop to `callModel` | Request to first token | Advances to first audio |
| --- | --- | --- | --- | --- | --- |
| Hey coach, I'm doing legs today | 3,689 | 329 | 995 | 1,959 | 3 |
| Did ten squats at one thirty five | 2,252 | 326 | 18 | 544 | 3 |
| Same again | 2,272 | 329 | 15 | 501 | 3 |
| Start a ninety second rest | 2,321 | 331 | 19 | 491 | 4 |
| How much time is left | 2,256 | 328 | 15 | 490 | 2 |
| What should I do next | 2,298 | 338 | 13 | 469 | 6 |
| I hurt my left shoulder last month, remember that | 2,664 | 316 | 19 | 788 | 1 |
| What can I do instead of overhead press | 4,038 | 308 | 18 | 2,230 | 2 |
| I weigh one eighty two | 2,949 | 303 | 16 | 505 | 3 |
| Start a one minute plank | 2,482 | 311 | 15 | 712 | 4 |

The race picked Sonnet on 13 of 60 turns and saved a median 187 ms on those against main's `routed()`. `pickReply` took a median 150 ms, and Jev never answered after the first token.

## Paired runs, builds 6ea5d937 to bf2cc1a1: the port beats main in all three modes

Earlier tables compared the port with main runs from other evenings, and the gateway's speed changes by a few hundred milliseconds from hour to hour. From 6ea5d937 on, each table comes from interleaved runs on rugged-shrimp-979: main, port, main, port, with 15 lines in each of the three modes per run. Main runs from the coach-main-fake worktree (`latency:runFixed`); the port runs from `inbox/latency:run`. The figures are first audio after the final words, in milliseconds, as median and p90 over both runs.

| Build | Mode | Main | Port | Port faster by |
| --- | --- | --- | --- | --- |
| 6ea5d937 (polling) | none | 2,152 / 3,152 | 2,112 / 3,824 | 40 |
| | same | 1,554 / 3,177 | 1,623 / 2,162 | -69 |
| | cut | 2,573 / 3,573 | 2,612 / 3,804 | -39 |
| 32b7d93e (sendAndStream) | none | 2,302 / 4,532 | 1,784 / 3,062 | 518 |
| | same | 1,544 / 3,153 | 1,624 / 2,834 | -80 |
| | cut | 2,499 / 3,684 | 1,864 / 3,246 | 635 |
| 1c28b377 (engine cache marks) | none | 2,200 / 3,651 | 1,756 / 2,314 | 444 |
| | same | 1,545 / 3,976 | 1,579 / 3,341 | -34 |
| | cut | 2,611 / 4,743 | 1,887 / 3,201 | 724 |
| 5b85d418 (draftAndStream) | none | 2,210 / 3,965 | 1,760 / 2,949 | 450 |
| | same | 1,573 / 2,815 | 1,171 / 2,603 | 402 |
| | cut | 2,592 / 4,292 | failed | |
| bf2cc1a1 (no aborts) | none | 2,346 / 2,717 | 1,809 / 3,279 | 537 |
| | same | 1,748 / 3,805 | 1,134 / 2,985 | 614 |
| | cut | 2,643 / 4,145 | 1,969 / 3,018 | 674 |

On bf2cc1a1, here is where the time goes for each baseline turn, port against main:

| Mode | Final words to request | Request to first token | First token to first audio |
| --- | --- | --- | --- |
| none | 147 / 314 | 546 / 585 | 406 / 536 |
| same | -429 / -308 | 513 / 626 | 428 / 543 |
| cut | 294 / 723 | 513 / 614 | 391 / 545 |

The port's request goes out sooner. `beforeSend` (rules.ts, `coachBeforeSend`) builds the reply in the send's own transaction. The race's inputs ride in the draft's `data` instead of being read again in the model call. A partial's draft starts from the runner's action with `draftAndStream`. From 32b7d93e on, the port's runner reads the first sentence from `sendAndStream`'s or `draftAndStream`'s `parts` (latency.ts, `send: "stream"`). Main still polls `firstCoachText`, so about 130 ms of the first-token-to-audio gap comes from the runner and not the engine. The phone's /speech endpoint polls on both.

The same-mode gap closed only when kept partials streamed (5b85d418). Until then, a partial's draft ran in a scheduled action and the runner polled for its text. Main cut median is 2,592–2,746 across the reruns, and the port is about 1,900 on 32b7d93e, 1c28b377 and bf2cc1a1.

The port's none-mode p90 on bf2cc1a1 (3,279) is worse than main's (2,717). On 1c28b377 and 5b85d418 it was better. It falls inside the spread between runs, but it isn't a win. None of the four slowest port turns lost its time in the engine:

| Line | First audio | Request after final | Request to first token | Token to sentence | Sentence to audio |
| --- | --- | --- | --- | --- | --- |
| What can I do instead of overhead press | 3,477 | 135 | 2,478 (Sonnet) | 4 | 239 |
| How do I do a plank | 3,446 | 135 | 569 | 1,819 (a tool call first) | 302 |
| I weigh one eighty two | 3,279 | 149 | 512 | 1,564 (logBodyWeight, then Sonnet) | 433 |
| Hey coach, I'm doing legs today | 3,127 | 185 | 752 | 16 | 1,553 (TTS) |

One turn waited on Sonnet's first token, two answered with a tool call before any text, so the sentence came from the call after the tool result, and one waited on speech. Main has the same tool-first answers, so the p90 gap between the two is spread in the model and TTS times.

### Prompt cache

Each call's `finish` usage is logged with modelParts (model.ts, `timed`), and main's comes from its `traces` rows. Both read about 11,300–12,000 tokens from Anthropic's cache per call and send about 260–350 uncached. That holds for a turn's first call and for the calls after tool results, and for Haiku and Sonnet alike. The only zero reads are a new account's first call. The app's own marks (`limits` on the system prompt, `cachedHistory` before the app state) did this up to 32b7d93e. From 1c28b377 on, the engine's `cache: "auto"` marks replace them, and the hit rate is the same. The 68 ms request-to-first-token gap on 6ea5d937 was gateway spread, not the cache: on 32b7d93e it was 556 against 555.

### What broke in these builds

- **5b85d418, cut mode.** `draftAndStream` runs a partial's draft in the caller's action. When the final words replaced it, the engine's `onAbort` (model.ts:68) aborted the request. raced.ts passed that abort to the gateway model, and the gateway's abort handler threw "The stream is not in a state that permits close". A throw in an abort listener goes to the isolate's uncaught handler, so the runner's whole action failed (request 484a6ffb53a3e834). Guarding raced.ts's forward until the stream returned didn't help, because the abort came before that (raced.ts:44, requests 7060a0e849f4c375 and 50a187be92d49fa8). Passing no signal and cancelling streams instead stopped the crash, but the run then hung, because 5b85d418 could end a replaced call only by aborting. bf2cc1a1 never aborts a signal and ends a call by cancelling the stream the model returned. raced.ts returns its chosen stream through `ended`, whose `cancel` cancels the model's stream.
- **5b85d418, attach.** `sendAndStream` with a same-words draft running elsewhere attaches to it, and `finished` resolves only when `parts` has been read to its end. `public.sendFinalAs` awaited `finished` alone and hung. It now reads `parts` first. The engine fix to resolve `finished` at the call's end is pending.
- **9d46b514 (in bf2cc1a1), tool info.** The info given to `argsFor` gained `message`. coach.ts's `withCall` spread the info into each tool function's args, and every tool failed its validator with "Unexpected field `message` in object", so nothing was logged and no timer started. `withCall` now passes only `input`, `toolCallId` and `threadId`.

## The final build (344a9137) and the inline build (783d6eed)

344a9137 renames the action-side draft to `startDraft`; the port needed nothing else. 783d6eed is 344a9137 plus one commit: `onComplete` runs the advance for a model result in a nested mutation instead of scheduling one. The two pairings ran one after the other on rugged-shrimp-979, each as main, port, main, port with 15 lines per mode per run. First audio, median / p90:

| Mode | Main | 344a9137 | Main | 783d6eed (inline) |
| --- | --- | --- | --- | --- |
| none | 2,183 / 4,120 | 1,756 / 3,318 | 2,257 / 3,164 | 1,687 / 2,879 |
| same | 1,718 / 3,054 | 1,097 / 2,713 | 1,494 / 3,613 | 1,116 / 2,679 |
| cut | 2,547 / 3,079 | 2,053 / 3,251 | 2,567 / 3,264 | 2,095 / 3,003 |

Both builds beat main in every mode and every run. The two are within each other's spread, because a turn's first sentence almost always comes from its first call, before any advance after a model result. Inline shortens the time from an answer of only tool calls to the next call's request from 577 to 534 ms (7 and 4 such answers).

Inline moves work into `onComplete`: its median goes from 76 to 198 ms, and its p90 from 97 to 414 ms. 16 of its 173 runs conflicted, 5 of them were retried, and all 16 were on the aiBudget component's `buckets` table (`rollupPhase`), the app's spend metering, which now runs inside `onComplete`'s transaction. Scheduled advances fall from 477 to 304, and their conflicts on `events` from 73 to 34. Prompt-cache reads stay at about 11,700–11,950 tokens per call.

### The exact final build (e24c4017)

e24c4017 is 344a9137 plus tests, docs and an `advanceInOnComplete` option that is off by default; the port needed no change. Paired the same way:

| Mode | Main | Port | Port faster by |
| --- | --- | --- | --- |
| none | 2,246 / 3,428 | 1,746 / 3,073 | 500 |
| same | 1,537 / 3,440 | 1,188 / 2,661 | 349 |
| cut | 2,629 / 3,495 | 2,054 / 3,480 | 575 |

The port wins every run, and its p90 is at or below main's in each mode. Server timings match 344a9137: `onComplete` median 74 ms, `advance` 117 ms with 80 conflicts on `events`, 573 ms from an answer of only tool calls to the next request.
