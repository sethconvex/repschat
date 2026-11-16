import ConvexMobile
import Foundation
import HealthKit

/// Keeps Apple Health and Coach in step:
/// - finished workouts are saved to Health as workouts,
/// - body weights logged in Coach are saved to Health,
/// - body weights from Health (a smart scale, say) are imported into Coach.
@MainActor
final class HealthSync: ObservableObject {
  @Published var available = HKHealthStore.isHealthDataAvailable()
  @Published var lastError: String?

  private let store = HKHealthStore()
  private var tasks: [Task<Void, Never>] = []
  private var inFlight = Set<String>()
  private let bodyMass = HKQuantityType(.bodyMass)
  private let heartRate = HKQuantityType(.heartRate)

  func start() {
    guard available else { return }
    stop()
    tasks.append(
      Task { [weak self] in
        guard let self else { return }
        await self.authorize()
        await self.importBodyWeights()
      })
    answerRequests()
    tasks.append(
      Task { [weak self] in
        for await workouts in Backend.client.live("training:unsyncedWorkouts", as: [WorkoutDetail].self) {
          guard let self, let workouts else { continue }
          for w in workouts { await self.save(workout: w) }
        }
      })
    tasks.append(
      Task { [weak self] in
        for await rows in Backend.client.live("training:unsyncedBodyWeights", as: [BodyWeight].self) {
          guard let self, let rows else { continue }
          for r in rows { await self.save(bodyWeight: r) }
        }
      })
    tasks.append(
      Task { [weak self] in
        struct Removed: Decodable { let _id: String; let healthKitId: String }
        for await rows in Backend.client.live("training:removedBodyWeights", as: [Removed].self) {
          guard let self, let rows else { continue }
          for r in rows { await self.delete(bodyWeight: r._id, sample: r.healthKitId) }
        }
      })
  }

  /// A weight the coach removed as wrong (convex/training.ts, toolRemoveBodyWeight): delete its
  /// Health sample too. Only samples this app wrote can be deleted; one it can't find is gone already.
  private func delete(bodyWeight id: String, sample: String) async {
    guard !inFlight.contains(id), let uuid = UUID(uuidString: sample) else { return }
    inFlight.insert(id)
    defer { inFlight.remove(id) }
    do {
      let found = try await HKSampleQueryDescriptor(
        predicates: [.quantitySample(type: bodyMass, predicate: HKQuery.predicateForObject(with: uuid))], sortDescriptors: [], limit: 1
      ).result(for: store)
      if let s = found.first { try await store.delete(s) }
      try await Backend.client.run("training:markBodyWeightGone", with: ["bodyWeightId": id])
    } catch {
      lastError = "Couldn't remove a body weight from Health: \(error.localizedDescription)"
    }
  }

  func stop() {
    tasks.forEach { $0.cancel() }
    tasks = []
    stopWatching()
    asking = nil
  }

  /// The coach's open request for a heart rate, while this phone waits for a fresh reading.
  struct HeartRateAsk: Identifiable, Equatable {
    let id: String
    let expiresAt: Date
    var last: String?  // "72 bpm, 3 hours ago"
  }
  @Published var asking: HeartRateAsk?
  private var watchQuery: HKAnchoredObjectQuery?
  private var lastAnswer: String?

  private struct Reading { let bpm: Int; let at: Date }

  private func latestReading() async -> Reading? {
    let sort = NSSortDescriptor(key: HKSampleSortIdentifierEndDate, ascending: false)
    let sample: HKQuantitySample? = await withCheckedContinuation { c in
      let q = HKSampleQuery(sampleType: heartRate, predicate: nil, limit: 1, sortDescriptors: [sort]) { _, rows, _ in
        c.resume(returning: rows?.first as? HKQuantitySample)
      }
      store.execute(q)
    }
    return sample.map(Self.reading)
  }

  private static func reading(_ s: HKQuantitySample) -> Reading {
    Reading(bpm: Int(s.quantity.doubleValue(for: HKUnit.count().unitDivided(by: .minute())).rounded()), at: s.endDate)
  }

