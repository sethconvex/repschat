import AVFoundation
import Combine
import Foundation
import Speech
import UIKit

/// Shared audio session: record and play at once, through the speaker or headphones, alongside
/// the user's music.
enum AudioSessionConfig {
  private static let base: AVAudioSession.CategoryOptions = [
    .defaultToSpeaker, .allowBluetoothA2DP, .allowBluetoothHFP, .mixWithOthers,
  ]
  private static var applied: AVAudioSession.CategoryOptions?

  /// Changing the category while something plays can cut it off, so only change it when the
  /// options actually differ.
  private static func apply(_ options: AVAudioSession.CategoryOptions) {
    guard applied != options else { return }
    let s = AVAudioSession.sharedInstance()
    try? s.setCategory(.playAndRecord, mode: .default, options: options)
    // The mic stays open while the coach talks through the speaker, so it must not hear the
    // coach: have the system remove the phone's own playback from the input.
    if #available(iOS 18.2, *), s.isEchoCancelledInputAvailable {
      try? s.setPrefersEchoCancelledInput(true)
    }
    if applied == nil { try? s.setActive(true) }
    applied = options
  }

  /// Whether the system is removing the coach's voice from the mic. When it isn't (older
  /// phones), the listener turns on voice processing, which does the same.
  static var cancelsEcho: Bool {
    if #available(iOS 18.2, *) { return AVAudioSession.sharedInstance().isEchoCancelledInputEnabled }
    return false
  }

  static func activate() {
    if applied == nil { apply(base) }
  }

  /// Lower other audio (music) while the coach talks.
  static func duck(_ on: Bool) {
    apply(on ? base.union(.duckOthers) : base)
  }
}

/// Listens for one utterance at a time and calls `onUtterance` after a pause in speech.
@MainActor
final class Listener: ObservableObject {
  @Published var partial = ""
  @Published var isListening = false
  @Published var level: Float = 0

  var onUtterance: ((String) -> Void)?
  /// What the coach is saying or just said. Through the speaker the mic hears it too, so those
  /// words are dropped from the front of what was heard (`userPart`).
  var echo: () -> String = { "" }
  /// The user started talking over the coach.
  var onCutIn: (() -> Void)?
  /// How long a pause ends an utterance. Longer when the words so far trail off ("and I did"),
  /// since people catch their breath mid-sentence during a workout.
  var silence: TimeInterval = 2.0
  var trailingSilence: TimeInterval = 3.5

  private static let trailing: Set<String> = [
    "and", "but", "or", "so", "then", "did", "i", "my", "the", "a", "an", "of", "to", "with", "for",
    "that", "at", "on", "in", "is", "was", "like", "um", "uh", "plus", "also", "do", "some",
  ]

  private var pauseNeeded: TimeInterval {
    let last = partial.lowercased().split(whereSeparator: { !$0.isLetter && $0 != "'" }).last.map(String.init) ?? ""
    return Self.trailing.contains(last) ? trailingSilence : silence
  }

  private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
  private let engine = AVAudioEngine()
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var silenceTimer: Timer?

  static func requestPermissions() async -> Bool {
    let speech = await withCheckedContinuation { c in
      SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
    }
    let mic = await AVAudioApplication.requestRecordPermission()
    return speech && mic
  }

