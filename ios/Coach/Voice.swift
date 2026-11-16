import AVFoundation
import Combine
import ConvexMobile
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
  /// New words from the user (the coach's own voice taken out), as they're recognized.
  var onWords: ((String) -> Void)?
  /// How long a pause ends an utterance. Longer when the words so far trail off ("and I did"),
  /// since people catch their breath mid-sentence during a workout. Short otherwise: words said
  /// after the pause still reach the coach, joined to the same turn (conversation.ts, sayFor).
  var silence: TimeInterval = 0.9
  var trailingSilence: TimeInterval = 2.0

  private static let trailing: Set<String> = [
    "and", "but", "or", "so", "then", "did", "i", "my", "the", "a", "an", "of", "to", "with", "for",
    "that", "at", "on", "in", "is", "was", "like", "um", "uh", "plus", "also", "do", "some",
  ]

  /// A pause this long sends the words so far as a draft (CoachSession, startDraft): the server
  /// starts on them while Jev judges whether the user is done, and the app commits or drops it.
  var draftAfter: TimeInterval = 0.15
  var onDraft: ((String) -> Void)?
  /// New words came after a draft was sent, so it no longer is what they said.
  var onDraftStale: (() -> Void)?
  /// The words sent as the current draft.
  private var drafted: String?
  /// How long to wait, from Jev's verdict on the draft (`judged`), in place of `silence`.
  private var pauseOverride: TimeInterval?
  private var draftTimer: Timer?

  private var endsTrailing: Bool {
    let last = partial.lowercased().split(whereSeparator: { !$0.isLetter && $0 != "'" }).last.map(String.init) ?? ""
    return Self.trailing.contains(last)
  }

  private var pauseNeeded: TimeInterval {
    endsTrailing ? trailingSilence : pauseOverride ?? silence
  }

  /// When the mic last heard a voice, by sound level. Recognition runs half a second or more
  /// behind the sound, so new words can still be on their way when the transcript looks done;
  /// the level has no such lag. Loud is well above the room's own noise (`noiseFloor`).
  private var lastVoiceAt = Date.distantPast
  private var noiseFloor: Float = 0.02
  /// How long the mic must be quiet before the utterance can end, however sure Jev is.
  var quietNeeded: TimeInterval = 0.35

  private func heardLevel(_ l: Float) {
    level = l
    if l > max(0.06, noiseFloor * 3) {
      lastVoiceAt = Date()
    } else {
      // The floor follows quiet stretches slowly, so a noisy gym raises it and speech doesn't.
      noiseFloor = noiseFloor * 0.98 + l * 0.02
    }
  }

  private var quietFor: TimeInterval { Date().timeIntervalSince(lastVoiceAt) }

  /// Jev's probability that the draft `text` was everything: sure they're done, answer as soon
  /// as the mic is quiet; sure they aren't, wait as long as for a trailing word. Ignored if
  /// they've said more since.
  func judged(_ text: String, finished p: Double) {
    guard isListening, drafted == text, Self.sameWords(partial, text) else { return }
    if p >= 0.7 {
      AudioLog.shared.note("pause.jev", text, ms: Date().timeIntervalSince(lastWordAt) * 1000, detail: "done (p \(String(format: "%.2f", p))): answering once quiet \(Int(quietFor * 1000))ms")
      pauseOverride = 0
      finishWhenQuiet()
    } else if p <= 0.3 {
      AudioLog.shared.note("pause.jev", text, detail: "not done (p \(String(format: "%.2f", p))): waiting \(trailingSilence)s")
      pauseOverride = trailingSilence
      armSilenceTimer(from: lastWordAt)
    }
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

  /// When the mic last started, how many restarts in a row failed at once, and how many times
  /// it was stopped on purpose (a restart that waited checks nobody stopped it meanwhile).
  private var startedAt = Date.distantPast
  private var quickFailures = 0
  private var stops = 0
  /// Which recognition is current. A stopped one still calls back afterwards (its last result,
  /// "Recognition request was canceled"); those must not reach the one started after it, or
  /// the words are sent twice and the new one is stopped as a failure, again and again.
  private var generation = 0

  func start() {
    guard !isListening, let recognizer, recognizer.isAvailable else { return }
    AudioSessionConfig.activate()
    startedAt = Date()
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
      Task { @MainActor in self?.heardLevel(level) }
    }
    engine.prepare()
    do { try engine.start() } catch {
      print("Audio engine failed: \(error)")
      return
    }
    isListening = true
    AudioLog.shared.note("mic.on")
    generation += 1
    let gen = generation

    task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      Task { @MainActor in
        // After stop() the recognizer still delivers one last result and an error; ignore them.
        guard let self, self.isListening, gen == self.generation else { return }
        if let result {
          self.quickFailures = 0
          let echo = self.echo()
          let mine = Self.userPart(result.bestTranscription.formattedString, echo: echo)
          let changed = mine != self.partial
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
          if changed { self.onWords?(mine) }
          if changed, let d = self.drafted, !Self.sameWords(d, mine) {
            self.drafted = nil
            self.pauseOverride = nil
            self.onDraftStale?()
          }
          // The pause counts from the last new word, not the last repeat of the same ones.
          if changed || self.silenceTimer == nil { self.armSilenceTimer() }
          if result.isFinal { self.finish() }
        } else if let error {
          // Recognition ends on its own after long quiet; restart unless we were stopped. One
          // that fails right after starting would fail again, so those wait longer each time.
          guard self.isListening else { return }
          let quick = Date().timeIntervalSince(self.startedAt) < 1
          self.quickFailures = quick ? self.quickFailures + 1 : 0
          AudioLog.shared.note("mic.error", error.localizedDescription, detail: quick ? "failed \(self.quickFailures)x right after starting" : nil)
          let stops = self.stops
          self.stop(restarting: true)
          let wait = quick ? min(0.25 * pow(2, Double(self.quickFailures - 1)), 8) : 0
          Task { @MainActor in
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            // Someone stopped the mic meanwhile: leave it off.
            guard self.stops == stops, !self.isListening else { return }
            self.start()
          }
        }
      }
    }
  }

  func stop() { stop(restarting: false) }

  private func stop(restarting: Bool) {
    if !restarting { stops += 1 }
    silenceTimer?.invalidate()
    silenceTimer = nil
    draftTimer?.invalidate()
    draftTimer = nil
    drafted = nil
    pauseOverride = nil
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

  /// When the recognizer last gave a new word, for the log: how long the user waited.
  private var lastWordAt = Date()

  /// Times the pause from `from` (the last new word): ends the utterance, and sends a draft first.
  private func armSilenceTimer(from: Date = Date()) {
    lastWordAt = from
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: max(0, pauseNeeded - Date().timeIntervalSince(from)), repeats: false) { [weak self] _ in
      Task { @MainActor in self?.finishWhenQuiet() }
    }
    guard drafted == nil else { return }
    draftTimer?.invalidate()
    draftTimer = Timer.scheduledTimer(withTimeInterval: draftAfter, repeats: false) { [weak self] _ in
      Task { @MainActor in self?.sendDraft() }
    }
  }

  private func sendDraft() {
    let text = partial.trimmed
    // Not after a trailing word ("and"): they're catching a breath, not done.
    guard isListening, !text.isEmpty, drafted == nil, !endsTrailing, onDraft != nil else { return }
    drafted = text
    onDraft?(text)
  }

  /// End the utterance once the mic has been quiet for `quietNeeded`: a voice heard since means
  /// words still on their way through recognition. Noise that never stops doesn't hold it open
  /// past a few seconds after the last word.
  private func finishWhenQuiet() {
    guard isListening else { return }
    let wait = quietNeeded - quietFor
    if wait <= 0 || Date().timeIntervalSince(lastWordAt) > 4 { return finish() }
    silenceTimer?.invalidate()
    silenceTimer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
      Task { @MainActor in self?.finishWhenQuiet() }
    }
  }

  private func finish() {
    guard isListening else { return }
    let text = partial.trimmed
    stop()
    partial = ""
    if !text.isEmpty {
      AudioLog.shared.note("heard", text, ms: Date().timeIntervalSince(lastWordAt) * 1000, detail: "ms = after the last new word")
      onUtterance?(text)
    }
  }

  /// The same words, whatever the recognizer did to their spelling or punctuation since.
  static func sameWords(_ a: String, _ b: String) -> Bool { words(a) == words(b) }

  private static func words(_ s: String) -> [String] {
    s.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
      .split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map { root(String($0)) }
  }

  /// One spelling per word, so the mic's copy of the coach matches its text: the reply says
  /// "yesterday's" and "14th" where the recognizer hears "yesterday" and "14". Drops a possessive,
  /// a plural s, and an ordinal ending on a number.
  private static func root(_ w: String) -> String {
    var w = w
    if w.hasSuffix("'s") { w.removeLast(2) }
    w = w.trimmingCharacters(in: CharacterSet(charactersIn: "'"))
    if let r = w.range(of: #"^\d+(st|nd|rd|th)$"#, options: .regularExpression), r.lowerBound == w.startIndex {
      w = String(w.prefix(while: \.isNumber))
    } else if w.count > 3, w.hasSuffix("s"), !w.hasSuffix("ss") {
      w.removeLast()
    }
    return w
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
final class Speaker: NSObject, ObservableObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
  @Published var isSpeaking = false

  private var player: AVPlayer?
  /// A clip already in memory (SpeechFetcher): it starts at once, with nothing left to load.
  private var clip: AVAudioPlayer?
  private var streaming: StreamPlayer?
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

  /// Say `text` with audio the app already has. Falls back to the device voice if it won't play.
  func play(_ text: String, data: Data, completion: @escaping () -> Void) {
    stop()
    done = completion
    isSpeaking = true
    line = text
    askedAt = AudioLog.shared.now
    soundAt = nil
    AudioSessionConfig.duck(true)
    guard let p = try? AVAudioPlayer(data: data), p.play() else {
      AudioLog.shared.note("speech.fallback", text, detail: "streamed clip failed to play")
      speakLocally(text)
      return
    }
    p.delegate = self
    clip = p
    began("streamed clip")
  }

  /// The system paused the app's audio (a notification sound, a call, Siri).
  func interrupted() { streaming?.pause() }

  /// The interruption is over: go on with the line where it stopped.
  func resumeAfterInterruption() {
    guard isSpeaking else { return }
    streaming?.resume()
    clip?.play()
    player?.play()
  }

  /// Say `text` with audio still downloading: sound starts with the first chunk. If nothing in it
  /// can be played, the device voice says it instead.
  func play(_ text: String, stream: StreamClip, completion: @escaping () -> Void) {
    stop()
    done = completion
    isSpeaking = true
    line = text
    askedAt = AudioLog.shared.now
    soundAt = nil
    AudioSessionConfig.duck(true)
    var me: StreamPlayer?
    let p = StreamPlayer(
      onStart: { [weak self] in
        guard let self, self.streaming === me else { return }
        self.began("live stream")
      },
      onEnd: { [weak self] ok in
        guard let self, self.streaming === me else { return }
        self.streaming = nil
        if !ok, self.soundAt == nil {
          AudioLog.shared.note("speech.fallback", text, detail: "stream couldn't be played")
          self.speakLocally(text)
        } else {
          self.finished()
        }
      })
    me = p
    streaming = p
    p.play(stream)
  }

  nonisolated func audioPlayerDidFinishPlaying(_ p: AVAudioPlayer, successfully flag: Bool) {
    Task { @MainActor in
      guard p === self.clip else { return }
      self.clip = nil
      self.finished()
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
    clip?.stop()
    clip = nil
    streaming?.stop()
    streaming = nil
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
  /// Each clip or device-voice line as it plays, with when it ends (the echo filter's list).
  var onPlayed: ((String, Date) -> Void)?
  private var clips: [String: Data] = [:] {
    didSet { for (text, data) in clips where gains[text] == nil { gains[text] = Self.gain(data) } }
  }
  /// Each clip's volume, so it plays as loud as the coach's replies (see `gain`).
  private var gains: [String: Float] = [:]

  /// How loud the coach's replies are: the RMS of their speech, without the silences, in dB
  /// full scale (measured on streamed reply sentences, about -20.5).
  private static let replyLevelDb: Float = -20.5

  /// The volume that brings a clip's speech to the replies' level. Short clips are recorded on
  /// their own and come out louder (one-word lines by 4 to 5 dB), so they're turned down; a
  /// quieter clip stays at full volume, since a player can't go above 1.
  static func gain(_ data: Data) -> Float {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("cue-\(UUID().uuidString).mp3")
    defer { try? FileManager.default.removeItem(at: url) }
    guard (try? data.write(to: url)) != nil, let file = try? AVAudioFile(forReading: url),
      let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
      (try? file.read(into: buf)) != nil, let ch = buf.floatChannelData
    else { return 1 }
    // 20 ms windows; only the ones with speech in them (above -45 dB) count.
    let n = Int(buf.frameLength), w = max(1, Int(file.processingFormat.sampleRate * 0.02))
    var sum: Double = 0, count = 0
    var i = 0
    while i < n {
      let end = min(n, i + w)
      var e: Double = 0
      for j in i..<end { let x = Double(ch[0][j]); e += x * x }
      let ms = e / Double(end - i)
      if 10 * log10(max(ms, 1e-12)) > -45 { sum += e; count += end - i }
      i = end
    }
    guard count > 0 else { return 1 }
    let db = Float(10 * log10(sum / Double(count)))
    return min(1, pow(10, (replyLevelDb - db) / 20))
  }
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
    p.volume = text == nil ? 0.8 : gains[text!] ?? 1
    p.prepareToPlay()
    let delay = at.timeIntervalSinceNow - AVAudioSession.sharedInstance().outputLatency
    guard delay > -0.03 else { return nil }
    p.play(atTime: p.deviceCurrentTime + max(0.005, delay))
    let latency = AVAudioSession.sharedInstance().outputLatency
    AudioLog.shared.note(text == nil ? "tone.scheduled" : "cue.scheduled", text, at: AudioLog.shared.now + (max(0.005, delay) + latency) * 1000, ms: p.duration * 1000, detail: "output latency \(Int(latency * 1000))ms")
    players.append(p)
    let end = Date().addingTimeInterval(max(0, delay) + p.duration)
    if let text { onPlayed?(text, end) }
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
      p.volume = gains[text] ?? 1
      p.prepareToPlay()
      p.play()
      AudioLog.shared.note("cue.now", text, ms: p.duration * 1000)
      onPlayed?(text, Date().addingTimeInterval(p.duration))
      players.append(p)
      busyUntil = max(busyUntil, Date().addingTimeInterval(p.duration))
    } else {
      busyUntil = max(busyUntil, Date().addingTimeInterval(1.5))
      AudioLog.shared.note("cue.now", text, detail: "no clip, device voice")
      onPlayed?(text, Date().addingTimeInterval(1.5))
      let u = AVSpeechUtterance(string: text)
      u.rate = 0.55
      synth.speak(u)
    }
  }
}

