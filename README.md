# Coach

Coach is a voice workout coach. You prop up your phone, start a routine and talk to it: "I did 12, that was hard", "give me 30 seconds", "how's my form?". The coach logs the set, runs the rest timer, counts reps from the camera and talks back. It runs on the web and on iPhone (with an Apple Watch app and widgets), with one Convex backend behind both.

## Layout

- `convex/` is the backend: the coach's conversation, the workout tables, timers, auth, email, push and speech.
- `web/` is the React app (Vite), including the landing page and its demo.
- `ios/` is the iPhone, Watch and widget apps. `ios/project.yml` generates the Xcode project with XcodeGen.
- `scripts/` holds the latency suite, the pose model check and a media importer.
- `vendor/` holds builds of `@convex-dev/agent` and `@convex-dev/auth` that `package.json` installs from tarballs.

## How a turn works

Each user has one conversation thread, kept as an append-only log by `@convex-dev/agent/log` (`convex/inbox/coach.ts`). Everything that reaches the coach goes into that thread's inbox: words said or typed, a timer ending, a camera result, a stop. The engine's `advance` is the only function that writes the log, and `convex/inbox/handlers.ts` holds the rules for what each kind of input does.

The model for a turn is chosen in `convex/router.ts`. The first call goes to the fast model while Jev, a small decision model on the Convex AI Gateway, reads the user's words and the recent lines. If Jev judges that the turn needs careful reasoning, the fast request is cancelled before it returns anything and the same request goes to the strong model (`COACH_STRONG_MODEL`). Jev also judges when the user has finished speaking (`convex/agent.ts`, `heardAll`).

Tools that start something long-running, such as a stopwatch or a camera check, return a handle at once and report back through `coach.addToolOutput` when they end. Countdowns live in `convex/timerFlow.ts`.

Pose runs on the device. The iPhone uses MediaPipe, YOLO or RTMPose through Core ML (`ios/Coach/PoseEngine.swift`), and the web runs RTMPose with onnxruntime-web (`web/src/pose/`). Only joint angles go to the server.

## Running it

```sh
npm install
npx convex dev        # creates .env.local with VITE_CONVEX_URL and pushes convex/
npm run web:dev       # http://localhost:5183
```

`npm run typecheck` checks the backend. `npm run deploy` pushes the backend once, builds the web app and uploads it to Convex static hosting.

Model calls go through the Convex AI Gateway. Set these on the deployment with `npx convex env set`:

- `SITE_URL`, `PASSKEY_RP_ID`, `PASSKEY_ORIGIN` for sign-in with passkeys
- `COACH_MODEL`, `COACH_FAST_MODEL`, `COACH_STRONG_MODEL` for the models (see `convex/settings.ts` for the rest of the `COACH_*` settings)
- `ELEVENLABS_API_KEY` for the coach's voice
- `SENDER_EMAIL`, `SENDER_NAME` for email
- `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` for push notifications
- `APPLE_AUDIENCES` for Sign in with Apple

### iPhone

```sh
cd ios
xcodegen
open Coach.xcodeproj
```

The app talks to the deployment named in `ios/Coach/Backend.swift`.

## Debugging the coach

`CLAUDE.md` lists the `devtools` commands for dumping a user's chat, tracing one turn and running a test turn with `agent:talkAs`. When a reply is wrong, check which model answered before changing the prompt.

`sh scripts/install-hooks.sh` installs a post-commit hook that runs `scripts/latency.sh` in the background. It deploys to the dev deployment, times how long the coach takes to start talking on fixed sample conversations, and writes the results to `.latency/`.