  func start() {
    guard !isListening, let recognizer, recognizer.isAvailable else { return }
    AudioSessionConfig.activate()
    partial = ""
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
    req.contextualStrings = [
      "plank", "squat", "deadlift", "Romanian deadlift", "bench press", "overhead press", "RPE",
      "kettlebell", "burpee", "superset", "AMRAP", "reps", "sets", "what's next",
    ]
    request = req

    let input = engine.inputNode
    if !AudioSessionConfig.cancelsEcho, !input.isVoiceProcessingEnabled {
      do { try input.setVoiceProcessingEnabled(true) } catch { print("No echo cancellation: \(error)") }
    }
    print("Echo cancellation: session \(AudioSessionConfig.cancelsEcho), voice processing \(input.isVoiceProcessingEnabled)")
    let format = input.outputFormat(forBus: 0)
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      req.append(buffer)
      let level = Self.rms(buffer)
      Task { @MainActor in self?.level = level }
    }
    engine.prepare()
    do { try engine.start() } catch {
      print("Audio engine failed: \(error)")
      return
    }
    isListening = true
    AudioLog.shared.note("mic.on")

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      Task { @MainActor in
        // After stop() the recognizer still delivers one last result; ignore it, or the same
        // words get sent twice.
        guard let self, self.isListening else { return }
        if let result {
          let echo = self.echo()
          let mine = Self.userPart(result.bestTranscription.formattedString, echo: echo)
          self.partial = mine
          if mine.isEmpty {
            // Only the coach's own voice so far. Keep listening.
            if result.isFinal {
              self.stop()
              self.start()
            }
            return
          }
          if !echo.isEmpty, Self.isCutIn(mine) { self.onCutIn?() }
          self.armSilenceTimer()
          if result.isFinal { self.finish() }
        } else if error != nil {
          // Recognition ends on its own after long quiet; restart unless we were stopped.
          if self.isListening {
            self.stop()
            self.start()
          }
        }
      }
    }
  }

  func stop() {
    silenceTimer?.invalidate()
    silenceTimer = nil
    task?.cancel()
    task = nil
    request?.endAudio()
    request = nil
    if engine.isRunning {
      engine.stop()
      engine.inputNode.removeTap(onBus: 0)
    }
    if isListening { AudioLog.shared.note("mic.off") }
    isListening = false
    level = 0
  }

  private func armSilenceTimer() {
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: pauseNeeded, repeats: false) { [weak self] _ in
      Task { @MainActor in self?.finish() }
    }
  }

  private func finish() {
    guard isListening else { return }
    let text = partial.trimmed
    stop()
    partial = ""
    if !text.isEmpty {
      AudioLog.shared.note("heard", text)
      onUtterance?(text)
    }
  }

  private static func words(_ s: String) -> [String] {
    s.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map(String.init)
  }

  /// What's left of `heard` after dropping the leading words that are the coach's echo.
  static func userPart(_ heard: String, echo: String) -> String {
    guard !echo.isEmpty else { return heard.trimmed }
    let said = Set(words(echo))
    let parts = heard.split(separator: " ").map(String.init)
    var i = 0
    while i < parts.count, words(parts[i]).allSatisfy({ said.contains($0) }) { i += 1 }
    return parts[i...].joined(separator: " ")
  }

  private static let cutInWords: Set<String> = ["stop", "wait", "pause", "hold", "hang", "shh", "quiet", "enough", "no"]
  /// Enough of the user to stop the coach: two words, or one like "stop" or "wait".
  static func isCutIn(_ s: String) -> Bool {
    let w = words(s)
    return w.count >= 2 || (w.count == 1 && cutInWords.contains(w[0]))
  }

  nonisolated private static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
    guard let data = buffer.floatChannelData?[0] else { return 0 }
    let n = Int(buffer.frameLength)
    if n == 0 { return 0 }
    var sum: Float = 0
    for i in 0..<n { sum += data[i] * data[i] }
    return min(1, sqrt(sum / Float(n)) * 8)
  }
}