  private static func ago(_ d: Date) -> String {
    let ago = Int(Date().timeIntervalSince(d))
    return ago < 90 ? "\(ago) seconds ago" : ago < 3600 ? "\(ago / 60) minutes ago" : "\(ago / 3600) hours ago"
  }

  /// A reading from the last two minutes answers at once. Anything older isn't "right now", so
  /// the phone asks the user and watches Health for a new reading until the coach's wait ends.
  private func handleHeartRate(id: String, expiresAt: Date) async {
    guard available else { return respond(id, "Apple Health isn't available on this device.") }
    await authorize()
    let latest = await latestReading()
    if let r = latest, Date().timeIntervalSince(r.at) < 120 {
      return respond(id, "\(r.bpm) beats per minute, measured \(Self.ago(r.at)).")
    }
    let last = latest.map { "\($0.bpm) bpm, \(Self.ago($0.at))" }
    lastAnswer = latest.map { "No fresh reading. The latest in Apple Health is \($0.bpm) beats per minute, from \(Self.ago($0.at))." }
    asking = HeartRateAsk(id: id, expiresAt: expiresAt, last: last)
    watchForNewReading(id: id, after: Date().addingTimeInterval(-5))
  }

  private func watchForNewReading(id: String, after: Date) {
    stopWatching()
    let predicate = HKQuery.predicateForSamples(withStart: after, end: nil)
    let handler: (HKAnchoredObjectQuery, [HKSample]?, [HKDeletedObject]?, HKQueryAnchor?, Error?) -> Void = { [weak self] _, samples, _, _, _ in
      guard let s = (samples as? [HKQuantitySample])?.max(by: { $0.endDate < $1.endDate }) else { return }
      let r = Self.reading(s)
      Task { @MainActor in self?.respond(id, "\(r.bpm) beats per minute, measured \(Self.ago(r.at)).") }
    }
    let q = HKAnchoredObjectQuery(type: heartRate, predicate: predicate, anchor: nil, limit: HKObjectQueryNoLimit, resultsHandler: handler)
    q.updateHandler = handler
    store.execute(q)
    watchQuery = q
  }

  private func stopWatching() {
    if let q = watchQuery { store.stop(q) }
    watchQuery = nil
  }

  private func respond(_ id: String, _ answer: String) {
    if asking?.id == id {
      asking = nil
      stopWatching()
    }
    Task {
      let _: Bool? = try? await Backend.client.mutation("device:respond", with: ["requestId": id, "answer": answer])
    }
  }

  func answerTyped(_ bpm: Int) {
    guard let a = asking else { return }
    respond(a.id, "\(bpm) beats per minute (the user typed it in).")
  }

  func useLastReading() {
    guard let a = asking, let last = lastAnswer else { return }
    respond(a.id, last)
  }

  func declineHeartRate() {
    guard let a = asking else { return }
    respond(a.id, "No heart rate available right now.")
  }

  /// Answer the coach's requests for phone data (convex/device.ts) while signed in.
  func answerRequests() {
    tasks.append(
      Task { [weak self] in
        struct Req: Decodable { let _id: String; let kind: String; let expiresAt: Double }
        var answered = Set<String>()
        for await reqs in Backend.client.live("device:pending", as: [Req].self) {
          guard let self, let reqs else { continue }
          // Timed out or answered elsewhere (the web app): stop asking.
          if let a = self.asking, !reqs.contains(where: { $0._id == a.id }) {
            self.asking = nil
            self.stopWatching()
          }
          for r in reqs where !answered.contains(r._id) {
            answered.insert(r._id)
            if r.kind == "readHeartRate" {
              await self.handleHeartRate(id: r._id, expiresAt: Date(timeIntervalSince1970: r.expiresAt / 1000))
            } else if r.kind == "lookAtCamera" {
              // CameraLook answers these.
            } else {
              self.respond(r._id, "This phone can't do \(r.kind).")
            }
          }
        }
      })
  }

  func authorize() async {
    do {
      try await store.requestAuthorization(
        toShare: [HKObjectType.workoutType(), bodyMass], read: [bodyMass, heartRate, HKObjectType.workoutType()])
    } catch {
      lastError = error.localizedDescription
    }
  }