/// Fetches the audio for each sentence of a streamed reply straight from the server
/// (convex/http.ts, /speech), so it doesn't wait for a recording to be stored and announced.
/// For what the app just said it asks before the sentence exists, by the message's client ID:
/// the server speaks each sentence the moment it's saved. The next sentence is asked for as soon
/// as one comes back. Only sentences saved in the coach's conversation can be fetched.
@MainActor
final class SpeechFetcher {
  enum Clip {
    /// Downloading: plays as it arrives (StreamPlayer).
    case stream(StreamClip)
    case audio(Data)
    /// No recording (the voice is off for it, or it failed): the phone's own voice.
    case noAudio
    /// The reply has no sentence this far.
    case end
    case failed
  }

  private var tasks: [String: Task<Clip, Never>] = [:]
  /// Where each client ID's replies ended (its first missing sentence).
  private var ends: [String: Int] = [:]
  private var order: [String] = []

  private static func key(_ source: String, _ i: Int) -> String { "\(source)#\(i)" }

  /// Start on the reply to the message just sent with this client ID.
  func begin(clientId: String) {
    _ = task(.client(clientId), 0)
  }

  enum Source {
    case client(String)
    case message(String)
    var query: String {
      switch self {
      case .client(let c): return "c=\(c)"
      case .message(let m): return "m=\(m)"
      }
    }
    var id: String {
      switch self {
      case .client(let c): return "c:\(c)"
      case .message(let m): return "m:\(m)"
      }
    }
  }

