# Coach

## Fix systems, not symptoms

When something goes wrong, find the part of the system that produced it and change that, so the whole class of bug goes away. Don't patch the one case you saw.

For the coach's model this means: don't add a special-case sentence to the prompt or a tool description for each bad reply ("a bare 'give me 30 seconds' during a stretch is for that exercise"). Look for what made the model choose wrong, such as a prompt example that maps a phrase to an action, two tool fields that can disagree, or state the model can't see, and fix that.

## Check your own work before showing it

Before showing Seth anything (a video, screenshots, a build), go through it as a user would and fix every problem you see. Show it when you'd ship it. List only the problems you couldn't fix, and why.

## Debugging the coach

When a reply is wrong, find out which model answered before changing the prompt. Jev routes each turn (convex/router.ts). A turn sent to Haiku often skips rules that Sonnet follows, so rewording a rule won't fix a routing miss.

- `npx convex run devtools:chatDump '{"userId":...,"n":60}'`: the chat as the app shows it, with each turn's tool actions and message IDs.
- `npx convex run devtools:trace '{"messageId":...}'`: one turn's steps. Shows the Jev score, which model answered, the fast path and any timers.
- `npx convex run devtools:turnTimes '{"userId":...,"n":3}'`: the same for the last few turns.
- `npx convex run jevProbe:route '{"said":["..."]}'`: the live router's score for each phrase.
- `npx convex run agent:talkAs '{"userId":<test user>,"text":"...","clientId":"t1","speak":false}'`: one real turn on a test account, in about ten seconds.

Check a model-behavior fix with talkAs a few times before any long run, such as a 4-minute review recording. Repeated user lines that match something the coach just said are the mic hearing the coach (ios/Coach/EchoText.swift), not the user.
