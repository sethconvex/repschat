import SwiftUI

/// The History tab, laid out by the server (convex/ui.ts, screens "history", "workout" and
/// "exercise"): workouts, exercises with progress charts, and body weight.
struct HistoryView: View {
  var body: some View { ScreenTab(screen: "history") }
}
