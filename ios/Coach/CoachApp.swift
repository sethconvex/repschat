import SwiftUI

@main
struct CoachApp: App {
  @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
  @StateObject private var auth = AuthModel()
  @StateObject private var session = CoachSession()
  @StateObject private var training = TrainingStore()
  @StateObject private var health = HealthSync()
  @StateObject private var live = LiveWorkout()

  var body: some Scene {
    WindowGroup {
      RootView()
        .environmentObject(auth)
        .environmentObject(session)
        .environmentObject(training)
        .environmentObject(health)
        .environmentObject(live)
        .tint(.accent)
        .preferredColorScheme(.dark)
        .onOpenURL { auth.handle(url: $0) }
    }
  }
}

extension Color {
  static let accent = Color(red: 1.0, green: 0.42, blue: 0.21)
  static let card = Color(white: 0.11)
}

struct RootView: View {
  @EnvironmentObject var auth: AuthModel
  @EnvironmentObject var session: CoachSession
  @EnvironmentObject var training: TrainingStore
  @EnvironmentObject var health: HealthSync
  @EnvironmentObject var live: LiveWorkout

  var body: some View {
    Group {
      switch auth.status {
      case .loading:
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.black)
      case .signedOut:
        AuthView()
      case .signedIn:
        MainTabs()
          .onAppear {
            // The coach listens and talks through a workout while nobody touches the screen. A
            // locked phone stops the mic and the replies, so the screen stays on while signed in.
            UIApplication.shared.isIdleTimerDisabled = true
            training.session = session
            training.start()
            session.start()
            CameraLook.shared.start()
            WatchLink.shared.start(session: session)
            // Screenshot mode on the simulator asks for no permissions, so no prompt covers the app.
            let shots = UserDefaults.standard.bool(forKey: "shotDemo")
            if !shots { health.start() }
            if !shots { live.start(training: training) }
            if !shots { PushDelegate.register() }
            // Screenshots on the simulator: `-shotSay "I'm doing core today"` says it once.
            #if targetEnvironment(simulator)
              if let say = UserDefaults.standard.string(forKey: "shotSay") { session.send(say) }
            #endif
          }
          .onDisappear(perform: signedOut)
      }
    }
    .onChange(of: auth.status) { _, s in if s == .signedOut { signedOut() } }
  }

  private func signedOut() {
    UIApplication.shared.isIdleTimerDisabled = false
    training.stop()
    session.stopWatching()
    WatchLink.shared.stop()
    health.stop()
    live.stop()
  }
}

struct MainTabs: View {
  var body: some View {
    TabView {
      CoachView().tabItem { Label("Coach", systemImage: "waveform") }
      TodayView().tabItem { Label("Today", systemImage: "figure.strengthtraining.traditional") }
      HistoryView().tabItem { Label("History", systemImage: "chart.line.uptrend.xyaxis") }
      LibraryView().tabItem { Label("Library", systemImage: "books.vertical") }
    }
  }
}
