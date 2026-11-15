import AVFoundation
import Foundation

/// Talk from the wrist: tap, speak, and it stops on its own after a pause. The clip goes to the
/// phone, which turns it into text with its on-device recognizer and sends it to the coach
/// (Coach/WatchLink.swift), so the watch needs no keyboard and the audio never leaves the phone.
@MainActor
final class Talk: NSObject, ObservableObject {
  enum Phase { case idle, recording, sending }
  @Published var phase: Phase = .idle
  @Published var level: Float = 0

  var send: ((Data) -> Void)?
  private var recorder: AVAudioRecorder?
  private var meter: Timer?
  private var heardAt: Date?
  private var startedAt = Date()
  private let url = FileManager.default.temporaryDirectory.appendingPathComponent("talk.m4a")

  func toggle() {
    phase == .recording ? finish() : start()
  }

  func start() {
    guard phase == .idle else { return }
    AVAudioApplication.requestRecordPermission { ok in
      Task { @MainActor in if ok { self.begin() } }
    }
  }

  private func begin() {
    do {
      let s = AVAudioSession.sharedInstance()
      try s.setCategory(.record, mode: .default)
      try s.setActive(true)
      let r = try AVAudioRecorder(url: url, settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 16_000,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 24_000,
      ])
      r.isMeteringEnabled = true
      r.record()
      recorder = r
      heardAt = nil
      startedAt = Date()
      phase = .recording
      meter = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
        Task { @MainActor in self?.tick() }
      }
    } catch {
      print("Talk failed: \(error)")
      phase = .idle
    }
  }

  /// Stop after 1.2s of quiet once they've spoken, after 4s if they never do, or at 15s.
  private func tick() {
    guard let r = recorder else { return }
    r.updateMeters()
    let db = r.averagePower(forChannel: 0)
    level = max(0, min(1, (db + 50) / 50))
    let now = Date()
    if db > -30 { heardAt = now }
    if let h = heardAt, now.timeIntervalSince(h) > 1.2 { finish() }
    else if heardAt == nil, now.timeIntervalSince(startedAt) > 4 { cancel() }
    else if now.timeIntervalSince(startedAt) > 15 { finish() }
  }

  func finish() {
    guard phase == .recording else { return }
    stopRecorder()
    guard heardAt != nil, let data = try? Data(contentsOf: url) else {
      phase = .idle
      return
    }
    phase = .sending
    send?(data)
    Task {
      try? await Task.sleep(for: .seconds(1))
      if self.phase == .sending { self.phase = .idle }
    }
  }

  func cancel() {
    stopRecorder()
    phase = .idle
  }

  private func stopRecorder() {
    meter?.invalidate()
    meter = nil
    recorder?.stop()
    recorder = nil
    level = 0
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}