/// Plays the coach's voice: the ElevenLabs clip when there is one, else the on-device voice.
@MainActor
final class Speaker: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
  @Published var isSpeaking = false

  private var player: AVPlayer?
  private var endObserver: NSObjectProtocol?
  private let synth = AVSpeechSynthesizer()
  private var done: (() -> Void)?
  /// For the audio log: what's being said, when it was asked for, and when sound began.
  private var line = ""
  private var askedAt = 0.0
  private var soundAt: Double?
  private var statusWatch: NSKeyValueObservation?

  override init() {
    super.init()
    synth.delegate = self
  }

  func say(_ text: String, audioUrl: String?, completion: @escaping () -> Void) {
    stop()
    done = completion
    isSpeaking = true
    line = text
    askedAt = AudioLog.shared.now
    soundAt = nil
    AudioSessionConfig.duck(true)
    if let audioUrl, let url = URL(string: audioUrl) {
      let item = AVPlayerItem(url: url)
      let player = AVPlayer(playerItem: item)
      self.player = player
      endObserver = NotificationCenter.default.addObserver(
        forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
      ) { [weak self] _ in Task { @MainActor in self?.finished() } }
      // If the clip fails to load, fall back to the device voice.
      NotificationCenter.default.addObserver(
        forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main
      ) { [weak self] _ in Task { @MainActor in
        AudioLog.shared.note("speech.fallback", text, detail: "clip failed to play")
        self?.speakLocally(text)
      } }
      // Log when sound actually starts: the clip streams, so it lags play().
      statusWatch = player.observe(\.timeControlStatus) { [weak self] p, _ in
        guard p.timeControlStatus == .playing else { return }
        Task { @MainActor in self?.began("clip") }
      }
      player.play()
    } else {
      speakLocally(text)
    }
  }

  private func began(_ how: String) {
    guard soundAt == nil, isSpeaking else { return }
    let now = AudioLog.shared.now
    soundAt = now
    AudioLog.shared.note("speech.start", line, at: now, ms: now - askedAt, detail: "\(how), ms = wait for sound")
  }

  private func speakLocally(_ text: String) {
    player?.pause()
    player = nil
    began("device voice")
    let u = AVSpeechUtterance(string: text)
    u.voice =
      AVSpeechSynthesisVoice.speechVoices().first(where: {
        $0.language == "en-US" && $0.quality == .premium
      }) ?? AVSpeechSynthesisVoice(language: "en-US")
    u.rate = 0.52
    synth.speak(u)
  }

  func stop() {
    if isSpeaking {
      let now = AudioLog.shared.now
      AudioLog.shared.note("speech.cut", line, at: now, ms: now - (soundAt ?? askedAt), detail: soundAt == nil ? "before any sound" : "ms = how far in")
    }
    statusWatch = nil
    player?.pause()
    player = nil
    if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
    endObserver = nil
    if synth.isSpeaking { synth.stopSpeaking(at: .immediate) }
    isSpeaking = false
    done = nil
  }

  private func finished() {
    if isSpeaking {
      let now = AudioLog.shared.now
      AudioLog.shared.note("speech.end", line, at: now, ms: now - (soundAt ?? askedAt))
    }
    statusWatch = nil
    isSpeaking = false
    AudioSessionConfig.duck(false)
    let d = done
    done = nil
    d?()
  }

  nonisolated func speechSynthesizer(_ s: AVSpeechSynthesizer, didFinish u: AVSpeechUtterance) {
    Task { @MainActor in self.finished() }
  }
}

/// Short countdown words ("Five.", "Time!") in the coach's voice, fetched once per voice and
/// kept in memory so they play on the exact second. Falls back to the device voice.
@MainActor
final class CuePlayer {
  private var clips: [String: Data] = [:]
  private var players: [AVAudioPlayer] = []

  func stopAll() {
    for p in players where p.isPlaying { AudioLog.shared.note("cue.cut", ms: p.currentTime * 1000, detail: "stopAll") }
    players.forEach { $0.stop() }
    players.removeAll()
    ends.removeAll()
    synth.stopSpeaking(at: .immediate)
    busyUntil = .distantPast
  }
  /// When each player finishes. A player scheduled for later isn't playing yet, so `isPlaying`
  /// alone would drop it (and silence it) before its moment.
  private var ends: [ObjectIdentifier: Date] = [:]

  private func prune() {
    let now = Date()
    players.removeAll { p in
      let done = !p.isPlaying && (ends[ObjectIdentifier(p)] ?? .distantPast) < now
      if done { ends[ObjectIdentifier(p)] = nil }
      return done
    }
  }
  /// When the cue playing now finishes.
  private(set) var busyUntil = Date.distantPast
  private let synth = AVSpeechSynthesizer()
  private var loading = false