  /// Sentence `index`'s audio, fetching it if nothing has asked yet.
  func clip(_ source: Source, _ index: Int) async -> Clip {
    await task(source, index).value
  }

  private func task(_ source: Source, _ index: Int) -> Task<Clip, Never> {
    let k = Self.key(source.id, index)
    if let t = tasks[k] { return t }
    if let end = ends[source.id], index >= end { return Task { .end } }
    let t = Task { [weak self] () -> Clip in
      let clip = await Self.fetch(source, index)
      guard let self else { return clip }
      if case .end = clip {
        self.ends[source.id] = min(self.ends[source.id] ?? .max, index)
      } else if case .client = source, case .failed = clip {
        // Leave the rest to be asked for one by one.
      } else if case .client = source {
        // The next sentence, asked for while this one plays.
        _ = self.task(source, index + 1)
      }
      return clip
    }
    tasks[k] = t
    order.append(k)
    // Keep the last few hundred.
    if order.count > 300 { tasks[order.removeFirst()] = nil }
    return t
  }

  private static func fetch(_ source: Source, _ index: Int) async -> Clip {
    guard let token = await Backend.auth.accessToken(),
      let url = URL(string: "\(convexSiteURL)/speech?\(source.query)&i=\(index)")
    else { return .failed }
    var req = URLRequest(url: url)
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.timeoutInterval = 40
    let started = AudioLog.shared.now
    // Returns as soon as the response starts; the audio keeps coming and plays as it does.
    let clip = StreamClip()
    guard let response = await clip.start(req) else {
      AudioLog.shared.note("speech.fetched", nil, ms: AudioLog.shared.now - started, detail: "part \(index) failed")
      return .failed
    }
    let status = response.statusCode
    let end = response.value(forHTTPHeaderField: "x-end") != nil
    AudioLog.shared.note("speech.fetched", nil, ms: AudioLog.shared.now - started, detail: "part \(index): \(status), first bytes\(end ? ", no such part" : "")")
    if status == 204 { return end ? .end : .noAudio }
    guard status == 200 else {
      clip.cancel()
      return .failed
    }
    return .stream(clip)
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
  let fetcher = SpeechFetcher()

  /// A streamed sentence whose audio the app fetches itself (SpeechFetcher).
  struct Fetch {
    let source: SpeechFetcher.Source
    let index: Int
    let messageId: String
  }

  private var bag = Set<AnyCancellable>()
  private var messagesTask: Task<Void, Never>?
  /// The user message we're waiting on a reply to.
  private var pending: String?
  /// The ID this app gave the message it just sent, until that message shows up in the list.
  private var pendingClient: String?
  private var pendingTimeout: Task<Void, Never>?
  private var spoken = Set<String>()
  /// How many sentences of each streamed reply have been handed to the speaker.
  private var partsSaid: [String: Int] = [:]
  /// Coach messages nobody asked for (a timer's follow-up) newer than this are spoken.
  private let startedAt = Date().timeIntervalSince1970 * 1000
  /// A timer's last ten seconds: the mic is off so the countdown isn't heard as speech.
  private var inCountdown = false
  /// The line being spoken, and until when its echo may still reach the recognizer.
  private var saying = ""
  private var echoUntil = Date.distantPast
  /// Everything the phone played lately (lines, interjections, countdown words), each kept a few
  /// seconds past its end. Recognition runs about a second behind the sound, so the mic's copy
  /// of a line can arrive after the next one has started; matching only the current line let
  /// "let me see" through as the user's words.
  private var aloud: [(text: String, until: Date)] = []
  private static let echoTail: TimeInterval = 3

  private func playedAloud(_ text: String, until end: Date) {
    aloud.append((text, end.addingTimeInterval(Self.echoTail)))
  }
  /// Lines waiting for the one being said to finish. Everything the coach posts is said, in
  /// order (the routine runner times its countdowns on that); cutting in drops what's queued.
  private var queued: [(text: String, audioUrl: String?, fetch: Fetch?)] = []
  private var talking = false
  /// A line is waiting for a rep to finish (BodyMotion): nothing is playing.
  private var holding = false
  /// Counts hush()es, so a line still held from before one doesn't play after it.
  private var hushes = 0

  private func hush() {
    queued.removeAll()
    talking = false
    holding = false
    hushes += 1
    speaker.stop()
  }

  /// They started talking again before the coach's reply to their last words was done: how many
  /// of its sentences they heard. Sent with their next words, which stop that reply on the server
  /// (conversation.ts, heardParts); its unheard sentences are never played.
  private var talkedOver: Int?
  private var heardFor: [String: Int] = [:]

  /// New words while a reply is on its way: go quiet (the "Got it." too) and drop the rest of
  /// it. While the coach is talking, only enough to count as cutting in ("wait", two words), so
  /// what's left of its own voice in the mic doesn't stop it.
  private func userTalking(_ words: String) {
    guard talkedOver == nil, pending != nil || pendingClient != nil else { return }
    guard phase == .thinking || (phase == .speaking && Listener.isCutIn(words)) else { return }
    let reply = pending.flatMap { id in messages.last(where: { $0.role != "user" && $0.replyTo == id && $0.ack != true }) }
    let handed = reply.flatMap { partsSaid[$0._id] } ?? 0
    let waiting = reply.map { r in queued.filter { $0.fetch?.messageId == r._id }.count } ?? 0
    let heard = max(0, handed - waiting)
    talkedOver = heard
    AudioLog.shared.note("talkedOver", words, detail: "heard \(heard) of the reply's sentences; the rest is dropped")
    hush()
    cues.stopAll()
    AudioSessionConfig.duck(false)
    if phase == .speaking { phase = .listening }
  }

  /// Words sent at a short pause as a draft turn (conversation.ts): the server starts on them but
  /// writes and says nothing until `send` commits it; new words drop it.
  private var draft: (text: String, clientId: String)?
  /// What to say the moment the draft is committed (Jev's pick, router.ts INTERJECTIONS).
  private var draftSound: (clientId: String, text: String)?

  init() {
    // A notification sound or a call pauses all of the app's audio, and nothing restarts it by
    // itself: the coach went quiet mid-sentence. Pick up the line and the mic where they were.
    NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      Task { @MainActor in self?.audioInterruption(type) }
    }
    listener.onUtterance = { [weak self] text in self?.send(text) }
    listener.onDraft = { [weak self] text in self?.startDraft(text) }
    listener.onDraftStale = { [weak self] in self?.dropDraft() }
    listener.onWords = { [weak self] in self?.userTalking($0) }
    cues.onPlayed = { [weak self] text, end in self?.playedAloud(text, until: end) }
    listener.echo = { [weak self] in
      guard let self else { return "" }
      if self.holding { return "" }
      let now = Date()
      self.aloud.removeAll { $0.until < now }
      let current = self.phase == .speaking || now < self.echoUntil ? self.saying : ""
      return ([current] + self.aloud.map(\.text)).filter { !$0.isEmpty }.joined(separator: " ")
    }
    // Talking over the coach cuts it off; what they said goes through as usual.
    listener.onCutIn = { [weak self] in
      guard let self, self.phase == .speaking, !self.holding else { return }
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
    CameraLook.shared.stop()
    messagesTask?.cancel()
    messagesTask = nil
    messages = []
    handsFree = false
    pending = nil
    pendingClient = nil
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

  /// agent:talk's arguments. `fetchAudio`: the app fetches each sentence's audio itself
  /// (SpeechFetcher), so the server doesn't record it first.
  private func talkArgs(_ text: String, _ clientId: String, fetchAudio: Bool) -> [String: ConvexEncodable?] {
    let local = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withInternetDateTime])
    var args: [String: ConvexEncodable?] = ["text": text, "clientId": clientId, "speak": useNiceVoice, "localTime": "\(local) (\(weekday()))"]
    if fetchAudio { args["audio"] = "phone" }
    if let h = heardFor[clientId] { args["heardParts"] = Double(h) }
    return args
  }

