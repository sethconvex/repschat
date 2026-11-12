// Loads the exercise media libraries' name indexes into `mediaIndex` (see convex/images.ts).
// Usage: node scripts/import-media.mjs   (run once; it clears nothing, so don't run it twice)
import { execFileSync } from "node:child_process";

const HY = "https://raw.githubusercontent.com/hasaneyldrm/exercises-dataset/main/";
const FEDB = "https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/";

const gym = await (await fetch(`${HY}data/exercises.json`)).json();
const fedb = await (await fetch(`${FEDB}dist/exercises.json`)).json();

const rows = [
  ...gym
    .filter((e) => e.gif_url)
    .map((e) => ({ source: "gymvisual", name: e.name, files: [HY + e.gif_url], credit: e.attribution || "© Gym visual — https://gymvisual.com/" })),
  ...fedb
    .filter((e) => e.images?.length)
    .map((e) => ({ source: "free-exercise-db", name: e.name, files: e.images.map((i) => `${FEDB}exercises/${i}`) })),
];

for (let i = 0; i < rows.length; i += 200) {
  const batch = rows.slice(i, i + 200);
  execFileSync("npx", ["convex", "run", "images:importMedia", JSON.stringify({ rows: batch })], { stdio: ["ignore", "ignore", "inherit"] });
  console.log(`${i + batch.length} / ${rows.length}`);
}
