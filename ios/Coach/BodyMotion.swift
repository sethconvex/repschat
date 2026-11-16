import Foundation
import QuartzCore

// Kept apart from RepLive.swift (which needs ConvexMobile) so ios/PoseChecks/run.sh checks it on
// the Mac.

// MARK: - The coach's voice, timed to the body

/// Whether the user is mid-rep in front of the camera, for holding the coach's voice until the
/// rep is done. Set from the camera's frames; with the camera off it never holds anything.
@MainActor
final class BodyMotion {
  static let shared = BodyMotion()

  /// Longest the voice waits for a rep.
  static let cap = 3.0

  private var tracking = false
  private var midRep = false
  private var still = false
  /// When the last frame came (media clock).
  private var at = 0.0

  func update(seen: Bool, midRep: Bool, still: Bool, at: Double) {
    tracking = seen
    self.midRep = seen && midRep
    self.still = still
    self.at = at
  }

  func cameraOff() {
    tracking = false
    midRep = false
  }

  /// Mid-rep now, by a frame from the last half second.
  private var moving: Bool { tracking && midRep && !still && CACurrentMediaTime() - at < 0.5 }

  /// Waits while a rep is under way: until it's done, the user is still for 400 ms, the camera
  /// loses them, or `cap` seconds. Nil when there was nothing to wait for; else how long it waited
  /// and why it stopped. Never fails, so nothing waiting on it is dropped.
  func waitForBreak() async -> (ms: Double, why: String)? {
    guard moving else { return nil }
    let start = CACurrentMediaTime()
    while true {
      try? await Task.sleep(for: .milliseconds(40))
      let waited = CACurrentMediaTime() - start
      let why: String?
      if !tracking || CACurrentMediaTime() - at >= 0.5 { why = "camera lost them" }
      else if still { why = "still" }
      else if !midRep { why = "rep done" }
      else if waited >= Self.cap { why = "cap" }
      else { why = nil }
      if let why { return ((waited * 1000).rounded(), why) }
    }
  }
}