  /// The user paused: start the turn on what they said so far, held, and ask Jev whether they're
  /// done. Not while a turn runs: words said then join it, and a join can't be taken back.
  private func startDraft(_ text: String) {
    // A yes or no to the camera ask is answered when the pause ends (send), not sent as a draft.
    guard phase == .listening || phase == .speaking, pendingClient == nil, CameraLook.shared.asking == nil else { return }
    dropDraft()
    let clientId = UUID().uuidString
    draft = (text, clientId)
    let fetchAudio = useNiceVoice
    // Its first sentence's audio is made while it's held, so it's ready the moment it's committed.
    if fetchAudio { fetcher.begin(clientId: clientId) }
    var args = talkArgs(text, clientId, fetchAudio: fetchAudio)
    args["draft"] = true
    AudioLog.shared.note("draft.sent", text)
    Task { [weak self] in
      do { try await Backend.client.runAction("agent:talk", with: args) } catch {
        guard let self else { return }
        AudioLog.shared.note("talk.failed", text, detail: "draft: \(error.localizedDescription)")
        // Committed already: it's a sent message now, handled like any failed send.
        if self.pendingClient == clientId, self.pending == nil { await self.recover(text, clientId) }
        // Not yet: forget it, and the words go the usual way when the pause ends.
        else if self.draft?.clientId == clientId { self.draft = nil }
      }
    }
    Task { [weak self] in
      struct Judged: Decodable { let p: Double; let sound: String? }
      guard let j: Judged = try? await Backend.client.action("agent:heardAll", with: ["text": text, "clientId": clientId]), let self else { return }
      // Before `judged`, which may end the utterance (and commit) right away.
      if let s = j.sound, self.draft?.clientId == clientId { self.draftSound = (clientId, s) }
      self.listener.judged(text, finished: j.p)
    }
  }

