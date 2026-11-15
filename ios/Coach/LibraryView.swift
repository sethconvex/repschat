import SwiftUI

struct LibraryView: View {
  @EnvironmentObject var session: CoachSession
  @State private var exercises: [Exercise] = []
  @State private var routines: [Routine] = []
  @State private var search = ""

  var body: some View {
    NavigationStack {
      List {
        Section("Routines") {
          if routines.isEmpty {
            Text("Ask the coach to plan a day and save it, e.g. “Make me a 20 minute core routine and save it.”")
              .font(.callout).foregroundStyle(.secondary)
          }
          ForEach(routines) { r in
            NavigationLink(value: r) {
              VStack(alignment: .leading) {
                Text(r.name).font(.headline)
                Text(r.items.map(\.exercise).joined(separator: ", "))
                  .font(.caption).foregroundStyle(.secondary).lineLimit(2)
              }
            }
          }
        }
        ForEach(categories, id: \.self) { cat in
          Section(cat.capitalized) {
            ForEach(filtered.filter { $0.category == cat }) { e in
              NavigationLink(value: e) {
                HStack {
                  Text(e.name)
                  Spacer()
                  Text(e.measure).font(.caption).foregroundStyle(.secondary)
                }
              }
            }
          }
        }
      }
      .searchable(text: $search)
      .navigationTitle("Library")
      .navigationDestination(for: Exercise.self) { ExerciseDetailView(exercise: $0) }
      .navigationDestination(for: Routine.self) { RoutineDetailView(routine: $0) }
      .task {
        for await v in Backend.client.live("library:exercises", as: [Exercise].self) {
          if let v { exercises = v }
        }
      }
      .task {
        for await v in Backend.client.live("library:routines", as: [Routine].self) {
          if let v { routines = v }
        }
      }
    }
  }

  private var filtered: [Exercise] {
    search.isEmpty
      ? exercises
      : exercises.filter {
        $0.name.localizedCaseInsensitiveContains(search)
          || $0.muscles.contains(where: { $0.localizedCaseInsensitiveContains(search) })
      }
  }

  private var categories: [String] {
    let order = ["core", "legs", "push", "pull", "full body", "cardio", "mobility"]
    let present = Set(filtered.map(\.category))
    return order.filter(present.contains) + present.subtracting(order).sorted()
  }
}

struct ExerciseDetailView: View {
  @EnvironmentObject var session: CoachSession
  let exercise: Exercise

  var body: some View {
    List {
      Section("How to") { Text(exercise.howTo) }
      Section("Cues") { ForEach(exercise.cues, id: \.self) { Label($0, systemImage: "checkmark") } }
      Section {
        LabeledContent("Works", value: exercise.muscles.joined(separator: ", "))
        if let eq = exercise.equipment { LabeledContent("Equipment", value: eq) }
        LabeledContent("Measured in", value: exercise.measure)
      }
      Section {
        Button("Read it to me") {
          session.speakOwn("\(exercise.name). \(exercise.howTo) \(exercise.cues.joined(separator: ". ")).")
        }
        NavigationLink("Progress") { ExerciseProgressView(exercise: exercise.name) }
      }
    }
    .navigationTitle(exercise.name)
  }
}

struct RoutineDetailView: View {
  @EnvironmentObject var session: CoachSession
  let routine: Routine

  var body: some View {
    List {
      if let f = routine.focus { Section { LabeledContent("Focus", value: f.capitalized) } }
      Section("Exercises") {
        ForEach(Array(routine.items.enumerated()), id: \.offset) { _, i in
          VStack(alignment: .leading) {
            Text(i.exercise)
            if !i.target.isEmpty { Text(i.target).font(.caption).foregroundStyle(.secondary) }
          }
        }
      }
      Section {
        Button("Start this routine") { session.send("Start my \(routine.name) routine.") }
      }
    }
    .navigationTitle(routine.name)
  }
}

struct SettingsView: View {
  @EnvironmentObject var auth: AuthModel
  @EnvironmentObject var session: CoachSession
  @EnvironmentObject var health: HealthSync
  @Environment(\.dismiss) var dismiss
  @State private var email: String?
  @State private var voiceId: String?
  @State private var voices: [VoiceOption] = []
  @AppStorage("xray") private var xray = false
  @State private var chaos = false
  @State private var confirmDelete = false

  private struct Me: Decodable {
    let id: String
    let email: String?
    let voiceId: String?
    let chaos: Bool?
  }
  struct VoiceOption: Decodable, Hashable {
    let id: String
    let name: String
    let style: String
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("Account") {
          if let email { LabeledContent("Email", value: email) }
          Button("Sign out", role: .destructive) {
            dismiss()
            Task { await auth.signOut() }
          }
          Button("Delete account", role: .destructive) { confirmDelete = true }
            .confirmationDialog(
              "Delete your account?", isPresented: $confirmDelete, titleVisibility: .visible
            ) {
              Button("Delete everything", role: .destructive) {
                dismiss()
                Task { await auth.deleteAccount() }
              }
            } message: {
              Text("Your workouts, sets, routines, goals and conversation are deleted for good. Workouts already saved to Apple Health stay there.")
            }
        }
        Section {
          Toggle("Natural coach voice", isOn: $session.useNiceVoice)
          if session.useNiceVoice, !voices.isEmpty {
            Picker("Voice", selection: Binding(
              get: { voiceId ?? voices.first?.id ?? "" },
              set: { id in
                voiceId = id
                Task {
                  try? await Backend.client.run("training:setVoice", with: ["voiceId": id])
                  session.voiceChanged()
                }
              })
            ) {
              ForEach(voices, id: \.id) { v in
                Text("\(v.name) · \(v.style)").tag(v.id)
              }
            }
          }
        } footer: {
          Text("Uses ElevenLabs for the coach's voice. Off uses the iPhone's built-in voice.")
        }
        Section {
          Toggle("X-ray", isOn: $xray)
          Toggle("Chaos mode", isOn: Binding(
            get: { chaos },
            set: { on in
              chaos = on
              Task { try? await Backend.client.run("conversation:setChaos", with: ["on": on]) }
            }))
        } header: {
          Text("Under the hood")
        } footer: {
          Text("X-ray: tap any coach message to see how it was made — each model call's full instructions and context, every write, waits, retries, the speech, and how long each took.\n\nChaos mode: each turn crashes once right after the model answers. The workflow retries, reuses the saved answer instead of calling the model again, and still logs everything exactly once. Check the X-ray.")
        }
        Section {
          Button("Sync with Apple Health now") {
            Task {
              await health.authorize()
              await health.importBodyWeights()
            }
          }
          if let e = health.lastError { Text(e).font(.footnote).foregroundStyle(.red) }
        } header: {
          Text("Apple Health")
        } footer: {
          Text("Finished workouts and the body weights you log are saved to Health. Body weight from Health is read into Coach.")
        }
      }
      .navigationTitle("Settings")
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
      .task {
        for await me in Backend.client.live("users:me", as: Me?.self) {
          if let me {
            email = me?.email
            voiceId = me?.voiceId
            chaos = me?.chaos ?? false
          }
        }
      }
      .task {
        voices = (try? await Backend.client.queryOnce("voices:list")) ?? []
      }
    }
  }
}