  func load() async {
    guard !loading else { return }
    loading = true
    defer { loading = false }
    struct Clip: Decodable { let text: String; let url: String }
    do {
      let list: [Clip] = try await Backend.client.action("coach:cueClips")
      var next: [String: Data] = [:]
      for c in list {
        guard let url = URL(string: c.url) else { continue }
        if let (data, _) = try? await URLSession.shared.data(from: url) { next[c.text] = data }
      }
      clips.merge(next) { _, new in new }
    } catch {
      print("Cue clips failed: \(error)")
    }
  }

  /// A line that isn't a countdown word (a form reminder), recorded for one timer.
  func add(_ text: String, url: String) {
    guard clips[text] == nil, !fetching.contains(text), let u = URL(string: url) else { return }
    fetching.insert(text)
    Task {
      if let (data, _) = try? await URLSession.shared.data(from: u) { clips[text] = data }
      fetching.remove(text)
    }
  }
  private var fetching = Set<String>()

  /// A short rising two-note beep, made in code: the timer's start tone.
  private lazy var startTone: Data = Self.beep(notes: [880, 1320], noteSec: 0.12)

  func playStartTone() {
    AudioSessionConfig.activate()
    prune()
    if let p = try? AVAudioPlayer(data: startTone) {
      p.volume = 0.8
      p.play()
      AudioLog.shared.note("tone", ms: p.duration * 1000, detail: "played now")
      players.append(p)
      busyUntil = max(busyUntil, Date().addingTimeInterval(p.duration))
    }
  }

  /// 16-bit mono WAV of sine notes with short fades.
  static func beep(notes: [Double], noteSec: Double, rate: Double = 44_100) -> Data {
    var samples: [Int16] = []
    let n = Int(noteSec * rate), fade = Int(0.01 * rate)
    for f in notes {
      for i in 0..<n {
        let env = min(1, Double(min(i, n - i)) / Double(fade))
        samples.append(Int16(sin(2 * .pi * f * Double(i) / rate) * env * 0.6 * Double(Int16.max)))
      }
    }
    var d = Data()
    func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
    let bytes = UInt32(samples.count * 2)
    d.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes)
    d.append(contentsOf: Array("WAVEfmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate) * 2); u16(2); u16(16)
    d.append(contentsOf: Array("data".utf8)); u32(bytes)
    for s in samples { withUnsafeBytes(of: s.littleEndian) { d.append(contentsOf: $0) } }
    return d
  }

  /// Play a countdown clip (or the start tone, for nil) so it's heard at `at`. Schedules on the
  /// audio device's own clock and subtracts the output's latency (AirPods add a lot). Returns
  /// the player so a canceled cue can be stopped, or nil if it's too late to be in sync.
  func schedule(_ text: String?, at: Date) -> AVAudioPlayer? {
    AudioSessionConfig.activate()
    prune()
    let data: Data? = text == nil ? startTone : clips[text!]
    guard let data, let p = try? AVAudioPlayer(data: data) else { return nil }
    p.volume = text == nil ? 0.8 : 1
    p.prepareToPlay()
    let delay = at.timeIntervalSinceNow - AVAudioSession.sharedInstance().outputLatency
    guard delay > -0.03 else { return nil }
    p.play(atTime: p.deviceCurrentTime + max(0.005, delay))
    let latency = AVAudioSession.sharedInstance().outputLatency
    AudioLog.shared.note(text == nil ? "tone.scheduled" : "cue.scheduled", text, at: AudioLog.shared.now + (max(0.005, delay) + latency) * 1000, ms: p.duration * 1000, detail: "output latency \(Int(latency * 1000))ms")
    players.append(p)
    let end = Date().addingTimeInterval(max(0, delay) + p.duration)
    ends[ObjectIdentifier(p)] = end
    busyUntil = max(busyUntil, end)
    return p
  }

  /// Wait until no cue is playing, so the coach's voice doesn't cut one off.
  func finishPlaying() async {
    let left = busyUntil.timeIntervalSinceNow
    if left > 0 { try? await Task.sleep(for: .seconds(left + 0.15)) }
  }

  func play(_ text: String) {
    AudioSessionConfig.activate()
    prune()
    if let data = clips[text], let p = try? AVAudioPlayer(data: data) {
      p.prepareToPlay()
      p.play()
      AudioLog.shared.note("cue.now", text, ms: p.duration * 1000)
      players.append(p)
      busyUntil = max(busyUntil, Date().addingTimeInterval(p.duration))
    } else {
      busyUntil = max(busyUntil, Date().addingTimeInterval(1.5))
      AudioLog.shared.note("cue.now", text, detail: "no clip, device voice")
      let u = AVSpeechUtterance(string: text)
      u.rate = 0.55
      synth.speak(u)
    }
  }
}

/// The conversation loop: listen → send to the coach → speak the reply → listen again.
/// What the user says is saved by a mutation (retried if the connection drops); the coach's
/// reply arrives through the live message list, matched by `replyTo`.
@MainActor
final class CoachSession: ObservableObject {
  enum Phase { case idle, listening, thinking, speaking }

