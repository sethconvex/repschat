import { expect, test } from "vitest";
import { stableSentences } from "../convex/legacy";
const full = "For most people, start with holds of twenty seconds. If your hips sag, stop there. Done";
test("no split moves as text arrives", () => {
  const last = stableSentences(full, true);
  for (let k = 1; k <= full.length; k++) {
    const now = stableSentences(full.slice(0, k), false);
    now.forEach((p, i) => expect(p).toBe(last[i]));
  }
  expect(last).toEqual(["For most people,", "start with holds of twenty seconds.", "If your hips sag, stop there.", "Done"]);
});
