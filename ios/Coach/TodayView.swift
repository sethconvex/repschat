import ConvexMobile
import SwiftUI

/// The Today tab, laid out by the server (convex/ui.ts, screen "today").
struct TodayView: View {
  @State private var adding = false

  var body: some View {
    ScreenTab(screen: "today", hooks: ScreenHooks(local: { name, _ in if name == "addSet" { adding = true } }))
      .sheet(isPresented: $adding) { AddSetView() }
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
      try? await Backend.client.run("training:logSet", with: args)
      dismiss()
    }
  }
}
