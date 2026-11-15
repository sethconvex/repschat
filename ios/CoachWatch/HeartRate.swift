import Foundation
import HealthKit

/// A workout session while the app is open: it keeps Coach on the wrist and reads heart rate
/// every few seconds, which goes to the coach through the phone.
@MainActor
final class HeartRate: NSObject, ObservableObject, HKLiveWorkoutBuilderDelegate, HKWorkoutSessionDelegate {
  @Published var bpm: Double?
  @Published var running = false
  var onReading: ((Double, Double) -> Void)?

  private let store = HKHealthStore()
  private var session: HKWorkoutSession?
  private var builder: HKLiveWorkoutBuilder?
  private var lastSent = Date.distantPast

  func start() {
    guard HKHealthStore.isHealthDataAvailable(), session == nil else { return }
    let hr = HKQuantityType(.heartRate)
    Task {
      do {
        try await store.requestAuthorization(toShare: [HKObjectType.workoutType()], read: [hr])
        let config = HKWorkoutConfiguration()
        config.activityType = .traditionalStrengthTraining
        config.locationType = .indoor
        let session = try HKWorkoutSession(healthStore: store, configuration: config)
        let builder = session.associatedWorkoutBuilder()
        builder.dataSource = HKLiveWorkoutDataSource(healthStore: store, workoutConfiguration: config)
        session.delegate = self
        builder.delegate = self
        self.session = session
        self.builder = builder
        session.startActivity(with: Date())
        try await builder.beginCollection(at: Date())
        running = true
      } catch {
        print("Workout session failed: \(error)")
      }
    }
  }

  /// End the session. The phone's Coach saves the workout to Health, so this one is discarded.
  func stop() {
    session?.end()
    builder?.discardWorkout()
    session = nil
    builder = nil
    running = false
    bpm = nil
  }

  private func got(_ value: Double) {
    bpm = value
    // Every five seconds is plenty for the coach.
    guard Date().timeIntervalSince(lastSent) >= 5 else { return }
    lastSent = Date()
    onReading?(value, Date().timeIntervalSince1970 * 1000)
  }

  nonisolated func workoutBuilder(_ builder: HKLiveWorkoutBuilder, didCollectDataOf types: Set<HKSampleType>) {
    let hr = HKQuantityType(.heartRate)
    guard types.contains(hr), let q = builder.statistics(for: hr)?.mostRecentQuantity() else { return }
    let v = q.doubleValue(for: HKUnit.count().unitDivided(by: .minute()))
    Task { @MainActor in self.got(v) }
  }
  nonisolated func workoutBuilderDidCollectEvent(_ workoutBuilder: HKLiveWorkoutBuilder) {}
  nonisolated func workoutSession(_ s: HKWorkoutSession, didChangeTo to: HKWorkoutSessionState, from: HKWorkoutSessionState, date: Date) {}
  nonisolated func workoutSession(_ s: HKWorkoutSession, didFailWithError error: Error) {
    Task { @MainActor in self.stop() }
  }
}
