import Foundation
import WatchConnectivity

/// The watch's side of the relay: the latest screen from the phone, and messages back to it.
@MainActor
final class PhoneLink: NSObject, ObservableObject, WCSessionDelegate {
  @Published var screen: WJSON?
  /// The server's clock minus this watch's, from the phone's estimate.
  private(set) var offsetMs: Double = 0

  var serverNowMs: Double { Date().timeIntervalSince1970 * 1000 + offsetMs }

  func start() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  /// A screen given at launch for screenshots (CoachWatchApp, -shotScreen), with no phone.
  func show(screen data: Data, serverNowMs: Double) {
    screen = try? JSONDecoder().decode(WJSON.self, from: data)
    if serverNowMs > 0 { offsetMs = serverNowMs - Date().timeIntervalSince1970 * 1000 }
  }

  func send(_ message: [String: Any]) {
    let s = WCSession.default
    guard s.activationState == .activated else { return }
    if s.isReachable {
      s.sendMessage(message, replyHandler: nil) { _ in s.transferUserInfo(message) }
    } else if message["bpm"] == nil {
      // Taps and words wait for the phone; a heart rate that late is useless.
      s.transferUserInfo(message)
    }
  }

  /// A spoken clip for the phone to transcribe and send to the coach.
  func sendAudio(_ data: Data) {
    let s = WCSession.default
    guard s.activationState == .activated else { return }
    if s.isReachable {
      s.sendMessageData(data, replyHandler: nil) { _ in self.queueAudio(data) }
    } else {
      queueAudio(data)
    }
  }

  nonisolated private func queueAudio(_ data: Data) {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("talk-\(UUID().uuidString).m4a")
    guard (try? data.write(to: url)) != nil else { return }
    WCSession.default.transferFile(url, metadata: ["talk": true])
  }

  func run(_ action: WJSON?) {
    guard let action, let data = try? JSONEncoder().encode(action) else { return }
    send(["action": data])
  }

  func say(_ text: String) {
    let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if !t.isEmpty { send(["say": t]) }
  }

  private func take(_ payload: [String: Any]) {
    if let off = payload["offsetMs"] as? Double { offsetMs = off }
    if let data = payload["screen"] as? Data, let s = try? JSONDecoder().decode(WJSON.self, from: data) { screen = s }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    let ctx = session.receivedApplicationContext
    nonisolated(unsafe) let copy = ctx
    Task { @MainActor in
      self.take(copy)
      self.send(["hello": true])
    }
  }
  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    nonisolated(unsafe) let copy = message
    Task { @MainActor in self.take(copy) }
  }
  nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
    nonisolated(unsafe) let copy = context
    Task { @MainActor in self.take(copy) }
  }
}

/// JSON as the server sent it.
enum WJSON: Codable, Hashable {
  case null, bool(Bool), number(Double), string(String), array([WJSON]), object([String: WJSON])

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let b = try? c.decode(Bool.self) { self = .bool(b) }
    else if let n = try? c.decode(Double.self) { self = .number(n) }
    else if let s = try? c.decode(String.self) { self = .string(s) }
    else if let a = try? c.decode([WJSON].self) { self = .array(a) }
    else { self = .object(try c.decode([String: WJSON].self)) }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let b): try c.encode(b)
    case .number(let n): try c.encode(n)
    case .string(let s): try c.encode(s)
    case .array(let a): try c.encode(a)
    case .object(let o): try c.encode(o)
    }
  }

  subscript(key: String) -> WJSON? { if case .object(let o) = self { return o[key] } else { return nil } }
  var string: String? { if case .string(let s) = self { return s } else { return nil } }
  var double: Double? { if case .number(let n) = self { return n } else { return nil } }
  var bool: Bool? { if case .bool(let b) = self { return b } else { return nil } }
  var array: [WJSON]? { if case .array(let a) = self { return a } else { return nil } }
}
