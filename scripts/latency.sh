#!/bin/sh
# Measures how long the coach takes to start talking on fixed sample conversations, with every
# model setting pinned (convex/latency.ts), and compares with the last run on the same settings.
# Deploys the working tree to the dev deployment first. Runs after every commit (post-commit
# hook, installed by scripts/install-hooks.sh); results go to .latency/ and the latencyRuns table.
cd "$(dirname "$0")/.." || exit 1
label="$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- convex || echo -dirty)"
mkdir -p .latency
npx convex dev --once >/dev/null 2>&1 || { echo "latency: deploy failed" >&2; exit 1; }
npx convex run latency:run "{\"label\":\"$label\"}" 2>/dev/null | tee ".latency/$label.json"