  @Published var phase: Phase = .idle
  @Published var handsFree = false
  @Published var lastError: String?
  @Published var messages: [ChatMessage] = []
  @Published var useNiceVoice = UserDefaults.standard.object(forKey: "niceVoice") as? Bool ?? true {
    didSet { UserDefaults.standard.set(useNiceVoice, forKey: "niceVoice") }
  }

  let listener = Listener()
  let speaker = Speaker()
  let cues = CuePlayer()

  private var bag = Set<AnyCancellable>()
  private var messagesTask: Task<Void, Never>?
  /// The user message we're waiting on a reply to.
  private var pending: String?
  private var pendingTimeout: Task<Void, Never>?
  private var spoken = Set<String>()
  /// Coach messages nobody asked for (a timer's follow-up) newer than this are spoken.
  private let startedAt = Date().timeIntervalSince1970 * 1000
  /// A timer's last ten seconds: the mic is off so the countdown isn't heard as speech.
  private var inCountdown = false
  /// The line being spoken, and until when its echo may still reach the recognizer.
  private var saying = ""
  private var echoUntil = Date.distantPast
  /// Lines waiting for the one being said to finish. Everything the coach posts is said, in
  /// order (the routine runner times its countdowns on that); cutting in drops what's queued.
  private var queued: [(text: String, audioUrl: String?)] = []
  private var talking = false

  private func hush() {
    queued.removeAll()
    talking = false
    speaker.stop()
  }

  init() {
    listener.onUtterance = { [weak self] text in self?.send(text) }
    listener.echo = { [weak self] in
      guard let self else { return "" }
      return self.phase == .speaking || Date() < self.echoUntil ? self.saying : ""
    }
    // Talking over the coach cuts it off; what they said goes through as usual.
    listener.onCutIn = { [weak self] in
      guard let self, self.phase == .speaking else { return }
      AudioLog.shared.note("cutIn", self.listener.partial)
      self.hush()
      AudioSessionConfig.duck(false)
      self.echoUntil = Date().addingTimeInterval(2.5)
      self.phase = .listening
    }
    // Views observe the session; pass the live transcript and mic level through.
    listener.objectWillChange
      .sink { [weak self] _ in self?.objectWillChange.send() }
      .store(in: &bag)
  }

  /// Watch the conversation. Call after sign-in; safe to call again.
  func start() {
    guard messagesTask == nil else { return }
    messagesTask = Task { [weak self] in
      for await value in Backend.client.live("training:recentMessages", as: [ChatMessage].self) {
        guard let self, let value else { continue }
        self.messages = value
        self.checkForReply()
      }
      self?.messagesTask = nil
    }
    Task { await cues.load() }
  }

