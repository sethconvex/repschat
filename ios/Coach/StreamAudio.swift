import AudioToolbox
import Foundation

/// One URLSession for every streamed clip, so sentences reuse the same warm HTTPS connection
/// instead of each paying a new handshake. It hands each task's events to its StreamClip.
private final class StreamRouter: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  static let shared = StreamRouter()
  private let lock = NSLock()
  private var clips: [Int: StreamClip] = [:]
  lazy var session: URLSession = {
    let c = URLSessionConfiguration.default
    c.httpMaximumConnectionsPerHost = 4
    return URLSession(configuration: c, delegate: self, delegateQueue: nil)
  }()

  func add(_ task: URLSessionTask, _ clip: StreamClip) { lock.withLock { clips[task.taskIdentifier] = clip } }
  private func clip(_ task: URLSessionTask, remove: Bool = false) -> StreamClip? {
    lock.withLock { remove ? clips.removeValue(forKey: task.taskIdentifier) : clips[task.taskIdentifier] }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    clip(dataTask)?.received(response)
    completionHandler(.allow)
  }
  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) { clip(dataTask)?.received(data) }
  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) { clip(task, remove: true)?.completed(error) }
}

/// One sentence's MP3 as it downloads (SpeechFetcher): the bytes so far, and whether it's done.
/// A player attached to it gets what has arrived, then each new chunk as it comes.
final class StreamClip: @unchecked Sendable {
  private let lock = NSLock()
  private var chunks: [Data] = []
  private(set) var finished = false
  private(set) var failed = false
  private var listener: ((Data?) -> Void)?
  private var headers: CheckedContinuation<HTTPURLResponse?, Never>?
  private var task: URLSessionDataTask?
  var bytes: Int { lock.withLock { chunks.reduce(0) { $0 + $1.count } } }

  /// Starts the download and returns once the response's status and headers are in.
  func start(_ request: URLRequest) async -> HTTPURLResponse? {
    await withCheckedContinuation { c in
      headers = c
      let t = StreamRouter.shared.session.dataTask(with: request)
      task = t
      StreamRouter.shared.add(t, self)
      t.resume()
    }
  }

  func cancel() { task?.cancel() }

  /// Everything so far, then each new chunk; nil once it's done (or failed).
  func attach(_ f: @escaping (Data?) -> Void) {
    lock.lock()
    let past = chunks
    let ended = finished || failed
    listener = ended ? nil : f
    lock.unlock()
    for d in past { f(d) }
    if ended { f(nil) }
  }

  fileprivate func received(_ response: URLResponse) {
    headers?.resume(returning: response as? HTTPURLResponse)
    headers = nil
  }

  fileprivate func received(_ data: Data) {
    lock.lock()
    chunks.append(data)
    let l = listener
    lock.unlock()
    l?(data)
  }

  fileprivate func completed(_ error: Error?) {
    headers?.resume(returning: nil)
    headers = nil
    lock.lock()
    if error != nil { failed = true } else { finished = true }
    let l = listener
    listener = nil
    lock.unlock()
    l?(nil)
  }
}

/// Plays an MP3 while it downloads: AudioFileStream splits the bytes into packets as they come,
/// and an AudioQueue plays them, starting with the first buffer instead of waiting for the end.
final class StreamPlayer: @unchecked Sendable {
  /// Sound started; the clip played to its end (true) or couldn't be played (false).
  private let onStart: () -> Void
  private let onEnd: (Bool) -> Void

  private let work = DispatchQueue(label: "coach.streamplayer")
  private var stream: AudioFileStreamID?
  private var queue: AudioQueueRef?
  private var format = AudioStreamBasicDescription()
  private var buffer: AudioQueueBufferRef?
  private var packets: [AudioStreamPacketDescription] = []
  private var filled = 0
  private var enqueued = 0
  private var started = false
  private var inputDone = false
  private var ended = false
  /// The system paused the audio (a notification sound, a call): the queue stopping then isn't
  /// the clip's end, and `resume` starts it again.
  private var interrupted = false
  /// Held until the clip ends or is stopped, so the C callbacks never outlive it.
  private var keepAlive: StreamPlayer?
  private static let bufferSize: UInt32 = 8 * 1024
  private static let maxPackets = 512

  init(onStart: @escaping () -> Void, onEnd: @escaping (Bool) -> Void) {
    self.onStart = onStart
    self.onEnd = onEnd
  }

  func play(_ clip: StreamClip) {
    work.async { [self] in
      keepAlive = self
      let me = Unmanaged.passUnretained(self).toOpaque()
      guard AudioFileStreamOpen(me, Self.propertyProc, Self.packetsProc, kAudioFileMP3Type, &stream) == noErr else { return end(false) }
      clip.attach { [weak self] data in
        self?.work.async {
          guard let self, !self.ended else { return }
          if let data { self.parse(data) } else { self.inputFinished() }
        }
      }
    }
  }

  /// The system paused all audio.
  func pause() { work.async { self.interrupted = true } }

  /// The pause is over: play on from where it stopped.
  func resume() {
    work.async { [self] in
      interrupted = false
      guard let queue, started, !ended else { return }
      if AudioQueueStart(queue, nil) != noErr { end(false) }
    }
  }

  /// Stop now (cut off, or another line starts).
  func stop() {
    work.async { [self] in
      guard !ended else { return }
      ended = true
      teardown()
    }
  }

  private func parse(_ data: Data) {
    guard let stream else { return }
    let status = data.withUnsafeBytes { AudioFileStreamParseBytes(stream, UInt32(data.count), $0.baseAddress, []) }
    if status != noErr { end(false) }
  }

