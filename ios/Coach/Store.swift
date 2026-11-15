import AVFoundation
import ConvexMobile
import Foundation
import UIKit
import UserNotifications

/// Live state of today's workout, plus the timer alarms (in-app and as notifications).
@MainActor
final class TrainingStore: ObservableObject {
  @Published var current: Current?
  @Published var now = Date()

  weak var session: CoachSession?
  private var tasks: [Task<Void, Never>] = []
  private var ticker: Timer?
  @Published var events: [TimerEvent] = []

  func start() {
    stop()
    tasks.append(
      Task { [weak self] in
        for await value in Backend.client.live("training:current", as: Current.self) {
          guard let self, let value else { continue }
          self.current = value
          self.scheduleNotifications(for: value.timers)
        }
      })
    tasks.append(
      Task { [weak self] in
        for await value in Backend.client.live("timerFlow:events", as: [TimerEvent].self) {
          guard let self, let value else { continue }
          self.handle(value)
        }
      })
    ServerClock.shared.start()
    ticker = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.tick() }
    }
    if !UserDefaults.standard.bool(forKey: "shotDemo") {
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }
  }

  func stop() {
    // Scheduled countdown sounds would still play after sign-out.
    for case let p?? in scheduled.values { p.stop() }
    scheduled = [:]
    UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
    tasks.forEach { $0.cancel() }
    tasks = []
    ticker?.invalidate()
    ticker = nil
    current = nil
    events = []
  }

  var runningTimers: [TimerRow] {
    (current?.timers ?? []).filter { $0.status == "running" && $0.endDate > now.addingTimeInterval(-3) }
  }

  private func tick() {
    // Views redraw on `now`; four times a second is plenty. Cues are checked every tick.
    if Date().timeIntervalSince(now) > 0.24 { now = Date() }
    scheduleCues()
  }

  /// The workflow plans each countdown sound for an exact server time. Convert it to this
  /// phone's clock and schedule it on the audio device, so the phone and the web play together
  /// instead of each playing whenever it hears the step fired. Canceled cues are stopped.
  private func handle(_ events: [TimerEvent]) {
    self.events = events
    for e in events { if let url = e.audioUrl { session?.cues.add(e.text, url: url) } }
    scheduleCues()
  }

  private var scheduled: [String: AVAudioPlayer?] = [:]

  private func scheduleCues() {
    let clock = ServerClock.shared
    for e in events where e.kind != "followUp" {
      if e.status == "canceled" {
        if let p = scheduled[e._id], let p {
          AudioLog.shared.note(p.isPlaying ? "cue.cut" : "cue.canceled", e.text, planned: e.at, ms: p.isPlaying ? p.currentTime * 1000 : nil, detail: "plan canceled")
          p.stop()
        }
        scheduled[e._id] = .some(nil)
        continue
      }
      guard scheduled[e._id] == nil else { continue }
      let lead = clock.secondsUntil(serverMs: e.at)
      let at = Date().addingTimeInterval(lead)
      if lead > 2.5 { continue }  // schedule near the moment, with a fresh clock
      if lead < -0.03 {
        // Missed it (the app was asleep): skip numbers rather than play them out of sync, but
        // still say the end if it's only a little late.
        if e.kind == "end", lead > -1.5 { session?.cue(e.text, final: true) }
        AudioLog.shared.note(e.kind == "end" && lead > -1.5 ? "cue.late" : "cue.missed", e.text, planned: e.at, detail: "seen \(Int(-lead * 1000))ms after its time")
        scheduled[e._id] = .some(nil)
        continue
      }
      if e.kind == "cue", session?.allowsCountdownNumbers == false {
        AudioLog.shared.note("cue.skipped", e.text, planned: e.at, detail: "coach talking")
        scheduled[e._id] = .some(nil)
        continue
      }
      let player = session?.cues.schedule(e.kind == "start" ? nil : e.text, at: at)
      if player == nil { AudioLog.shared.note("cue.unplayed", e.text, planned: e.at, detail: "no clip, or too late") }
      scheduled[e._id] = .some(player)
      let kind = e.kind, text = e.text
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0, lead - 0.1)) { [weak self] in
        self?.session?.cueMoment(kind: kind, text: text)
      }
    }
  }

  /// A notification per running timer, so it rings even with the app in the background.
  private func scheduleNotifications(for timers: [TimerRow]) {
    let center = UNUserNotificationCenter.current()
    let running = timers.filter { $0.status == "running" && $0.endDate > Date() }
    center.getPendingNotificationRequests { pending in
      let keep = Set(running.map { "timer-\($0._id)" })
      let stale = pending.map(\.identifier).filter { $0.hasPrefix("timer-") && !keep.contains($0) }
      center.removePendingNotificationRequests(withIdentifiers: stale)
      let existing = Set(pending.map(\.identifier))
      for t in running where !existing.contains("timer-\(t._id)") {
        let content = UNMutableNotificationContent()
        content.title = t.label
        content.body = "Time's up."
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        let trigger = UNTimeIntervalNotificationTrigger(
          timeInterval: max(1, t.endDate.timeIntervalSinceNow), repeats: false)
        center.add(UNNotificationRequest(identifier: "timer-\(t._id)", content: content, trigger: trigger))
      }
    }
  }

  // MARK: Actions (with optimistic updates so the list reacts instantly)

  func deleteSet(_ set: SetRow) {
    Task {
      try? await Backend.client.run(
        "training:deleteSet", with: ["setId": set._id],
        optimisticUpdate: { store in
          guard var c = try store.getQuery("training:current", yielding: OptimisticCurrent.self) else { return }
          c.sets.removeAll { $0["_id"] == .string(set._id) }
          try store.setQuery("training:current", to: c)
        })
    }
  }

  func cancelTimer(_ t: TimerRow) {
    Task { try? await Backend.client.run("training:cancelTimer", with: ["timerId": t._id]) }
  }

  func extendTimer(_ t: TimerRow, seconds: Double) {
    Task { try? await Backend.client.run("training:extendTimer", with: ["timerId": t._id, "seconds": seconds]) }
  }

  func finishActivity(_ a: ActivityRow) {
    Task { try? await Backend.client.run("training:finishActivity", with: ["activityId": a._id]) }
  }

  func startTimer(seconds: Double, label: String) {
    Task {
      try? await Backend.client.run(
        "training:startTimer", with: ["label": label, "durationSec": seconds])
    }
  }

  func finishWorkout() {
    Task { try? await Backend.client.run("training:finishWorkout") }
  }
}

/// `training:current` as loosely-typed JSON, for editing inside an optimistic update.
struct OptimisticCurrent: Codable {
  var workout: JSONValue?
  var routine: JSONValue?
  var sets: [[String: JSONValue]]
  var timers: [JSONValue]
  var activities: [JSONValue]
}

/// Any JSON value, so optimistic updates can round-trip documents they don't model.
enum JSONValue: Codable, Hashable {
  case null, bool(Bool), number(Double), string(String), array([JSONValue]), object([String: JSONValue])

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let b = try? c.decode(Bool.self) { self = .bool(b) }
    else if let n = try? c.decode(Double.self) { self = .number(n) }
    else if let s = try? c.decode(String.self) { self = .string(s) }
    else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
    else { self = .object(try c.decode([String: JSONValue].self)) }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let b): try c.encode(b)
    case .number(let n): try c.encode(n)
    case .string(let s): try c.encode(s)
    case .array(let a): try c.encode(a)
    case .object(let o): try c.encode(o)
    }
  }
}