  /// Signed out: stop everything that listens or makes a sound, not just the message feed.
  func stopWatching() {
    messagesTask?.cancel()
    messagesTask = nil
    messages = []
    handsFree = false
    pending = nil
    pendingTimeout?.cancel()
    listener.stop()
    hush()
    cues.stopAll()
    AudioSessionConfig.duck(false)
    phase = .idle
  }

  /// The big button: start hands-free listening, or interrupt and stop.
  func toggle() {
    switch phase {
    case .idle:
      handsFree = true
      Task { await listen() }
    case .listening:
      handsFree = false
      listener.stop()
      phase = .idle
    case .speaking:
      // Tap while it talks: cut it off and listen.
      hush()
      Task { await listen() }
    case .thinking:
      handsFree = false
    }
  }

  func listen() async {
    guard await Listener.requestPermissions() else {
      lastError = "Coach needs the microphone and speech recognition. Turn them on in Settings."
      phase = .idle
      return
    }
    if inCountdown {
      phase = .idle
      return
    }
    listener.start()
    phase = listener.isListening ? .listening : .idle
  }

  func send(_ text: String) {
    listener.stop()
    phase = .thinking
    lastError = nil
    start()
    Task {
      do {
        let local = ISO8601DateFormatter.string(
          from: Date(), timeZone: .current, formatOptions: [.withInternetDateTime])
        let id: String = try await Backend.client.mutation(
          "conversation:say",
          with: ["text": text, "speak": useNiceVoice, "localTime": "\(local) (\(weekday()))"])
        pending = id
        checkForReply()
        // Keep listening while the coach thinks: anything said now joins the same turn.
        if handsFree, phase == .thinking, !inCountdown, !listener.isListening { listener.start() }
        pendingTimeout?.cancel()
        pendingTimeout = Task { [weak self] in
          try? await Task.sleep(for: .seconds(60))
          guard let self, !Task.isCancelled, self.pending == id else { return }
          self.pending = nil
          self.lastError = "The coach is taking too long."
          self.speakOwn("Sorry, I lost my train of thought. Say that again?")
        }
      } catch {
        lastError = "Couldn't reach the coach. \(error.localizedDescription)"
        speakOwn("Sorry, I couldn't reach the coach just now.")
      }
    }
  }

  private func checkForReply() {
    // The fast path's "Starting." is a timer cue now, played right after the start tone by the
    // cue scheduler (Store.scheduleCues), so it isn't said over the tone.
    // Lines nobody asked for: a routine's "First up: …", a timer's follow-up. Queued behind
    // whatever is being said.
    for m in messages where m.role != "user" && m.replyTo == nil && m.ack != true && m.at > startedAt && !spoken.contains(m._id) {
      spoken.insert(m._id)
      speak(m.text, audioUrl: useNiceVoice ? m.audioUrl : nil)
    }
    guard let id = pending,
      let reply = messages.last(where: { $0.role != "user" && $0.replyTo == id && $0.ack != true }),
      !spoken.contains(reply._id)
    else { return }
    spoken.insert(reply._id)
    pending = nil
    pendingTimeout?.cancel()
    speak(reply.text, audioUrl: useNiceVoice ? reply.audioUrl : nil)
  }

  /// Speak something, then go back to listening when hands-free.
  /// A line the phone says by itself, not one of the coach's messages. It goes into the coach's
  /// conversation first, so the coach knows it was said (convex/appLines.ts).
  func speakOwn(_ text: String) {
    Task { try? await Backend.client.run("conversation:spokeOnPhone", with: ["text": text]) }
    speak(text, audioUrl: nil)
  }