  /// They said more: the draft wasn't what they meant.
  private func dropDraft() {
    guard let d = draft else { return }
    draft = nil
    AudioLog.shared.note("draft.dropped", d.text)
    Task { try? await Backend.client.run("conversation:dropDraft", with: ["clientId": d.clientId]) }
  }

  func send(_ text: String) {
    // "Yes" or "no" to the coach's ask to look at the camera answers it; nothing goes to the coach.
    if CameraLook.shared.answer(byVoice: text) != nil {
      AudioLog.shared.note("look.voice", text)
      // A draft sent before the ask showed up holds a turn open; let it go.
      dropDraft()
      if handsFree { Task { await listen() } }
      return
    }
    listener.stop()
    phase = .thinking
    lastError = nil
    start()
    let text = text.trimmed
    let d = draft
    draft = nil
    if let d, !Listener.sameWords(d.text, text) {
      AudioLog.shared.note("draft.dropped", d.text, detail: "they said more: \(text)")
      Task { try? await Backend.client.run("conversation:dropDraft", with: ["clientId": d.clientId]) }
    }
    let committing = d.flatMap { Listener.sameWords($0.text, text) ? $0 : nil }
    let heard = talkedOver
    talkedOver = nil
    // A short "Okay." or "Hmm, let me see." in the coach's voice now, while the reply is made.
    // The server kept it for this turn before the reply's prompt was built, so the reply knows it
    // was said and the chat shows it (convex/turns.ts, takeOpener).
    if let c = committing, let s = draftSound, s.clientId == c.clientId, useNiceVoice {
      cues.play(s.text)
    }
    draftSound = nil
    // One call saves the words and runs the model (convex/agent.ts, talk). It returns only when
    // the model is done, so the message and its reply are found by this ID instead.
    let clientId = committing?.clientId ?? UUID().uuidString
    if let heard { heardFor[clientId] = heard }
    pending = nil
    pendingClient = clientId
    let fetchAudio = useNiceVoice
    // Ask for the reply's first sentence now: the server speaks it the moment it's saved.
    if fetchAudio, committing == nil { fetcher.begin(clientId: clientId) }
    // Keep listening while the coach thinks: anything said now joins the same turn.
    if handsFree, phase == .thinking, !inCountdown, !listener.isListening { listener.start() }
    pendingTimeout?.cancel()
    pendingTimeout = Task { [weak self] in
      try? await Task.sleep(for: .seconds(60))
      guard let self, !Task.isCancelled, self.pendingClient == clientId || self.pending != nil else { return }
      self.pending = nil
      self.pendingClient = nil
      self.lastError = "The coach is taking too long."
      self.speakOwn("Sorry, I lost my train of thought. Say that again?")
    }
    Task {
      if committing != nil {
        // The draft already holds these words: let it go ahead. "skipped": a turn was running
        // when it arrived, so it never started; send the words the usual way.
        let r: String? = try? await Backend.client.mutation("conversation:commitDraft", with: ["clientId": clientId])
        AudioLog.shared.note("draft.committed", text, detail: r ?? "commit failed")
        if r == "committed" { return }
        if r == nil { try? await Backend.client.run("conversation:dropDraft", with: ["clientId": clientId]) }
        let fresh = UUID().uuidString
        guard pendingClient == clientId else { return }
        if let heard { heardFor[fresh] = heard }
        pendingClient = fresh
        if fetchAudio { fetcher.begin(clientId: fresh) }
        await talk(text, fresh, fetchAudio: fetchAudio)
        return
      }
      await talk(text, clientId, fetchAudio: fetchAudio)
    }
  }