  private func activityType(for w: WorkoutDetail) -> HKWorkoutActivityType {
    let text = "\(w.focus ?? "") \(w.title ?? "") \(w.sets.map(\.exercise).joined(separator: " "))"
      .lowercased()
    if text.contains("core") || text.contains("abs") || text.contains("plank") { return .coreTraining }
    if text.contains("run") || text.contains("jog") { return .running }
    if text.contains("row (machine)") || text.contains("rowing") { return .rowing }
    if text.contains("bike") || text.contains("cycl") { return .cycling }
    if text.contains("mobility") || text.contains("stretch") || text.contains("yoga") { return .flexibility }
    if text.contains("hiit") || text.contains("burpee") { return .highIntensityIntervalTraining }
    if w.sets.contains(where: { $0.weight != nil }) { return .traditionalStrengthTraining }
    return .functionalStrengthTraining
  }

  private func save(workout w: WorkoutDetail) async {
    guard !inFlight.contains(w._id), let end = w.end, end > w.start else { return }
    inFlight.insert(w._id)
    defer { inFlight.remove(w._id) }
    guard store.authorizationStatus(for: HKObjectType.workoutType()) == .sharingAuthorized else { return }
    do {
      let config = HKWorkoutConfiguration()
      config.activityType = activityType(for: w)
      config.locationType = .indoor
      let builder = HKWorkoutBuilder(healthStore: store, configuration: config, device: .local())
      try await builder.beginCollection(at: w.start)
      try await builder.endCollection(at: end)
      var metadata: [String: Any] = [HKMetadataKeyWorkoutBrandName: "Coach", "CoachWorkoutId": w._id]
      if let title = w.title { metadata["CoachTitle"] = title }
      try await builder.addMetadata(metadata)
      guard let saved = try await builder.finishWorkout() else { return }
      try await Backend.client.run(
        "training:markWorkoutSynced", with: ["workoutId": w._id, "healthKitId": saved.uuid.uuidString])
    } catch {
      lastError = "Couldn't save a workout to Health: \(error.localizedDescription)"
    }
  }

  private func save(bodyWeight r: BodyWeight) async {
    guard !inFlight.contains(r._id) else { return }
    inFlight.insert(r._id)
    defer { inFlight.remove(r._id) }
    guard store.authorizationStatus(for: bodyMass) == .sharingAuthorized else { return }
    let unit: HKUnit = r.unit == "kg" ? .gramUnit(with: .kilo) : .pound()
    let sample = HKQuantitySample(
      type: bodyMass, quantity: HKQuantity(unit: unit, doubleValue: r.weight), start: r.date, end: r.date)
    do {
      try await store.save(sample)
      try await Backend.client.run(
        "training:markBodyWeightSynced", with: ["bodyWeightId": r._id, "healthKitId": sample.uuid.uuidString])
    } catch {
      lastError = "Couldn't save body weight to Health: \(error.localizedDescription)"
    }
  }

  /// Read the last year of body weight from Health into Coach (duplicates are skipped).
  func importBodyWeights() async {
    let since = Calendar.current.date(byAdding: .year, value: -1, to: Date())!
    let predicate = HKQuery.predicateForSamples(withStart: since, end: nil)
    let descriptor = HKSampleQueryDescriptor(
      predicates: [.quantitySample(type: bodyMass, predicate: predicate)],
      sortDescriptors: [SortDescriptor(\.startDate, order: .reverse)], limit: 500)
    do {
      let samples = try await descriptor.result(for: store)
      let usesKg = Locale.current.measurementSystem == .metric
      let rows: [ConvexEncodable?] = samples.map { s in
        let unit: HKUnit = usesKg ? .gramUnit(with: .kilo) : .pound()
        let value = (s.quantity.doubleValue(for: unit) * 10).rounded() / 10
        return [
          "healthKitId": s.uuid.uuidString,
          "weight": value,
          "unit": usesKg ? "kg" : "lb",
          "at": s.startDate.timeIntervalSince1970 * 1000,
        ] as [String: ConvexEncodable?]
      }
      if !rows.isEmpty {
        try await Backend.client.run("training:importBodyWeights", with: ["samples": rows])
      }
    } catch {
      lastError = "Couldn't read body weight from Health: \(error.localizedDescription)"
    }
  }
}
