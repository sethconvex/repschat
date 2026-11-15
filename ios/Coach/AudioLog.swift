import Foundation

/// What the phone actually played and when, sent to convex/audioLog.ts. Each event carries the
/// server's time (ServerClock), so it lines up with the times the timer workflow planned.
/// Batched: a flush every few seconds, never on the audio path.
@MainActor
final class AudioLog {
  static let shared = AudioLog()

  private var buffer: [[String: JSONValue]] = []
  private var flushing: Task<Void, Never>?

  /// The server's time now, in ms.
  var now: Double { serverNowMs() }

  /// Record one event. `at` defaults to now; `planned` is when it was meant to be heard.
  func note(_ kind: String, _ text: String? = nil, at: Double? = nil, planned: Double? = nil, ms: Double? = nil, detail: String? = nil) {
    var e: [String: JSONValue] = ["at": .number(at ?? now), "kind": .string(kind)]
    if let text { e["text"] = .string(text) }
    if let planned { e["planned"] = .number(planned) }
    if let ms { e["ms"] = .number(ms) }
    if let detail { e["detail"] = .string(detail) }
    buffer.append(e)
    if buffer.count > 400 { buffer.removeFirst(buffer.count - 400) }
    scheduleFlush()
  }

  private func scheduleFlush() {
    guard flushing == nil else { return }
    flushing = Task { [weak self] in
      try? await Task.sleep(for: .seconds(3))
      guard let self else { return }
      let batch = self.buffer
      self.buffer.removeAll()
      do {
        try await Backend.client.run("audioLog:add", with: ["events": JSONValue.array(batch.map { JSONValue.object($0) })])
      } catch {
        self.buffer.insert(contentsOf: batch, at: 0)
      }
      self.flushing = nil
      if !self.buffer.isEmpty { self.scheduleFlush() }
    }
  }
}