  private func talk(_ text: String, _ clientId: String, fetchAudio: Bool) async {
    do {
      try await Backend.client.runAction("agent:talk", with: talkArgs(text, clientId, fetchAudio: fetchAudio))
    } catch {
      AudioLog.shared.note("talk.failed", text, detail: error.localizedDescription)
      // The user moved on, or the words were saved (the message showed up): nothing to fix.
      guard pending == nil, pendingClient == clientId else { return }
      await recover(text, clientId)
    }
  }

  /// A send failed and its message hasn't shown up. If the server saved it anyway, the reply is
  /// coming; otherwise try once more, then say so.
  private func recover(_ text: String, _ clientId: String) async {
    let saved: Bool? = try? await Backend.client.queryOnce("conversation:wasSaved", ["clientId": clientId])
    if saved == true { return }
    guard pending == nil, pendingClient == clientId else { return }
    do {
      try await Backend.client.runAction("agent:talk", with: talkArgs(text, clientId, fetchAudio: useNiceVoice))
    } catch {
      AudioLog.shared.note("talk.failed", text, detail: "again: \(error.localizedDescription)")
      guard pending == nil, pendingClient == clientId else { return }
      if (try? await Backend.client.queryOnce("conversation:wasSaved", ["clientId": clientId]) as Bool) == true { return }
      pendingClient = nil
      pendingTimeout?.cancel()
      lastError = "Couldn't reach the coach. \(error.localizedDescription)"
      speakOwn("Sorry, I couldn't reach the coach just now.")
    }
  }

