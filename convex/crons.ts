import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Stop stopwatches left running after a missed "done" (convex/watchdog.ts).
crons.interval("stopwatch watchdog", { minutes: 1 }, internal.watchdog.sweep, {});

// A model reviews the last hour's turns for mistakes and slow spots (convex/review.ts).
crons.interval("review turns", { hours: 1 }, internal.review.run, {});

// Plans the week on Sunday evening and writes the morning line, in each user's own time, for
// users with the planner on (convex/planner.ts).
crons.hourly("planner", { minuteUTC: 5 }, internal.planner.tick, {});

export default crons;
