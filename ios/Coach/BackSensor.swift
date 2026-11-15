import Combine
import CoreMotion
import Foundation

/// The phone lying on your back during a plank, screen up, top toward your head.
///
/// Flat and still means you're in position: it tells the coach you're starting, the same as
/// saying so. While you hold, it compares the phone's tilt along your body with the line you
/// started in: the head end rising means the hips are sagging, falling means they're piking.
/// Held off the line for a moment, it says so in the coach's voice. When you get up, it tells
/// the coach you're done and what it measured, so the coach can use it.
@MainActor
final class BackSensor: ObservableObject {
  enum Reading: Equatable { case off, waiting, holding(degrees: Double), low, high }

  @Published var on = false
  @Published var reading: Reading = .off

  weak var session: CoachSession?
  private let motion = CMMotionManager()

  // Tuning: how flat counts as lying on a back, how far off the starting line is a fault.
  private let flatZ = 0.85
  private let offLine = 7.0
  private let faultHold: TimeInterval = 1.5
  private let settle: TimeInterval = 1.5
  private let quietBetweenCalls: TimeInterval = 8

  private var flatSince: Date?
  private var holdStart: Date?
  private var baseline: Double?
  private var baselineSamples: [Double] = []
  private var faultSince: Date?
  private var corrected = false
  private var lastCall = Date.distantPast
  private var lowSeconds = 0.0, highSeconds = 0.0
  private var lastSample: Date?

  func toggle() { on ? stop() : start() }

  func start() {
    guard motion.isDeviceMotionAvailable else { return }
    on = true
    reading = .waiting
    reset()
    motion.deviceMotionUpdateInterval = 1.0 / 20
    motion.startDeviceMotionUpdates(to: .main) { [weak self] m, _ in
      guard let m else { return }
      Task { @MainActor in self?.sample(m) }
    }
  }

  func stop() {
    motion.stopDeviceMotionUpdates()
    if holdStart != nil { finishHold() }
    on = false
    reading = .off
    reset()
  }

  private func reset() {
    flatSince = nil
    holdStart = nil
    baseline = nil
    baselineSamples = []
    faultSince = nil
    corrected = false
    lowSeconds = 0
    highSeconds = 0
    lastSample = nil
  }

  private func sample(_ m: CMDeviceMotion) {
    let g = m.gravity
    let now = Date()
    // Screen up: gravity points out of the back of the phone (z near -1).
    let flat = -g.z > flatZ
    // Head end up is positive: gravity slides toward the bottom of the phone.
    let tilt = asin(max(-1, min(1, -g.y))) * 180 / .pi
    let still = m.userAcceleration.x.magnitude + m.userAcceleration.y.magnitude + m.userAcceleration.z.magnitude < 0.25

    guard flat else {
      flatSince = nil
      if holdStart != nil { finishHold() }
      reading = .waiting
      return
    }

    if holdStart == nil {
      if !still { flatSince = nil; return }
      flatSince = flatSince ?? now
      if now.timeIntervalSince(flatSince!) >= settle { beginHold(at: now) }
      return
    }

    // The first second of the hold is the line to keep.
    guard let baseline else {
      baselineSamples.append(tilt)
      if baselineSamples.count >= 20 { baseline = baselineSamples.reduce(0, +) / Double(baselineSamples.count) }
      reading = .holding(degrees: 0)
      return
    }

    let off = tilt - baseline
    let dt = lastSample.map { now.timeIntervalSince($0) } ?? 0
    lastSample = now
    if off > offLine {
      lowSeconds += dt
      reading = .low
    } else if off < -offLine {
      highSeconds += dt
      reading = .high
    } else {
      reading = .holding(degrees: off)
      faultSince = nil
      // Back on the line after a correction: say so once.
      if corrected, now.timeIntervalSince(lastCall) > 2 {
        corrected = false
        call("That's it, hold that line.", now)
      }
      return
    }
    faultSince = faultSince ?? now
    if now.timeIntervalSince(faultSince!) >= faultHold, now.timeIntervalSince(lastCall) >= quietBetweenCalls {
      corrected = true
      call(reading == .low ? "Hips up." : "Lower your hips a little.", now)
    }
  }

  private func call(_ text: String, _ now: Date) {
    lastCall = now
    session?.playCue(text)
  }

  private func beginHold(at now: Date) {
    holdStart = now
    lastSample = now
    session?.send("Starting my plank.")
  }

  private func finishHold() {
    guard let start = holdStart else { return }
    let held = Int(Date().timeIntervalSince(start).rounded())
    var line = "Done, I'm down."
    if baseline != nil {
      var notes: [String] = []
      if lowSeconds >= 1 { notes.append("my hips sagged for \(Int(lowSeconds.rounded())) seconds") }
      if highSeconds >= 1 { notes.append("my hips were too high for \(Int(highSeconds.rounded())) seconds") }
      line += " The phone on my back measured \(held) seconds"
      line += notes.isEmpty ? " and kept a straight line the whole time." : ", and \(notes.joined(separator: " and "))."
    }
    reset()
    session?.send(line)
  }
}