  private func checkForReply() {
    if pending == nil, let c = pendingClient, let mine = messages.last(where: { $0.role == "user" && $0.clientId == c }) {
      pending = mine._id
      pendingClient = nil
    }
    // The fast path's "Starting." is a timer cue now, played right after the start tone by the
    // cue scheduler (Store.scheduleCues), so it isn't said over the tone.
    // Lines nobody asked for: a routine's "First up: …", a timer's follow-up. Queued behind
    // whatever is being said.
    for m in messages where m.role != "user" && m.replyTo == nil && m.ack != true && m.at > startedAt && !spoken.contains(m._id) {
      spoken.insert(m._id)
      speak(m.text, audioUrl: useNiceVoice ? m.audioUrl : nil)
    }
    // They're talking over this reply: none of the rest is played (userTalking).
    guard talkedOver == nil, let id = pending,
      let reply = messages.last(where: { $0.role != "user" && $0.replyTo == id && $0.ack != true }),
      !spoken.contains(reply._id)
    else { return }
    // Streamed: each sentence in order, as soon as it's saved; its audio is fetched straight
    // from the server (SpeechFetcher). With the phone's own voice, once it's marked ready. The
    // reply is done when the turn is and every sentence has been handed over.
    if let parts = reply.parts {
      var n = partsSaid[reply._id] ?? 0
      let clientId = messages.first(where: { $0._id == reply.replyTo })?.clientId
      while n < parts.count, useNiceVoice || parts[n].ready {
        if useNiceVoice {
          let source: SpeechFetcher.Source = clientId.map { .client($0) } ?? .message(reply._id)
          speak(parts[n].text, audioUrl: nil, fetch: Fetch(source: source, index: n, messageId: reply._id))
        } else {
          speak(parts[n].text, audioUrl: nil)
        }
        n += 1
      }
      partsSaid[reply._id] = n
      guard reply.streaming != true, n == parts.count else { return }
      spoken.insert(reply._id)
      pending = nil
      pendingTimeout?.cancel()
      return
    }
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
  private func speak(_ text: String, audioUrl: String?, fetch: Fetch? = nil) {
    if talking {
      AudioLog.shared.note("speech.queued", text, detail: "behind \"\(saying.prefix(40))\"")
      queued.append((text, audioUrl, fetch))
      return
    }
    let cueLeft = cues.busyUntil.timeIntervalSinceNow
    if cueLeft > 0 { AudioLog.shared.note("speech.waitsForCue", text, ms: cueLeft * 1000) }
    talking = true
    // Hands-free keeps the mic open so the user can cut in.
    if !handsFree { listener.stop() } else if !listener.isListening, !inCountdown { listener.start() }
    saying = text
    phase = .speaking
    let hushes = self.hushes
    Task { [weak self] in
      guard let self else { return }
      await self.cues.finishPlaying()
      guard self.phase == .speaking, self.talking else {
        AudioLog.shared.note("speech.dropped", text, detail: "no longer speaking after cue wait")
        self.talking = false
        return
      }
      // Mid-rep in front of the camera: wait for the rep to finish (or a still moment, at most
      // BodyMotion.cap). Nothing plays meanwhile, so there's no echo to strip and talking isn't
      // cutting in; if they say something, it goes to the coach as usual and this line still plays.
      self.holding = true
      if let held = await BodyMotion.shared.waitForBreak() {
        AudioLog.shared.note("speech.held", text, ms: held.ms, detail: held.why)
      }
      if self.hushes == hushes { self.holding = false }
      // Only stopping the coach on purpose (a tap, sign-out) drops it.
      guard self.talking, self.hushes == hushes else {
        AudioLog.shared.note("speech.dropped", text, detail: "stopped while held for a rep")
        return
      }
      self.phase = .speaking
      if let fetch {
        await self.startSpeaking(text, fetch: fetch, hushes: hushes)
      } else {
        self.startSpeaking(text, audioUrl: audioUrl)
      }
    }
  }

  private func startSpeaking(_ text: String, audioUrl: String?) {
    speaker.say(text, audioUrl: audioUrl) { [weak self] in self?.lineDone() }
  }

  /// A streamed sentence: its audio is usually here already (asked for when it was saved).
  private func startSpeaking(_ text: String, fetch: Fetch, hushes: Int) async {
    let clip = await fetcher.clip(fetch.source, fetch.index)
    guard talking, self.hushes == hushes else {
      AudioLog.shared.note("speech.dropped", text, detail: "stopped while its audio was fetched")
      return
    }
    switch clip {
    case .stream(let c):
      speaker.play(text, stream: c) { [weak self] in self?.lineDone() }
    case .audio(let data):
      speaker.play(text, data: data) { [weak self] in self?.lineDone() }
    case .noAudio:
      startSpeaking(text, audioUrl: nil)
    case .end, .failed:
      // The stored recording, if the server made one; else the phone's own voice.
      let parts = messages.first(where: { $0._id == fetch.messageId })?.parts
      let url = parts.flatMap { fetch.index < $0.count ? $0[fetch.index].audioUrl : nil }
      AudioLog.shared.note("speech.fallback", text, detail: url == nil ? "fetch failed, device voice" : "fetch failed, stored recording")
      startSpeaking(text, audioUrl: url)
    }
  }

  private func audioInterruption(_ type: AVAudioSession.InterruptionType) {
    AudioLog.shared.note(type == .began ? "audio.interrupted" : "audio.resumed", saying)
    if type == .began {
      speaker.interrupted()
      return
    }
    try? AVAudioSession.sharedInstance().setActive(true)
    speaker.resumeAfterInterruption()
    // The interruption stops the mic's audio engine too, even if the listener still thinks
    // it's listening: start it over.
    if handsFree, !inCountdown {
      if listener.isListening { listener.stop() }
      listener.start()
    }
  }

  private func lineDone() {
    echoUntil = Date().addingTimeInterval(2.5)
    playedAloud(saying, until: Date())
    talking = false
    if !queued.isEmpty {
      let next = queued.removeFirst()
      speak(next.text, audioUrl: next.audioUrl, fetch: next.fetch)
      return
    }
    if handsFree {
      Task { await self.listen() }
    } else {
      phase = .idle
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
