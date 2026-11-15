import ActivityKit
import Foundation

/// The workout on the lock screen and in the Dynamic Island: what you're doing, its clock, and
/// the coach's latest form reminder. Built by the app (LiveWorkout) from the same live data as
/// the Coach tab; the clock runs by itself, so it only changes when the phase does.
struct WorkoutAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    /// "High plank"
    var title: String
    /// "Set 2 of 3", "Side 1 of 2", "Rest", "Get ready", "Say done when you finish"
    var phase: String
    /// Counts down to this, when set.
    var countdownTo: Date?
    /// Counts up from this (a stopwatch), when set.
    var countUpFrom: Date?
    /// The latest form reminder, while it's fresh.
    var cue: String?
    /// The next routine step.
    var next: String?
    /// What the exercise looks like: a file in SharedPictures, when the app has saved one.
    var picture: String?
  }
}
