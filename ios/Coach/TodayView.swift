import ConvexMobile
import SwiftUI

struct TodayView: View {
  @EnvironmentObject var training: TrainingStore
  @State private var adding = false
  @State private var confirmFinish = false

  var body: some View {
    NavigationStack {
      List {
        if let c = training.current, let w = c.workout {
          Section {
            HStack {
              VStack(alignment: .leading) {
                Text(w.title ?? w.focus?.capitalized ?? "Workout").font(.title2.bold())
                Text("Started \(Date(timeIntervalSince1970: w.startedAt / 1000), style: .relative) ago")
                  .font(.subheadline).foregroundStyle(.secondary)
              }
              Spacer()
              Text("\(c.sets.count) sets").font(.headline).foregroundStyle(Color.accent)
            }
          }

          if let r = c.routine {
            Section("Plan: \(r.name)") {
              ForEach(Array(r.items.enumerated()), id: \.offset) { _, item in
                let done = c.sets.filter { $0.exercise.lowercased() == item.exercise.lowercased() }.count
                let target = Int(item.sets ?? 1)
                HStack {
                  Image(systemName: done >= target ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(done >= target ? .green : .secondary)
                  VStack(alignment: .leading) {
                    Text(item.exercise)
                    Text(item.target).font(.caption).foregroundStyle(.secondary)
                  }
                  Spacer()
                  Text("\(done)/\(target)").monospacedDigit().foregroundStyle(.secondary)
                }
              }
            }
          }

          ForEach(grouped(c.sets), id: \.0) { name, sets in
            Section(name) {
              ForEach(Array(sets.enumerated()), id: \.element._id) { i, s in
                HStack {
                  Text("Set \(i + 1)").foregroundStyle(.secondary)
                  Spacer()
                  Text(s.summary).monospacedDigit()
                }
                .swipeActions { Button("Delete", role: .destructive) { training.deleteSet(s) } }
              }
            }
          }

          Section {
            Button("Finish workout", role: .destructive) { confirmFinish = true }
          }
        } else {
          Section {
            VStack(alignment: .leading, spacing: 8) {
              Text("No workout yet today").font(.headline)
              Text("Tell the coach what you're doing (\"I'm doing legs today\"), or log a set below.")
                .foregroundStyle(.secondary)
            }
            .padding(.vertical, 6)
          }
        }

        Section("Quick timers") {
          HStack {
            ForEach([30.0, 60, 90, 120, 180], id: \.self) { s in
              Button(formatDuration(s)) { training.startTimer(seconds: s, label: "Rest") }
                .buttonStyle(.bordered)
                .frame(maxWidth: .infinity)
            }
          }
        }
      }
      .safeAreaInset(edge: .top) { ActiveStrip() }
      .navigationTitle("Today")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button { adding = true } label: { Image(systemName: "plus") }
        }
      }
      .sheet(isPresented: $adding) { AddSetView() }
      .confirmationDialog("Finish this workout?", isPresented: $confirmFinish) {
        Button("Finish and save to Health") { training.finishWorkout() }
      }
    }
  }

  private func grouped(_ sets: [SetRow]) -> [(String, [SetRow])] {
    var order: [String] = []
    var map: [String: [SetRow]] = [:]
    for s in sets.sorted(by: { $0.at < $1.at }) {
      if map[s.exercise] == nil { order.append(s.exercise) }
      map[s.exercise, default: []].append(s)
    }
    return order.map { ($0, map[$0]!) }
  }
}

struct AddSetView: View {
  @Environment(\.dismiss) var dismiss
  @State private var exercises: [Exercise] = []
  @State private var exercise = ""
  @State private var reps = ""
  @State private var weight = ""
  @State private var unit = UserDefaults.standard.string(forKey: "weightUnit") ?? "lb"
  @State private var seconds = ""
  @State private var distance = ""
  @State private var count = 1
  @State private var saving = false

  private var measure: String {
    exercises.first(where: { $0.name == exercise })?.measure ?? "reps"
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("Exercise") {
          TextField("Name", text: $exercise)
          if !exercise.isEmpty {
            let matches = exercises.filter {
              $0.name.localizedCaseInsensitiveContains(exercise) && $0.name != exercise
            }.prefix(5)
            ForEach(Array(matches)) { e in Button(e.name) { exercise = e.name } }
          }
        }
        Section("Set") {
          if measure == "reps" || measure == "time" {
            TextField("Reps", text: $reps).keyboardType(.numberPad)
          }
          HStack {
            TextField("Weight", text: $weight).keyboardType(.decimalPad)
            Picker("", selection: $unit) {
              Text("lb").tag("lb")
              Text("kg").tag("kg")
            }
            .pickerStyle(.segmented)
            .frame(width: 110)
          }
          TextField("Seconds", text: $seconds).keyboardType(.numberPad)
          if measure == "distance" {
            TextField("Distance (km)", text: $distance).keyboardType(.decimalPad)
          }
          Stepper("\(count) set\(count == 1 ? "" : "s")", value: $count, in: 1...10)
        }
      }
      .navigationTitle("Log a set")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button("Save") { save() }.disabled(exercise.trimmed.isEmpty || saving)
        }
      }
      .task {
        for await v in Backend.client.live("library:exercises", as: [Exercise].self) {
          if let v { exercises = v }
        }
      }
    }
  }

  private func save() {
    saving = true
    UserDefaults.standard.set(unit, forKey: "weightUnit")
    var args: [String: ConvexEncodable?] = ["exercise": exercise.trimmed, "count": Double(count)]
    if let r = Double(reps) { args["reps"] = r }
    if let w = Double(weight) {
      args["weight"] = w
      args["weightUnit"] = unit
    }
    if let s = Double(seconds) { args["durationSec"] = s }
    if let d = Double(distance) {
      args["distance"] = d
      args["distanceUnit"] = "km"
    }
    Task {
      try? await Backend.client.mutation("training:logSet", with: args)
      dismiss()
    }
  }
}
