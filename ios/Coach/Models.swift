import Foundation

// Mirrors of the Convex documents the app reads. Numbers are Convex float64s (Double).

struct Workout: Decodable, Identifiable, Hashable {
  let _id: String
  let startedAt: Double
  let endedAt: Double?
  let title: String?
  let focus: String?
  let summary: String?
  let healthKitId: String?
  var id: String { _id }
}

struct SetRow: Decodable, Identifiable, Hashable {
  let _id: String
  let workoutId: String
  let exercise: String
  let at: Double
  let reps: Double?
  let weight: Double?
  let weightUnit: String?
  let durationSec: Double?
  let distance: Double?
  let distanceUnit: String?
  let rpe: Double?
  let side: String?
  let notes: String?
  var id: String { _id }
  var date: Date { Date(timeIntervalSince1970: at / 1000) }

  var summary: String {
    var parts: [String] = []
    if let reps { parts.append("\(reps.clean) reps") }
    if let weight { parts.append("\(weight.clean) \(weightUnit ?? "")".trimmed) }
    if let durationSec { parts.append(formatDuration(durationSec)) }
    if let distance { parts.append("\(distance.clean) \(distanceUnit ?? "")".trimmed) }
    if let side { parts.append(side) }
    if let rpe { parts.append("RPE \(rpe.clean)") }
    return parts.isEmpty ? "done" : parts.joined(separator: " · ")
  }
}

/// A workout with its sets (`training:history`, `training:unsyncedWorkouts`).
struct WorkoutDetail: Decodable, Identifiable, Hashable {
  let _id: String
  let startedAt: Double
  let endedAt: Double?
  let title: String?
  let focus: String?
  let summary: String?
  let healthKitId: String?
  let sets: [SetRow]
  var id: String { _id }
  var start: Date { Date(timeIntervalSince1970: startedAt / 1000) }
  var end: Date? { endedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
  var name: String { title ?? focus?.capitalized ?? "Workout" }
}

struct TimerRow: Decodable, Identifiable, Hashable {
  let _id: String
  let label: String
  /// Set when the countdown times an exercise; nil for rest.
  let exercise: String?
  /// "One minute per side": the clock shows each side in turn.
  let perSideSec: Double?
  let durationSec: Double
  let startedAt: Double
  let endsAt: Double
  let status: String
  var id: String { _id }
  var endDate: Date { Date(timeIntervalSince1970: endsAt / 1000) }
  var startDate: Date { Date(timeIntervalSince1970: startedAt / 1000) }
}

/// One step a timer's workflow will run (or ran): a cue, the end, the coach's follow-up.
struct TimerEvent: Decodable, Identifiable, Hashable {
  let _id: String
  let timerId: String
  let kind: String
  let text: String
  let at: Double
  let status: String
  let firedAt: Double?
  let detail: String?
  /// A cue with its own recording (a form reminder), fetched when it's planned.
  let audioUrl: String?
  var id: String { _id }
  var date: Date { Date(timeIntervalSince1970: at / 1000) }
  /// How late the workflow fired it, in milliseconds.
  var lateMs: Int? { firedAt.map { Int($0 - at) } }
}

struct ActivityRow: Decodable, Identifiable, Hashable {
  let _id: String
  let exercise: String
  let startedAt: Double
  var id: String { _id }
  var startDate: Date { Date(timeIntervalSince1970: startedAt / 1000) }
}

struct RoutineItem: Decodable, Hashable {
  let exercise: String
  let sets: Double?
  let reps: Double?
  let weight: Double?
  let weightUnit: String?
  let durationSec: Double?
  let distance: Double?
  let distanceUnit: String?
  let restSec: Double?
  let perSide: Bool?
  let notes: String?
  /// How to do it, from their trainer: said during the step.
  let cues: [String]?

  var target: String {
    var parts: [String] = []
    if let sets, let reps { parts.append("\(sets.clean) × \(reps.clean)") }
    // One set is the usual case, so only more than one is worth saying.
    else if let sets, sets > 1 { parts.append("\(sets.clean) sets") }
    else if let reps { parts.append("\(reps.clean) reps") }
    if let weight { parts.append("\(weight.clean) \(weightUnit ?? "")".trimmed) }
    if let durationSec { parts.append(formatDuration(durationSec) + (perSide == true ? " per side" : "")) }
    if let distance { parts.append("\(distance.clean) \(distanceUnit ?? "")".trimmed) }
    if let restSec { parts.append("rest \(formatDuration(restSec))") }
    return parts.joined(separator: " · ")
  }
}

struct Routine: Decodable, Identifiable, Hashable {
  let _id: String
  let name: String
  let focus: String?
  let notes: String?
  let items: [RoutineItem]
  var id: String { _id }
}

struct Current: Decodable {
  let workout: Workout?
  let routine: Routine?
  let sets: [SetRow]
  let timers: [TimerRow]
  let activities: [ActivityRow]
}

struct Exercise: Decodable, Identifiable, Hashable {
  let _id: String
  let userId: String?
  let name: String
  let aliases: [String]
  let category: String
  let measure: String
  let equipment: String?
  let muscles: [String]
  let howTo: String
  let cues: [String]
  var id: String { _id }
}

struct BodyWeight: Decodable, Identifiable, Hashable {
  let _id: String
  let weight: Double
  let unit: String
  let at: Double
  let source: String
  let healthKitId: String?
  var id: String { _id }
  var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct ChatMessage: Decodable, Identifiable, Hashable {
  let _id: String
  let role: String
  let text: String
  let at: Double
  let replyTo: String?
  let audioUrl: String?
  /// A quick "Starting a timer." from the fast path, before the real reply.
  let ack: Bool?
  /// An ack that is the phone's interjection ("Hmm, let me see."): shown, never spoken again.
  let opener: Bool?
  /// Exercises the reply explains; their pictures show under it.
  let shows: [String]?
  /// A link the reply made for the user to send (convex/gifts.ts): a routine for a friend.
  let share: Share?
  /// Saved routines shown under the reply, as they are now, to read and edit (convex/library.ts).
  let routineCards: [SavedRoutine]?
  struct Share: Decodable, Hashable {
    let url: String
    let label: String
  }
  /// A streamed reply: its sentences as they're written, each played once `ready`
  /// (convex/turnSpeech.ts). `streaming` until the turn is done.
  let parts: [Part]?
  let streaming: Bool?
  /// The app's own ID for a message it sent (agent:talk), to find it in the live list.
  let clientId: String?
  var id: String { _id }

  struct Part: Decodable, Hashable {
    let text: String
    let audioUrl: String?
    let ready: Bool
  }
}

// MARK: - Formatting

extension Double {
  /// 10.0 -> "10", 22.5 -> "22.5"
  var clean: String {
    truncatingRemainder(dividingBy: 1) == 0 ? String(Int(self)) : String(format: "%.1f", self)
  }
}

func formatDuration(_ seconds: Double) -> String {
  let s = Int(seconds.rounded())
  if s < 60 { return "\(s)s" }
  if s < 3600 { return s % 60 == 0 ? "\(s / 60)m" : "\(s / 60)m \(s % 60)s" }
  return "\(s / 3600)h \((s % 3600) / 60)m"
}

func clock(_ seconds: Double) -> String {
  let s = max(0, Int(seconds.rounded(.up)))
  return s >= 3600
    ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
    : String(format: "%d:%02d", s / 60, s % 60)
}
