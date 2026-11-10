import Foundation
import UIKit

/// The server's clock, estimated the way NTP does it: ask for the time, assume it was read
/// halfway through the round trip, and keep the sample with the shortest round trip. The phone
/// and the web app both do this, so they agree on when a countdown cue is due.
///
/// The offset is kept against the monotonic uptime clock, which the system never adjusts the
/// way it adjusts `Date()`. So one tight sample holds. It re-syncs after a loose sample (slow
/// network), when the app comes back to the foreground (uptime stops while the phone sleeps),
/// and every half hour against drift.
@MainActor
final class ServerClock {
  static let shared = ServerClock()

  /// Server time (ms) minus uptime (ms).
  private var offsetMs: Double = Date().timeIntervalSince1970 * 1000 - ProcessInfo.processInfo.systemUptime * 1000
  private(set) var bestRttMs: Double = .infinity
  private var retry: Timer?
  private let url = URL(string: convexURL.replacingOccurrences(of: ".convex.cloud", with: ".convex.site") + "/clock")!
  private let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: c)
  }()
  private let tightRttMs: Double = 150
  private var started = false

  func start() {
    guard !started else { return }
    started = true
    Task { await sync() }
    NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in
      Task { @MainActor in await ServerClock.shared.sync() }
    }
  }

  private var uptimeMs: Double { ProcessInfo.processInfo.systemUptime * 1000 }

  func sync() async {
    struct Now: Decodable { let now: Double }
    var best: (offset: Double, rtt: Double)?
    // The first request pays for the connection, so it rarely wins.
    for _ in 0..<6 {
      let t0 = uptimeMs
      guard let (data, _) = try? await session.data(from: url), let n = try? JSONDecoder().decode(Now.self, from: data)
      else { continue }
      let t1 = uptimeMs
      let rtt = t1 - t0
      let o = n.now - (t0 + t1) / 2
      if best == nil || rtt < best!.rtt { best = (o, rtt) }
    }
    if let best {
      offsetMs = best.offset
      bestRttMs = best.rtt
    }
    retry?.invalidate()
    let next: TimeInterval = (best?.rtt ?? .infinity) <= tightRttMs ? 30 * 60 : 60
    retry = Timer.scheduledTimer(withTimeInterval: next, repeats: false) { _ in
      Task { @MainActor in await ServerClock.shared.sync() }
    }
  }

  /// Seconds from now until a server timestamp (ms).
  func secondsUntil(serverMs: Double) -> TimeInterval {
    (serverMs - (uptimeMs + offsetMs)) / 1000
  }
}
