import ActivityKit
import Combine
import Foundation

/// Keeps one Live Activity in step with the workout: started when a timer, stopwatch or routine
/// step is on, updated when its phase changes (the clock itself ticks on the lock screen), ended
/// when nothing is.
@MainActor
final class LiveWorkout: ObservableObject {
  private weak var training: TrainingStore?
  private var run: RoutineRun?
  private var runTask: Task<Void, Never>?
  private var tick: AnyCancellable?
  private var activity: Activity<WorkoutAttributes>?
  private var shown: WorkoutAttributes.ContentState?

  func start(training: TrainingStore) {
    self.training = training
    // Ones left over from a previous launch.
    for a in Activity<WorkoutAttributes>.activities { Task { await a.end(nil, dismissalPolicy: .immediate) } }
    runTask?.cancel()
    runTask = Task { [weak self] in
      for await value in Backend.client.live("routineRun:current", as: RoutineRun?.self) {
        guard let self, let value else { continue }
        self.run = value
        SpeechHints.exercises = value?.items.map(\.exercise) ?? []
        self.refresh()
      }
    }
    tick = training.$now.sink { [weak self] _ in self?.refresh() }
  }

  func stop() {
    runTask?.cancel()
    tick = nil
    show(nil)
  }

  private var fetching = Set<String>()

  private func refresh() {
    guard var s = state() else { return show(nil) }
    // The picture, once the app has saved one for the lock screen.
    if SharedPictures.has(s.title) {
      s.picture = SharedPictures.fileName(for: s.title)
    } else if !fetching.contains(s.title) {
      let name = s.title
      fetching.insert(name)
      Task { [weak self] in
        if let (img, _) = await PictureCache.image(for: name) { SharedPictures.save(img, for: name) }
        self?.refresh()
      }
    }
    show(s)
  }

  private func show(_ s: WorkoutAttributes.ContentState?) {
    guard s != shown else { return }
    shown = s
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
      NSLog("LiveWorkout: Live Activities are turned off for Coach")
      return
    }
    if let s {
      let content = ActivityContent(state: s, staleDate: nil)
      if let activity, activity.activityState == .active {
        Task { await activity.update(content) }
      } else {
        do {
          activity = try Activity.request(attributes: WorkoutAttributes(), content: content, pushType: nil)
          NSLog("LiveWorkout: started \(s.title)")
        } catch {
          // Try again on the next change (it can't start while the app is in the background).
          NSLog("LiveWorkout: couldn't start: \(error)")
          activity = nil
          shown = nil
        }
      }
    } else if let a = activity {
      activity = nil
      Task { await a.end(nil, dismissalPolicy: .immediate) }
    }
  }

  private func state() -> WorkoutAttributes.ContentState? {
    guard let training else { return nil }
    let clock = ServerClock.shared
    let date = { (ms: Double) in Date().addingTimeInterval(clock.secondsUntil(serverMs: ms)) }
    // Whole seconds, so the same moment doesn't look like a change on every tick.
    let round = { (d: Date) in Date(timeIntervalSince1970: d.timeIntervalSince1970.rounded()) }
    let now = Date()

    var next: String?
    var setText: String?
    if let run, Int(run.item) < run.items.count {
      let i = Int(run.item)
      if i + 1 < run.items.count { next = run.items[i + 1].label }
      if let sets = run.items[i].sets, sets > 1 { setText = "Set \(Int(run.set) + 1) of \(Int(sets))" }
    }
    let cue = training.events.last {
      $0.kind == "cue" && $0.audioUrl != nil && $0.status == "fired" && now.timeIntervalSince($0.date) < 20
    }?.text

    if let t = training.runningTimers.first {
      let start = date(t.startedAt), end = date(t.endsAt)
      let title = t.exercise ?? t.label
      if now < start {
        let phase = start.timeIntervalSince(now) > 4 ? "Rest" : "Get ready"
        return .init(title: title, phase: "\(phase) · \(setText ?? "next set")", countdownTo: round(start), cue: nil, next: next)
      }
      if let per = t.perSideSec {
        let switchAt = start.addingTimeInterval(per)
        let first = now < switchAt
        return .init(
          title: title, phase: first ? "Side 1 of 2" : "Side 2 of 2", countdownTo: round(first ? switchAt : end), cue: cue, next: next)
      }
      return .init(title: title, phase: setText ?? (t.exercise == nil ? "Timer" : "Hold"), countdownTo: round(end), cue: cue, next: next)
    }
    if let a = training.current?.activities.first {
      return .init(title: a.exercise, phase: "Stopwatch", countUpFrom: round(a.startDate), cue: nil, next: next)
    }
    if let run, run.status == "waiting", Int(run.item) < run.items.count {
      return .init(title: run.items[Int(run.item)].label, phase: "Say done when you finish", cue: nil, next: next)
    }
    return nil
  }
}

/// The running routine (convex/routineRun.ts `current`), for the Live Activity.
struct RunItem: Decodable, Hashable {
  let exercise: String
  let sets: Double?
  /// "Threaded needle, ten seconds a side, three sets"
  let label: String
}

struct RoutineRun: Decodable, Hashable {
  let _id: String
  let name: String
  let status: String
  let item: Double
  let set: Double
  let items: [RunItem]
}
