import Charts
import SwiftUI

struct HistoryView: View {
  @State private var workouts: [WorkoutDetail] = []
  @State private var weights: [BodyWeight] = []
  @State private var tab = 0

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        Picker("", selection: $tab) {
          Text("Workouts").tag(0)
          Text("Exercises").tag(1)
          Text("Body weight").tag(2)
        }
        .pickerStyle(.segmented)
        .padding()

        switch tab {
        case 0: workoutList
        case 1: exerciseList
        default: BodyWeightView(weights: weights)
        }
      }
      .navigationTitle("History")
      .navigationDestination(for: WorkoutDetail.self) { WorkoutDetailView(workout: $0) }
      .navigationDestination(for: String.self) { ExerciseProgressView(exercise: $0) }
      .task {
        for await v in Backend.client.live("training:history", ["limit": 100.0], as: [WorkoutDetail].self) {
          if let v { workouts = v }
        }
      }
      .task {
        for await v in Backend.client.live("training:bodyWeights", as: [BodyWeight].self) {
          if let v { weights = v }
        }
      }
    }
  }

  private var workoutList: some View {
    List {
      if workouts.isEmpty {
        Text("Workouts you log show up here.").foregroundStyle(.secondary)
      }
      ForEach(workouts) { w in
        NavigationLink(value: w) {
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(w.name).font(.headline)
              Spacer()
              if w.healthKitId != nil {
                Image(systemName: "heart.fill").foregroundStyle(.pink).font(.caption)
              }
            }
            Text(w.start.formatted(date: .abbreviated, time: .shortened))
              .font(.caption).foregroundStyle(.secondary)
            Text(exerciseSummary(w)).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
          }
        }
      }
    }
  }

  private var exerciseList: some View {
    let all = workouts.flatMap(\.sets)
    let counts = Dictionary(grouping: all, by: \.exercise)
      .map { ($0.key, $0.value.count, $0.value.map(\.at).max() ?? 0) }
      .sorted { $0.2 > $1.2 }
    return List {
      if counts.isEmpty { Text("Exercises you log show up here.").foregroundStyle(.secondary) }
      ForEach(counts, id: \.0) { name, n, last in
        NavigationLink(value: name) {
          HStack {
            Text(name)
            Spacer()
            Text("\(n) sets").foregroundStyle(.secondary)
          }
        }
      }
    }
  }

  private func exerciseSummary(_ w: WorkoutDetail) -> String {
    var seen: [String] = []
    for s in w.sets where !seen.contains(s.exercise) { seen.append(s.exercise) }
    let duration = w.end.map { " · \(formatDuration($0.timeIntervalSince(w.start)))" } ?? " · in progress"
    return (seen.isEmpty ? "No sets" : seen.joined(separator: ", ")) + duration
  }
}

struct WorkoutDetailView: View {
  let workout: WorkoutDetail

  var body: some View {
    List {
      Section {
        if let s = workout.summary { Text(s) }
        LabeledContent("Started", value: workout.start.formatted(date: .abbreviated, time: .shortened))
        if let end = workout.end {
          LabeledContent("Duration", value: formatDuration(end.timeIntervalSince(workout.start)))
        }
        LabeledContent("Apple Health", value: workout.healthKitId == nil ? "Not saved yet" : "Saved")
      }
      ForEach(grouped, id: \.0) { name, sets in
        Section(name) {
          ForEach(Array(sets.enumerated()), id: \.element._id) { i, s in
            HStack {
              Text("Set \(i + 1)").foregroundStyle(.secondary)
              Spacer()
              Text(s.summary).monospacedDigit()
            }
          }
        }
      }
    }
    .navigationTitle(workout.name)
  }

  private var grouped: [(String, [SetRow])] {
    var order: [String] = []
    var map: [String: [SetRow]] = [:]
    for s in workout.sets.sorted(by: { $0.at < $1.at }) {
      if map[s.exercise] == nil { order.append(s.exercise) }
      map[s.exercise, default: []].append(s)
    }
    return order.map { ($0, map[$0]!) }
  }
}

struct ExerciseProgressView: View {
  let exercise: String
  @State private var sets: [SetRow] = []

  private enum Metric: String, CaseIterable { case weight = "Weight", reps = "Reps", time = "Time", volume = "Volume" }
  @State private var metric: Metric = .weight

