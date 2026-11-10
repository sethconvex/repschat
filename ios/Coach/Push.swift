import ConvexMobile
import UIKit
import UserNotifications

/// Remote notifications: the coach can wake the phone (a request for your heart rate, a timer's
/// follow-up) when the app isn't open. The token goes to `push:register`.
final class PushDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  static var token: String?

  func application(
    _ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    UNUserNotificationCenter.current().delegate = self
    return true
  }

  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    Self.token = token
    Task { await Self.upload() }
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    print("Push registration failed: \(error)")
  }

  /// Show banners while the app is open too, except for timers (the app already speaks those).
  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    notification.request.identifier.hasPrefix("timer-") ? [] : [.banner, .sound]
  }

  /// Ask for permission and a token. Call after sign-in.
  @MainActor static func register() {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { ok, _ in
      guard ok else { return }
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    }
    Task { await upload() }
  }

  static func upload() async {
    guard let token else { return }
    #if DEBUG
      let env = "sandbox"
    #else
      let env = "production"
    #endif
    try? await Backend.client.mutation(
      "push:register", with: ["token": token, "env": env, "bundleId": Bundle.main.bundleIdentifier ?? ""])
  }
}
