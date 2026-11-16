import ConvexMobile
import Foundation
import QuartzCore

// What the camera's reps do outside the camera queue: the set's rep rows go to the server
// (reps:recordReps, convex/reps.ts), the best rep is kept on the phone as a ghost, and the coach's
// voice waits for a rep to finish (BodyMotion). The math is in RepMath.swift.

// MARK: - Ghost reps, kept on the phone

/// The best rep per movement (signal), saved as a file in Application Support. Read and written
/// from the camera queue; the lock is for the menu reading it on the main thread.
final class GhostBook: @unchecked Sendable {
  static let shared = GhostBook()

  private let lock = NSLock()
  private var ghosts: [String: GhostRep] = [:]
  private let file: URL? = {
    guard let dir = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else { return nil }
    return dir.appendingPathComponent("ghostReps.json")
  }()

  init() {
    if let file, let data = try? Data(contentsOf: file), let g = try? JSONDecoder().decode([String: GhostRep].self, from: data) { ghosts = g }
  }

  var all: [String: GhostRep] { lock.withLock { ghosts } }

  /// The set's best rep replaces the movement's ghost when it beats it. Returns the new ghost.
  @discardableResult
  func consider(_ set: RepPipeline.FinishedReps, now: Double = Date().timeIntervalSince1970) -> GhostRep? {
    guard let best = GhostRep.best(of: set.reps) else { return nil }
    return lock.withLock {
      if let old = ghosts[set.signal], !old.beaten(by: best) { return nil }
      guard let g = GhostRep(best, savedAt: now) else { return nil }
      ghosts[set.signal] = g
      if let file, let data = try? JSONEncoder().encode(ghosts) { try? data.write(to: file, options: .atomic) }
      return g
    }
  }
}

// MARK: - Rep rows to the server

enum RepRows {
  /// The phone's app version, for the evals to compare builds: "1.0 (7)".
  static let build: String = {
    let i = Bundle.main.infoDictionary
    return "\(i?["CFBundleShortVersionString"] as? String ?? "?") (\(i?["CFBundleVersion"] as? String ?? "?"))"
  }()

  /// convex/repShape.ts has no field for why a rep is in doubt yet; with one (an optional
  /// `doubts: string[]` per rep), set this and the coach can ask "was that a rep?".
  static let sendsDoubts = true

  /// One set as reps:recordReps takes it. Times go from the media clock to ms since epoch.
  /// Numbers are clamped to the contract's ranges and sent as Doubles (a Swift Int goes as a
  /// 64-bit integer, which v.number() refuses).
  static func args(_ set: RepPipeline.FinishedReps, clientSetId: String, engine: String, now: Double = CACurrentMediaTime()) -> [String: ConvexEncodable?] {
    let epochMs = { (t: Double) in (Date().timeIntervalSince1970 - (now - t)) * 1000 }
    func clamp(_ x: Double, _ lo: Double, _ hi: Double) -> Double { x.isFinite ? min(hi, max(lo, x)) : lo }
    func r3(_ x: Double) -> Double { (x * 1000).rounded() / 1000 }
    let reps: [ConvexEncodable?] = set.reps.prefix(100).map { r in
      let start = epochMs(r.startT).rounded()
      var row: [String: ConvexEncodable?] = [
        "index": Double(r.index),
        "startedAt": start,
        "endedAt": min(start + 60_000, max(start, epochMs(r.endT).rounded())),
        "depth": r3(clamp(r.depth, 0, 10)),
        "eccentricSec": r3(clamp(r.eccentricSec, 0, 30)),
        "concentricSec": r3(clamp(r.concentricSec, 0, 30)),
        "meanConcentricVelocity": r3(clamp(r.meanConcentricVelocity, 0, 20)),
      ]
      if let a = r.asymmetry, a.isFinite { row["asymmetry"] = r3(clamp(a, 0, 1)) }
      if let a = r.engineAgreement, a.isFinite { row["engineAgreement"] = r3(clamp(a, 0, 1)) }
      if let d = r.drift {
        var out: [String: ConvexEncodable?] = [:]
        for (k, v) in d.prefix(20) where v.isFinite { out[k] = (clamp(v, -180, 180) * 10).rounded() / 10 }
        if !out.isEmpty { row["drift"] = out }
      }
      if sendsDoubts, !r.doubts.isEmpty { row["doubts"] = r.doubts.map { $0 as ConvexEncodable? } }
      return row as ConvexEncodable?
    }
    return [
      "clientSetId": clientSetId, "engine": engine, "build": build, "source": "live",
      "signal": set.signal, "reps": reps,
    ]
  }
}

/// Sends rep sets one call at a time, in order, retrying a call that didn't get through. The
/// server keys reps by (set, index), so a retry that did get through replaces rather than adds.
@MainActor
final class RepUploader {
  static let shared = RepUploader()
  private var queue: [(args: [String: ConvexEncodable?], tries: Int, label: String)] = []
  private var sending = false

  func send(_ args: [String: ConvexEncodable?], label: String) {
    queue.append((args, 0, label))
    pump()
  }

  private func pump() {
    guard !sending, !queue.isEmpty else { return }
    sending = true
    let next = queue[0]
    Task {
      do {
        try await Backend.client.run("reps:recordReps", with: next.args)
        AudioLog.shared.note("reps.sent", next.label)
        queue.removeFirst()
      } catch {
        let why = "\(error)"
        // The server refused the numbers (a ConvexError "reps: …" or a validator error): sending
        // again won't help. Anything else (offline, a deploy) is tried again.
        if why.contains("ConvexError") || why.contains("ArgumentValidationError") || next.tries >= 8 {
          AudioLog.shared.note("reps.failed", next.label, detail: String(why.prefix(300)))
          queue.removeFirst()
        } else {
          queue[0].tries += 1
          try? await Task.sleep(for: .seconds(min(30, pow(2, Double(next.tries)))))
        }
      }
      sending = false
      pump()
    }
  }
}
