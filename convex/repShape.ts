// The shape of one rep as the phone's camera measured it (convex/reps.ts). Numbers only: no
// picture leaves the phone. Kept apart from reps.ts so schema.ts can use it, like poseShape.ts.

import { v, type Infer } from "convex/values";

/** Where a rep row came from: counted live during a workout, a replay of recorded pose, or a test. */
export const vRepSource = v.union(v.literal("live"), v.literal("replay"), v.literal("test"));

/**
 * What the phone computes for each rep. Distances are in torso lengths (shoulder midpoint to hip
 * midpoint, averaged over the set), so they compare across camera distances; times in seconds.
 */
/**
 * trackingGaps: the body was lost for a moment. enginesDisagree: another pose engine saw a
 * different rep. quick: under half a second. noTop: never got back to the top. swingBefore: a
 * movement just before it that wasn't counted as a rep.
 */
export const vRepDoubt = v.union(
  v.literal("trackingGaps"),
  v.literal("enginesDisagree"),
  v.literal("quick"),
  v.literal("noTop"),
  v.literal("swingBefore"),
);

export const repFeatureFields = {
  // 1 for the set's first rep.
  index: v.number(),
  // The rep's start and end, ms since epoch on the phone's clock.
  startedAt: v.number(),
  endedAt: v.number(),
  // Range of motion of the moving point (hips in a squat, shoulders in a push-up), in torso lengths.
  depth: v.number(),
  // Lowering and lifting phases, in seconds.
  eccentricSec: v.number(),
  concentricSec: v.number(),
  // Concentric distance over concentric time, in torso lengths per second.
  meanConcentricVelocity: v.number(),
  // |left - right| / max(left, right) of the paired joint's range of motion, 0 to 1.
  asymmetry: v.optional(v.number()),
  // Per joint ("leftKnee", "rightHip"...): degrees its angle at the rep's turnaround moved from
  // the same point in rep 1 of the set. Positive or negative.
  drift: v.optional(v.record(v.string(), v.number())),
  // How closely a second pose engine's count and phases matched this one, 0 to 1.
  engineAgreement: v.optional(v.number()),
  // Why the phone isn't sure this rep was counted right. Empty or absent when it is sure.
  doubts: v.optional(v.array(vRepDoubt)),
};

export const vRepFeatures = v.object(repFeatureFields);
export type RepFeatures = Infer<typeof vRepFeatures>;