  /// Plays a line. Only for lines already in the coach's conversation; anything else uses speakOwn.
  private func speak(_ text: String, audioUrl: String?) {
    if talking {
      AudioLog.shared.note("speech.queued", text, detail: "behind \"\(saying.prefix(40))\"")
      queued.append((text, audioUrl))
      return
    }
    let cueLeft = cues.busyUntil.timeIntervalSinceNow
    if cueLeft > 0 { AudioLog.shared.note("speech.waitsForCue", text, ms: cueLeft * 1000) }
    talking = true
    // Hands-free keeps the mic open so the user can cut in.
    if !handsFree { listener.stop() } else if !listener.isListening, !inCountdown { listener.start() }
    saying = text
    phase = .speaking
    Task { [weak self] in
      guard let self else { return }
      await self.cues.finishPlaying()
      guard self.phase == .speaking, self.talking else {
        AudioLog.shared.note("speech.dropped", text, detail: "no longer speaking after cue wait")
        self.talking = false
        return
      }
      self.startSpeaking(text, audioUrl: audioUrl)
    }
  }

  private func startSpeaking(_ text: String, audioUrl: String?) {
    speaker.say(text, audioUrl: audioUrl) { [weak self] in
      guard let self else { return }
      self.echoUntil = Date().addingTimeInterval(2.5)
      self.talking = false
      if !self.queued.isEmpty {
        let next = self.queued.removeFirst()
        self.speak(next.text, audioUrl: next.audioUrl)
        return
      }
      if self.handsFree {
        Task { await self.listen() }
      } else {
        self.phase = .idle
      }
    }
  }

  /// A short clip (ack, start tone) with the mic paused, so it isn't heard as the user talking.
  func playCue(_ text: String? = nil) {
    let wasListening = listener.isListening
    if wasListening { listener.stop() }
    if let text { cues.play(text) } else { cues.playStartTone() }
    guard wasListening else { return }
    Task { [weak self] in
      guard let self else { return }
      await self.cues.finishPlaying()
      guard self.handsFree, !self.inCountdown, !self.listener.isListening else { return }
      if self.phase == .thinking { self.listener.start() } else if self.phase == .listening { await self.listen() }
    }
  }

  // MARK: Countdown

  /// Whether a countdown number should sound now. Numbers give way to the coach talking; the
  /// start tone and the end never do.
  var allowsCountdownNumbers: Bool { phase != .speaking }

  /// A scheduled countdown sound is about to play: do what the immediate versions do around it
  /// (mic off so the clip isn't transcribed, back on after), minus playing it.
  func cueMoment(kind: String, text: String) {
    switch kind {
    case "start":
      let wasListening = listener.isListening
      if wasListening { listener.stop() }
      guard wasListening else { return }
      Task { [weak self] in
        guard let self else { return }
        await self.cues.finishPlaying()
        guard self.handsFree, !self.inCountdown, !self.listener.isListening else { return }
        if self.phase == .thinking { self.listener.start() } else if self.phase == .listening { await self.listen() }
      }
    case "end":
      UINotificationFeedbackGenerator().notificationOccurred(.success)
      inCountdown = false
      Task { [weak self] in
        guard let self else { return }
        await self.cues.finishPlaying()
        try? await Task.sleep(for: .seconds(0.3))
        guard self.handsFree, self.phase == .idle else { return }
        await self.listen()
      }
    default:
      if text == "Ten seconds." || text == "Five." { countdownBegan() }
    }
  }

  /// A timer entered its last ten seconds: mic off so the cues aren't transcribed.
  func countdownBegan() {
    inCountdown = true
    if phase == .listening {
      listener.stop()
      phase = .idle
    }
  }

  /// One countdown word. Numbers are skipped while the coach is talking; the end cue never is.
  func cue(_ text: String, final: Bool) {
    if final || phase != .speaking { cues.play(text) }
    if final {
      UINotificationFeedbackGenerator().notificationOccurred(.success)
      inCountdown = false
      // Listen again once the end cue has finished (starting the mic mid-clip cuts it off).
      Task { [weak self] in
        guard let self else { return }
        await self.cues.finishPlaying()
        try? await Task.sleep(for: .seconds(0.3))
        guard self.handsFree, self.phase == .idle else { return }
        await self.listen()
      }
    }
  }

  func voiceChanged() {
    Task { await cues.load() }
  }

  private func weekday() -> String {
    let f = DateFormatter()
    f.dateFormat = "EEEE"
    return f.string(from: Date())
  }
}
