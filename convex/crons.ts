import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Stop stopwatches left running after a missed "done" (convex/watchdog.ts).
crons.interval("stopwatch watchdog", { minutes: 1 }, internal.watchdog.sweep, {});

export default crons;
