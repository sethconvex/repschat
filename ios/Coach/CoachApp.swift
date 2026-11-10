import SwiftUI

@main
struct CoachApp: App {
  @UIApplicationDelegateAdaptor(PushDelegate.self) private var pushDelegate
  @StateObject private var auth = AuthModel()
  @StateObject private var session = CoachSession()
  @StateObject private var training = TrainingStore()
  @StateObject private var health = HealthSync()

  var body: some Scene {
    WindowGroup {
      RootView()
        .environmentObject(auth)
        .environmentObject(session)
        .environmentObject(training)
        .environmentObject(health)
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
            training.session = session
            training.start()
            session.start()
            health.start()
            PushDelegate.register()
          }
          .onDisappear {
            training.stop()
            session.stopWatching()
            health.stop()
          }
      }
    }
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