  var body: some View {
    List {
      Section {
        Picker("", selection: $metric) {
          ForEach(available, id: \.self) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        Chart(points, id: \.0) { day, value in
          LineMark(x: .value("Day", day), y: .value(metric.rawValue, value))
            .foregroundStyle(Color.accent)
          PointMark(x: .value("Day", day), y: .value(metric.rawValue, value))
            .foregroundStyle(Color.accent)
        }
        .frame(height: 220)
        Text(caption).font(.caption).foregroundStyle(.secondary)
      }
      Section("Bests") {
        if let w = sets.max(by: { ($0.weight ?? 0) < ($1.weight ?? 0) }), w.weight != nil {
          LabeledContent("Heaviest", value: w.summary)
        }
        if let r = sets.max(by: { ($0.reps ?? 0) < ($1.reps ?? 0) }), r.reps != nil {
          LabeledContent("Most reps", value: r.summary)
        }
        if let t = sets.max(by: { ($0.durationSec ?? 0) < ($1.durationSec ?? 0) }), t.durationSec != nil {
          LabeledContent("Longest", value: t.summary)
        }
      }
      Section("All sets") {
        ForEach(sets.reversed()) { s in
          HStack {
            Text(s.date.formatted(date: .abbreviated, time: .omitted)).foregroundStyle(.secondary)
            Spacer()
            Text(s.summary).monospacedDigit()
          }
        }
      }
    }
    .navigationTitle(exercise)
    .task {
      for await v in Backend.client.live("training:exerciseProgress", ["exercise": exercise], as: [SetRow].self) {
        if let v {
          sets = v
          if !available.contains(metric), let first = available.first { metric = first }
        }
      }
    }
  }

  private var available: [Metric] {
    var m: [Metric] = []
    if sets.contains(where: { $0.weight != nil }) { m.append(.weight) }
    if sets.contains(where: { $0.reps != nil }) { m.append(.reps) }
    if sets.contains(where: { $0.durationSec != nil }) { m.append(.time) }
    if sets.contains(where: { $0.weight != nil && $0.reps != nil }) { m.append(.volume) }
    return m.isEmpty ? [.reps] : m
  }

  /// One point per day: the best set for weight/reps/time, the total for volume.
  private var points: [(Date, Double)] {
    let byDay = Dictionary(grouping: sets) { Calendar.current.startOfDay(for: $0.date) }
    return byDay.map { day, rows -> (Date, Double) in
      switch metric {
      case .weight: return (day, rows.compactMap(\.weight).max() ?? 0)
      case .reps: return (day, rows.compactMap(\.reps).max() ?? 0)
      case .time: return (day, rows.compactMap(\.durationSec).max() ?? 0)
      case .volume: return (day, rows.reduce(0) { $0 + ($1.weight ?? 0) * ($1.reps ?? 0) })
      }
    }
    .sorted { $0.0 < $1.0 }
  }

  private var caption: String {
    switch metric {
    case .weight: return "Heaviest set each day"
    case .reps: return "Most reps in a set each day"
    case .time: return "Longest set each day, in seconds"
    case .volume: return "Total weight × reps each day"
    }
  }
}

struct BodyWeightView: View {
  let weights: [BodyWeight]
  @State private var entry = ""

  var body: some View {
    List {
      Section {
        if weights.count > 1 {
          Chart(weights) { w in
            LineMark(x: .value("Date", w.date), y: .value("Weight", w.weight))
              .foregroundStyle(Color.accent)
          }
          .chartYScale(domain: .automatic(includesZero: false))
          .frame(height: 220)
        }
        HStack {
          TextField("Today's weight", text: $entry).keyboardType(.decimalPad)
          Button("Log") { log() }.disabled(Double(entry) == nil)
        }
      } footer: {
        Text("Weights from Apple Health show up here, and weights you log are saved to Health.")
      }
      Section {
        ForEach(weights) { w in
          HStack {
            Text(w.date.formatted(date: .abbreviated, time: .omitted))
            Spacer()
            Text("\(w.weight.clean) \(w.unit)").monospacedDigit()
            Image(systemName: w.source == "health" ? "heart.fill" : "iphone")
              .font(.caption).foregroundStyle(w.source == "health" ? .pink : .secondary)
          }
        }
      }
    }
  }

  private func log() {
    guard let value = Double(entry) else { return }
    entry = ""
    let unit = weights.first?.unit ?? (Locale.current.measurementSystem == .metric ? "kg" : "lb")
    Task {
      try? await Backend.client.mutation("training:logBodyWeight", with: ["weight": value, "unit": unit])
    }
  }
}