  private func inputFinished() {
    inputDone = true
    guard let queue else { return end(false) }  // nothing playable arrived
    enqueueBuffer()
    if !started { startQueue() }
    // Plays what's queued, then stops; the IsRunning listener reports the end.
    AudioQueueFlush(queue)
    AudioQueueStop(queue, false)
  }

  // MARK: AudioFileStream callbacks (on `work`, inside ParseBytes)

  private static let propertyProc: AudioFileStream_PropertyListenerProc = { client, stream, property, _ in
    let me = Unmanaged<StreamPlayer>.fromOpaque(client).takeUnretainedValue()
    guard property == kAudioFileStreamProperty_ReadyToProducePackets else { return }
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    AudioFileStreamGetProperty(stream, kAudioFileStreamProperty_DataFormat, &size, &me.format)
    me.makeQueue(stream)
  }

  private static let packetsProc: AudioFileStream_PacketsProc = { client, byteCount, packetCount, data, descriptions in
    let me = Unmanaged<StreamPlayer>.fromOpaque(client).takeUnretainedValue()
    guard let descriptions else { return }
    me.add(byteCount: byteCount, packetCount: packetCount, data: data, descriptions: descriptions)
  }

  private func makeQueue(_ stream: AudioFileStreamID) {
    let me = Unmanaged.passUnretained(self).toOpaque()
    var q: AudioQueueRef?
    guard AudioQueueNewOutput(&format, Self.outputProc, me, nil, nil, 0, &q) == noErr, let q else { return end(false) }
    queue = q
    AudioQueueAddPropertyListener(q, kAudioQueueProperty_IsRunning, Self.runningProc, me)
    // MP3 usually has no cookie; pass one on if it does.
    var cookieSize: UInt32 = 0
    if AudioFileStreamGetPropertyInfo(stream, kAudioFileStreamProperty_MagicCookieData, &cookieSize, nil) == noErr, cookieSize > 0 {
      var cookie = [UInt8](repeating: 0, count: Int(cookieSize))
      if AudioFileStreamGetProperty(stream, kAudioFileStreamProperty_MagicCookieData, &cookieSize, &cookie) == noErr {
        AudioQueueSetProperty(q, kAudioQueueProperty_MagicCookie, cookie, cookieSize)
      }
    }
  }

  private func add(byteCount: UInt32, packetCount: UInt32, data: UnsafeRawPointer, descriptions: UnsafeMutablePointer<AudioStreamPacketDescription>) {
    guard let queue, !ended else { return }
    for i in 0..<Int(packetCount) {
      let d = descriptions[i]
      let size = Int(d.mDataByteSize)
      if buffer != nil, filled + size > Int(Self.bufferSize) || packets.count >= Self.maxPackets { enqueueBuffer() }
      if buffer == nil {
        var b: AudioQueueBufferRef?
        guard AudioQueueAllocateBuffer(queue, max(Self.bufferSize, UInt32(size)), &b) == noErr, let b else { return end(false) }
        buffer = b
        filled = 0
        packets = []
      }
      guard let b = buffer else { return }
      memcpy(b.pointee.mAudioData + filled, data + Int(d.mStartOffset), size)
      packets.append(AudioStreamPacketDescription(mStartOffset: Int64(filled), mVariableFramesInPacket: d.mVariableFramesInPacket, mDataByteSize: d.mDataByteSize))
      filled += size
    }
    // Start as soon as the first buffer's worth is in, rather than waiting to fill more.
    if !started, filled >= 2048 { enqueueBuffer() }
  }

  private func enqueueBuffer() {
    guard let queue, let b = buffer, filled > 0 else { return }
    b.pointee.mAudioDataByteSize = UInt32(filled)
    let status = packets.withUnsafeBufferPointer { AudioQueueEnqueueBuffer(queue, b, UInt32($0.count), $0.baseAddress) }
    buffer = nil
    filled = 0
    packets = []
    guard status == noErr else { return end(false) }
    enqueued += 1
    if !started { startQueue() }
  }

  private func startQueue() {
    guard let queue, !started else { return }
    started = true
    if AudioQueueStart(queue, nil) != noErr { return end(false) }
    DispatchQueue.main.async { self.onStart() }
  }

  // MARK: AudioQueue callbacks (on the queue's own thread)

  private static let outputProc: AudioQueueOutputCallback = { _, queue, buffer in
    AudioQueueFreeBuffer(queue, buffer)
  }

  private static let runningProc: AudioQueuePropertyListenerProc = { client, queue, _ in
    guard let client else { return }
    let me = Unmanaged<StreamPlayer>.fromOpaque(client).takeUnretainedValue()
    var running: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    AudioQueueGetProperty(queue, kAudioQueueProperty_IsRunning, &running, &size)
    guard running == 0 else { return }
    me.work.async { if me.inputDone, !me.interrupted { me.end(true) } }
  }

  private func end(_ ok: Bool) {
    guard !ended else { return }
    ended = true
    teardown()
    DispatchQueue.main.async { self.onEnd(ok) }
  }

  private func teardown() {
    if let queue {
      let me = Unmanaged.passUnretained(self).toOpaque()
      AudioQueueRemovePropertyListener(queue, kAudioQueueProperty_IsRunning, Self.runningProc, me)
      AudioQueueStop(queue, true)
      AudioQueueDispose(queue, true)
    }
    queue = nil
    if let stream { AudioFileStreamClose(stream) }
    stream = nil
    buffer = nil
    // Let go on the next turn of the work queue, after anything already queued for it.
    work.async { self.keepAlive = nil }
  }
}
