import SwiftUI

/// The Library tab, laid out by the server (convex/ui.ts, screens "library", "libraryExercise"
/// and "routine").
struct LibraryView: View {
  var body: some View { ScreenTab(screen: "library") }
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
