// The shape of a camera pose reading (ios/Coach/PoseMath.swift measures it on the phone).
// Only numbers: no picture leaves the phone. Kept apart from pose.ts so schema.ts can use it.

import { v, type Infer } from "convex/values";

const n = v.optional(v.number());

/** Names match PoseMeasures.fields in PoseMath.swift. Angles in degrees, distances in cm. */
export const vPoseMeasures = v.object({
  torsoFromUpright: n,
  lean: n,
  bodyLine: n,
  hipLineCm: n,
  hipsAboveHeelsCm: n,
  hipsToHeelsCm: n,
  shoulderTwist: n,
  headLift: n,
  leftElbow: n,
  rightElbow: n,
  leftKnee: n,
  rightKnee: n,
  leftHip: n,
  rightHip: n,
  leftArm: n,
  rightArm: n,
});

export const vPoseReading = v.object({
  // A person in the picture this past second.
  seen: v.boolean(),
  // How long since it last saw a person (absent when it hasn't yet). The phone's label shows the
  // same thing, so what the user sees on the screen and what the coach hears agree.
  secondsSinceSeen: v.optional(v.number()),
  // How the phone read the last frame (size, turns, gravity, a few raw points), for debugging.
  debug: v.optional(v.string()),
  // Body parts it can't see ("ankles", "hands").
  missing: v.array(v.string()),
  measures: vPoseMeasures,
  // The movement going on now: full cycles of one measure (RepTracker.signals in PoseMath.swift).
  reps: v.optional(
    v.object({ signal: v.string(), count: v.number(), low: v.number(), high: v.number(), secondsSinceLast: v.number() }),
  ),
  // The last movement that stopped.
  lastSet: v.optional(v.object({ signal: v.string(), count: v.number(), secondsAgo: v.number() })),
});

export type PoseReading = Infer<typeof vPoseReading>;
