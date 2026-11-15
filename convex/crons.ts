import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Stop stopwatches left running after a missed "done" (convex/watchdog.ts).
crons.interval("stopwatch watchdog", { minutes: 1 }, internal.watchdog.sweep, {});

// A model reviews the last hour's turns for mistakes and slow spots (convex/review.ts).
crons.interval("review turns", { hours: 1 }, internal.review.run, {});

export default crons;
