import ConvexMobile
import Foundation
import Speech
import WatchConnectivity

/// The phone's side of the watch app (ios/CoachWatch). watchOS can't hold the WebSocket that
/// Convex queries use, so the phone relays: it follows the server's "watch" screen (convex/ui.ts)
/// and passes it to the watch as JSON, and it carries the watch's taps, words and heart rate
/// back to the server.
@MainActor
final class WatchLink: NSObject, WCSessionDelegate {
  static let shared = WatchLink()

  weak var session: CoachSession?
  private var task: Task<Void, Never>?
  private var last: Data?

  func start(session: CoachSession) {
    self.session = session
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
    guard task == nil else { return }
    let args: [String: ConvexEncodable?] = ["name": "watch", "renderer": RENDERER]
    task = Task { [weak self] in
      for await screen in Backend.client.live("ui:screen", args, as: JSONValue.self) {
        guard let self, let screen else { continue }
        self.send(screen)
      }
    }
  }

  func stop() {
    task?.cancel()
    task = nil
  }

  private func send(_ screen: JSONValue) {
    guard let data = try? JSONEncoder().encode(screen) else { return }
    last = data
    push()
  }

  /// The latest screen, with this phone's estimate of the server clock so the watch's clocks
  /// count against the same time as the phone's.
  private func push() {
    let s = WCSession.default
    guard s.activationState == .activated, s.isPaired, s.isWatchAppInstalled, let last else { return }
    let payload: [String: Any] = ["screen": last, "offsetMs": serverNowMs() - Date().timeIntervalSince1970 * 1000]
    if s.isReachable { s.sendMessage(payload, replyHandler: nil, errorHandler: nil) }
    try? s.updateApplicationContext(payload)
  }

  private func handle(_ message: [String: Any]) {
    if let data = message["action"] as? Data, let action = try? JSONDecoder().decode(JSONValue.self, from: data) {
      run(action)
    }
    if let text = message["say"] as? String, !text.isEmpty { session?.send(text) }
    if let bpm = message["bpm"] as? Double, let at = message["at"] as? Double {
      Task { try? await Backend.client.run("heartRate:report", with: ["bpm": bpm, "at": at]) }
    }
    if message["hello"] != nil { push() }
  }

  /// A clip spoken into the watch: transcribe it on this phone, then send it as if said here.
  private func transcribe(_ file: URL) {
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), recognizer.isAvailable else { return }
    let req = SFSpeechURLRecognitionRequest(url: file)
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    req.shouldReportPartialResults = false
    AudioLog.shared.note("watch.talk", detail: "transcribing")
    recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let result, result.isFinal else {
        if error != nil { try? FileManager.default.removeItem(at: file) }
        return
      }
      let text = result.bestTranscription.formattedString
      try? FileManager.default.removeItem(at: file)
      Task { @MainActor in
        AudioLog.shared.note("heard", text, detail: "from the watch")
        if !text.isEmpty { self?.session?.send(text) }
      }
    }
  }

  /// The watch's buttons: server mutations and "say", the same as the phone's (ScreenKit's ActionRunner).
  private func run(_ a: JSONValue) {
    switch a["kind"]?.string {
    case "mutation":
      guard let name = a["name"]?.string else { return }
      let args = (a["args"]?.object ?? [:]).convexArgs
      Task { try? await Backend.client.run(name, with: args) }
    case "say": if let t = a["text"]?.string { session?.send(t) }
    case "speak": if let t = a["text"]?.string { session?.speakOwn(t) }
    default: break
    }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    Task { @MainActor in self.push() }
  }
  nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
  nonisolated func sessionDidDeactivate(_ session: WCSession) { WCSession.default.activate() }
  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in self.push() }
  }
  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    let m = message as [String: Any]
    nonisolated(unsafe) let copy = m
    Task { @MainActor in self.handle(copy) }
  }
  nonisolated func session(_ session: WCSession, didReceiveMessageData data: Data) {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("watch-\(UUID().uuidString).m4a")
    guard (try? data.write(to: url)) != nil else { return }
    Task { @MainActor in self.transcribe(url) }
  }
  nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
    // The system deletes the received file when this returns, so keep a copy.
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("watch-\(UUID().uuidString).m4a")
    guard (try? FileManager.default.copyItem(at: file.fileURL, to: url)) != nil else { return }
    Task { @MainActor in self.transcribe(url) }
  }
  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    nonisolated(unsafe) let copy = userInfo
    Task { @MainActor in self.handle(copy) }
  }
}
