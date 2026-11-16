import AVFoundation
import ConvexMobile
import CoreMotion
import SwiftUI
import Vision

/// The phone propped up facing you: the front camera tracks your joints, on the phone, and
/// about once a second sends what it measured to the coach (convex/pose.ts). Numbers only; no
/// picture leaves the phone. The coach sees them in its current state, so "check my form" gets
/// real angles and it can count reps. The math is in PoseMath.swift.
@MainActor
final class BodyPose: ObservableObject {
  enum Status: Equatable { case off, starting, denied, noCamera, looking, seeing }

  @Published private(set) var status: Status = .off
  @Published private(set) var reps = 0
  /// Seconds since it last saw them, while it can't now; nil while it sees them or never has.
  @Published private(set) var lostFor: Double?
  /// The joints it found in the latest frame, to draw over the picture.
  @Published private(set) var skeleton: Skeleton?
  var on: Bool { status != .off }
  var running: Bool { status == .looking || status == .seeing }

  let capture = PoseCapture()
  /// The engine that finds the joints (a debug choice, kept per device). It alone feeds rep
  /// counting and what goes to the coach.
  @Published var engine = PoseEngineKind.saved {
    didSet {
      PoseEngineKind.saved = engine
      capture.choice.primary = engine
    }
  }
  /// The other engines run beside it on the same frames, drawn in their own colors. For testing:
  /// off each launch, and it turns itself off if the phone gets too hot.
  @Published var comparing = false {
    didSet { capture.choice.compare = comparing }
  }
  /// Which engines Compare runs beside the primary (kept per device).
  @Published var compareSet = PoseEngineKind.savedCompare {
    didSet {
      PoseEngineKind.savedCompare = compareSet
      capture.choice.set = compareSet
    }
  }
  @Published private(set) var compared: [EngineView] = []
  /// The camera menu's "Back curve" (BackCurve.swift): the back's edge and cat/cow over the
  /// picture, and pose.back in the log. A debug view, off each launch.
  @Published var backCurve = false {
    didSet {
      capture.backCurve.enabled = backCurve
      if !backCurve { backShown = nil }
    }
  }
  @Published private(set) var backShown: BackCurveShown?
  /// The best rep's ghost over the body (RepMath.swift's GhostRep), when it's on.
  @Published private(set) var ghost: Skeleton?
  /// Whether to draw the ghost: the camera menu's toggle, kept per device.
  @Published var showGhost = UserDefaults.standard.bool(forKey: "ghostReps") {
    didSet {
      UserDefaults.standard.set(showGhost, forKey: "ghostReps")
      capture.showGhost = showGhost
      if !showGhost { ghost = nil }
    }
  }
  private var sending = false
  /// The camera's picture, kept across layouts (CameraPicture).
  lazy var picture: CameraPicture = {
    let p = CameraPicture(session: capture.session)
    let capture = self.capture
    p.changed = { [weak p] angle, screen in
      capture.previewAngle = angle
      capture.screenTurns = screen
      capture.previewSeen = p?.seen ?? ""
      capture.captureAngle = p?.captureAngle
    }
    return p
  }()
  /// Which camera is running (or starting).
  @Published private(set) var position: AVCaptureDevice.Position = .front
  private var wishTask: Task<Void, Never>?

  /// The camera follows `pose:wish`, which the camera button and the coach both set, so the
  /// phone and the coach agree on whether it's on and which camera it is.
  func follow() {
    guard wishTask == nil else { return }
    wishTask = Task { [weak self] in
      struct Wish: Decodable { let on: Bool; let camera: String }
      for await w in Backend.client.live("pose:wish", as: Wish.self) {
        guard let self, let w else { continue }
        let want: AVCaptureDevice.Position = w.camera == "back" ? .back : .front
        if !w.on { self.stop() }
        else if !self.on { self.start(want) }
        else if want != self.position { self.stop(report: false); self.start(want) }
      }
    }
  }

  func unfollow() {
    wishTask?.cancel()
    wishTask = nil
    stop()
  }

  /// The camera button: asks for the camera on or off, which `follow` then does.
  func toggle() {
    let on = !self.on
    Task { try? await Backend.client.run("pose:setWish", with: ["on": on]) }
  }

  func start(_ position: AVCaptureDevice.Position = .front) {
    self.position = position
    status = .starting
    Task {
      let allowed = await Self.cameraAllowed()
      guard on else { return }
      guard allowed else { status = .denied; return }
      capture.onSecond = { [weak self] r in Task { @MainActor in self?.receive(r) } }
      capture.onFrame = { [weak self] s in Task { @MainActor in if self?.running == true { self?.skeleton = s } } }
      capture.onCompare = { [weak self] v in
        Task { @MainActor in
          guard let self else { return }
          self.compared = self.running && self.comparing ? v : []
        }
      }
      capture.onCompareStopped = { [weak self] in Task { @MainActor in self?.comparing = false } }
      capture.onMotion = { seen, mid, still, t in
        Task { @MainActor in BodyMotion.shared.update(seen: seen, midRep: mid, still: still, at: t) }
      }
      // Even after the camera stops: the set it was in the middle of still goes up.
      capture.onReps = { args, label in Task { @MainActor in RepUploader.shared.send(args, label: label) } }
      capture.onGhost = { [weak self] g in
        Task { @MainActor in
          guard let self else { return }
          let g = self.running && self.showGhost ? g : nil
          if g != self.ghost { self.ghost = g }
        }
      }
      capture.showGhost = showGhost
      _ = picture  // the preview layer joins the session before it starts running
      capture.backCurve.reset()
      capture.backCurve.log = { k, text, d in Task { @MainActor in AudioLog.shared.note(k, text, detail: d) } }
      capture.backCurve.onShown = { [weak self] b in
        Task { @MainActor in if let self, self.running, self.backCurve { self.backShown = b } }
      }
      let ok = await capture.start(position)
      guard on else { capture.stop(); return }
      guard ok else { status = .noCamera; return }
      status = .looking
      // Propped up across the room, nobody touches the screen; keep it (and the camera) on.
      UIApplication.shared.isIdleTimerDisabled = true
    }
  }

  func stop(report: Bool = true) {
    guard on else { return }
    let wasRunning = running && report
    capture.stop()
    status = .off
    reps = 0
    lostFor = nil
    skeleton = nil
    compared = []
    ghost = nil
    backShown = nil
    BodyMotion.shared.cameraOff()
    UIApplication.shared.isIdleTimerDisabled = false
    if wasRunning { Task { try? await Backend.client.run("pose:stop") } }
  }

  private func receive(_ r: PoseReading) {
    guard running else { return }
    status = r.seen ? .seeing : .looking
    lostFor = r.seen ? nil : r.secondsSinceSeen
    reps = r.reps?.count ?? 0
    // One at a time: offline, readings are dropped rather than piling up.
    guard !sending else { return }
    sending = true
    Task {
      try? await Backend.client.run("pose:report", with: ["reading": r.convex])
      sending = false
    }
  }

  private static func cameraAllowed() async -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: return true
    case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video)
    default: return false
    }
  }
}

/// One second of measuring, as sent to the backend (convex/poseShape.ts).
struct PoseReading {
  var seen: Bool
  var secondsSinceSeen: Double?
  var debug: String?
  var measures: PoseMeasures
  var reps: RepReport?
  var lastSet: (signal: String, count: Int, secondsAgo: Double)?

  var convex: [String: ConvexEncodable?] {
    func r(_ x: Double) -> Double { (x * 10).rounded() / 10 }
    var m: [String: ConvexEncodable?] = [:]
    for (k, v) in measures.fields { if let v, v.isFinite { m[k] = r(v) } }
    // Convex optional fields can't be null, so leave out what's missing. Counts go as Doubles:
    // a Swift Int is sent as a 64-bit integer, which v.number() refuses.
    var out: [String: ConvexEncodable?] = ["seen": seen, "missing": measures.missing.map { $0 as ConvexEncodable? }, "measures": m]
    if let secondsSinceSeen { out["secondsSinceSeen"] = r(secondsSinceSeen) }
    if let debug { out["debug"] = debug }
    if let reps {
      out["reps"] = [
        "signal": reps.signal, "count": Double(reps.count), "low": r(reps.low), "high": r(reps.high),
        "secondsSinceLast": r(reps.secondsSinceLast),
      ] as [String: ConvexEncodable?]
    }
    if let lastSet {
      out["lastSet"] = ["signal": lastSet.signal, "count": Double(lastSet.count), "secondsAgo": r(lastSet.secondsAgo)]
        as [String: ConvexEncodable?]
    }
    return out
  }
}

/// The camera and Vision, on their own queue.
final class PoseCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
  let session = AVCaptureSession()
  /// The back's curve from the person's outline (BackCurve.swift), beside the primary engine.
  let backCurve = BackCurveWorker()
  /// Called on the capture queue about once a second.
  var onSecond: ((PoseReading) -> Void)?
  /// Called on the capture queue for every frame looked at.
  var onFrame: ((Skeleton?) -> Void)?
  /// Called on the capture queue for every frame: a person seen, mid-rep, still (BodyMotion).
  var onMotion: ((_ seen: Bool, _ midRep: Bool, _ still: Bool, _ t: Double) -> Void)?
  /// Called on the capture queue when a set of reps ends, with reps:recordReps's args.
  var onReps: (([String: ConvexEncodable?], String) -> Void)?
  /// Called on the capture queue each frame with the best rep's ghost laid on the body (nil when
  /// it's off or there's none for this movement).
  var onGhost: ((Skeleton?) -> Void)?
  private(set) var camera: AVCaptureDevice?
  /// The rotation the preview applies (degrees, from its RotationCoordinator), so the skeleton
  /// can be turned the same way. Written on the main thread, read on the capture queue.
  private let angleLock = NSLock()
  private var _previewAngle: Double = 90
  private var _screenTurns = 0
  private var _previewSeen = ""
  private var _captureAngle: Double?
  /// CameraPicture.captureAngle: the turn that stands this camera's frames level.
  var captureAngle: Double? {
    get { angleLock.withLock { _captureAngle } }
    set { angleLock.withLock { _captureAngle = newValue } }
  }
  /// The preview's rotation as last applied (CameraPicture.seen), for the debug line.
  var previewSeen: String {
    get { angleLock.withLock { _previewSeen } }
    set { angleLock.withLock { _previewSeen = newValue } }
  }
  var previewAngle: Double {
    get { angleLock.withLock { _previewAngle } }
    set { angleLock.withLock { _previewAngle = newValue } }
  }
  /// How far the app's screen is turned from portrait, in this file's quarter turns: the
  /// preview's angle is measured against the turned screen. Landscape right (the phone's left
  /// edge down, gravity x -1) is 1, checked on an iPhone 17 Pro Max.
  var screenTurns: Int {
    get { angleLock.withLock { _screenTurns } }
    set { angleLock.withLock { _screenTurns = newValue } }
  }
  private var lastSeenAt: Double?
  private var debug: String?

  private let queue = DispatchQueue(label: "coach.pose")
  private let motion = CMMotionManager()
  private var configured = false

  // MARK: Engines

  /// Which engine feeds rep counting and the coach, and whether the others run beside it on the
  /// same frames (compare). Set on the main thread, read on the capture queue.
  struct Choice: Equatable {
    var primary: PoseEngineKind
    var compare: Bool
    /// The engines picked to compare (the menu's list).
    var set = PoseEngineKind.savedCompare

    /// What compare runs beside the primary.
    var compared: [PoseEngineKind] { PoseEngineKind.available.filter(set.contains) }
  }
  private var _choice = Choice(primary: PoseEngineKind.saved, compare: false)
  var choice: Choice {
    get { angleLock.withLock { _choice } }
    set { angleLock.withLock { _choice = newValue } }
  }
  private var _showGhost = false
  var showGhost: Bool {
    get { angleLock.withLock { _showGhost } }
    set { angleLock.withLock { _showGhost = newValue } }
  }
  /// Called from any queue with each compared frame's skeletons (empty when comparing stops).
  var onCompare: (([EngineView]) -> Void)?
  /// Called on the capture queue when compare turns itself off (the phone got too hot).
  var onCompareStopped: (() -> Void)?

  /// An engine running beside the primary on its own queue, so a slow one doesn't hold up the
  /// others' timing.
  private final class Rival: @unchecked Sendable {
    let engine: PoseEngine
    let queue: DispatchQueue
    private let lock = NSLock()
    private var _busy = false
    var busy: Bool {
      get { lock.withLock { _busy } }
      set { lock.withLock { _busy = newValue } }
    }
    init(_ engine: PoseEngine) {
      self.engine = engine
      queue = DispatchQueue(label: "coach.pose.\(engine.kind.rawValue)", qos: .userInitiated)
    }
  }

  // Capture queue only.
  private var engine: PoseEngine = VisionPoseEngine()
  private var rivals: [Rival] = []
  /// Every engine loaded so far, the primary's too, by kind: each is loaded once.
  private lazy var pool: [PoseEngineKind: Rival] = [engine.kind: Rival(engine)]
  private var loading: Set<PoseEngineKind> = []
  private var failed: Set<PoseEngineKind> = []
  private let loader = DispatchQueue(label: "coach.pose.load", qos: .userInitiated)
  private var frameID = 0
  private let meters = EngineMeters()
  private let comparison = PoseComparison()
  private var statsAt = 0.0
  private let statsEvery = 5.0
  private var compareAt = 0.0
  /// The rep counter and each rep's numbers (RepMath.swift).
  private var reps = RepPipeline()
  private var frames: [PoseMeasures] = []
  private var looked = 0
  private var lastFrame = 0.0
  private var windowStart = 0.0
  /// A finished movement is mentioned for this long after it stops.
  private let lastSetFor = 300.0

  func start(_ position: AVCaptureDevice.Position) async -> Bool {
    await withCheckedContinuation { done in
      queue.async {
        guard self.configure(position) else { return done.resume(returning: false) }
        self.reps = RepPipeline()
        self.reps.ghosts = GhostBook.shared.all
        self.frames = []
        self.looked = 0
        self.lastSeenAt = nil
        self.windowStart = CACurrentMediaTime()
        self.statsAt = self.windowStart
        self.compareAt = self.windowStart
        _ = self.meters.report(primary: self.engine.kind, comparing: false, camera: "")
        self.log("pose.engine", self.engine.kind.rawValue, json(["engine": self.engine.kind.rawValue, "event": "start", "camera": position == .back ? "back" : "front"]))
        if self.motion.isDeviceMotionAvailable {
          self.motion.deviceMotionUpdateInterval = 1.0 / 15
          self.motion.startDeviceMotionUpdates()
        }
        self.session.startRunning()
        done.resume(returning: true)
      }
    }
  }

  func stop() {
    queue.async {
      self.session.stopRunning()
      CameraFrames.shared.clear()
      self.motion.stopDeviceMotionUpdates()
      // The set under way when the camera stops still counts.
      if let set = self.reps.flush(at: CACurrentMediaTime()) { self.finished(set) }
    }
  }

  /// A set of reps ended: its best rep may be the new ghost, and its rows go to the server.
  private func finished(_ set: RepPipeline.FinishedReps) {
    if GhostBook.shared.consider(set) != nil { reps.ghosts = GhostBook.shared.all }
    let id = UUID().uuidString
    onReps?(RepRows.args(set, clientSetId: id, engine: engine.kind.rawValue), "\(set.signal) ×\(set.reps.count) \(id.prefix(8))")
    let rows = set.reps.map { r in
      [
        "i": r.index, "depth": (r.depth * 100).rounded() / 100, "ecc": (r.eccentricSec * 100).rounded() / 100,
        "con": (r.concentricSec * 100).rounded() / 100, "v": (r.meanConcentricVelocity * 100).rounded() / 100,
        "agree": r.engineAgreement.map { ($0 * 100).rounded() / 100 } as Any, "doubts": r.doubts,
      ] as [String: Any]
    }
    log("reps.set", "\(set.signal) ×\(set.reps.count)", json(["signal": set.signal, "clientSetId": id, "engine": engine.kind.rawValue, "reps": rows]))
  }

  /// The widest camera on that side: the ultra wide on the back; on the front, the one camera
  /// zoomed all the way out. A whole body fits closer to the phone that way.
  private static func widest(_ position: AVCaptureDevice.Position) -> AVCaptureDevice? {
    let types: [AVCaptureDevice.DeviceType] = position == .back ? [.builtInUltraWideCamera, .builtInWideAngleCamera] : [.builtInWideAngleCamera]
    return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: position).devices.first
  }

  /// The format with the widest view that's still about 720p (bigger costs Vision time and no
  /// more of the body), then zoomed out as far as it goes.
  private static func widen(_ camera: AVCaptureDevice) {
    let fits = camera.formats.filter { f in
      let d = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
      let long = max(d.width, d.height)
      return long >= 1280 && long <= 1920 && f.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= 30 }
    }
    guard let best = fits.max(by: { a, b in
      a.videoFieldOfView != b.videoFieldOfView
        ? a.videoFieldOfView < b.videoFieldOfView
        : CMVideoFormatDescriptionGetDimensions(a.formatDescription).width > CMVideoFormatDescriptionGetDimensions(b.formatDescription).width
    }) else { return }
    guard (try? camera.lockForConfiguration()) != nil else { return }
    camera.activeFormat = best
    camera.videoZoomFactor = max(camera.minAvailableVideoZoomFactor, 1.0 * camera.minAvailableVideoZoomFactor)
    camera.unlockForConfiguration()
  }

  private var output: AVCaptureVideoDataOutput?

  private func configure(_ position: AVCaptureDevice.Position) -> Bool {
    if configured, camera?.position == position { return true }
    guard let camera = Self.widest(position), let input = try? AVCaptureDeviceInput(device: camera) else { return false }
    // Video only: leave the microphone's audio setup to the coach (Voice.swift).
    session.automaticallyConfiguresApplicationAudioSession = false
    session.beginConfiguration()
    for old in session.inputs { session.removeInput(old) }
    // The camera's own format (widen) rather than a preset.
    session.sessionPreset = .inputPriority
    let output = self.output ?? AVCaptureVideoDataOutput()
    output.alwaysDiscardsLateVideoFrames = true
    output.setSampleBufferDelegate(self, queue: queue)
    guard session.canAddInput(input), self.output != nil || session.canAddOutput(output) else {
      session.commitConfiguration()
      return false
    }
    session.addInput(input)
    if self.output == nil { session.addOutput(output) }
    self.output = output
    session.commitConfiguration()
    Self.widen(camera)
    // Portrait and unmirrored, so Vision's left is the person's left, and the picture's x runs
    // opposite to the phone's x (what `sample` assumes when it works out which way is up). Set
    // after the configuration is committed; `sample` checks each frame's shape anyway.
    if let c = output.connection(with: .video) {
      if c.isVideoRotationAngleSupported(90) { c.videoRotationAngle = 90 }
      if c.isVideoMirroringSupported {
        c.automaticallyAdjustsVideoMirroring = false
        c.isVideoMirrored = false
      }
    }
    self.camera = camera
    configured = true
    return true
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    let t = CACurrentMediaTime()
    guard t - lastFrame >= 1.0 / 30, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    lastFrame = t
    // What each frame really is, from the connection: the rotation asked for at setup didn't take
    // on an iPhone 17 Pro Max, so `sample` also checks each frame's shape.
    sample(pixels, mirrored: connection.isVideoMirrored, at: t)
    if t - windowStart >= 1 { emit(at: t) }
  }

  private func sample(_ pixels: CVPixelBuffer, mirrored: Bool, at t: Double) {
    // Which way is up in the picture, from gravity, so a phone propped sideways or tilted still
    // knows "leaning" and "above". Up in the phone's frame is minus gravity; the picture's x is
    // the phone's minus x (front camera, unmirrored), its y the phone's y.
    let g = motion.deviceMotion?.gravity
    // The back camera faces the other way, so its picture's x runs with the phone's x.
    let front = camera?.position != .back
    let upInBuffer = g.map { Vec2(x: front ? $0.x : -$0.x, y: -$0.y) } ?? Vec2(x: 0, y: 1)
    // Stand the picture upright for Vision, which finds people best that way.
    let turns = PoseMath.uprightTurns(for: upInBuffer)
    // A frame still in the front sensor's own landscape shape (the portrait rotation didn't take)
    // needs a quarter turn counterclockwise (three clockwise) first. Checked on an iPhone 17 Pro
    // Max: turned clockwise instead, Vision got the person upside down, and the joints it found
    // sat at the right x but measured from the top.
    let w = Double(CVPixelBufferGetWidth(pixels)), h = Double(CVPixelBufferGetHeight(pixels))
    // The back sensor is mounted the other way round: a quarter turn clockwise.
    let toPortrait = w > h ? (front ? 3 : 1) : 0
    // Checked on an iPhone 17 Pro Max by showing the engines' own frames on screen: this gives an
    // upright picture held portrait and turned either way. (The system's level capture angle
    // doesn't: it was a quarter turn off in every orientation on that phone.)
    let total = (toPortrait + turns) % 4
    let orientation: [CGImagePropertyOrientation] = [.up, .right, .down, .left]
    looked += 1
    debug = String(format: "buf %.0fx%.0f mirrored %d turns %d total %d g %.2f,%.2f,%.2f", w, h, mirrored ? 1 : 0, turns, total, g?.x ?? 9, g?.y ?? 9, g?.z ?? 9)
    // The engines give 0...1 of the upright picture's width and height; make the units square.
    let (width, height) = total % 2 == 1 ? (h, w) : (w, h)
    // The preview turns the raw frame by its angle; the engine saw it turned `total` quarter turns.
    // Turn the joints back by the difference so they sit on the body as the preview shows it,
    // whether the screen stays upright or turns with the phone. (In this file's quarter turns
    // the front camera's preview angle runs the other way: 90° portrait is 3, like toPortrait.)
    let a = Int((previewAngle / 90).rounded()) & 3
    let previewTurns = front ? (4 - a) % 4 : a
    let screen = screenTurns
    // The engines see the picture stood upright, and the live preview shows it upright too (its
    // rotation coordinator keeps it level), so the joints need no turning to sit on the body: only
    // the selfie mirror and the preview's crop, which SkeletonOverlay draws. Checked on an iPhone 17
    // Pro Max by drawing the engines' own frames on screen in every orientation. Turning them back
    // by hand from the preview's angle (`turned`, kept for the debug line) was wrong except in one.
    let turned = ((total - previewTurns - screen) % 4 + 8) % 4
    let back = 0
    // Unmirrored, so x and "left" are the person's own: the engines name sides by how the body
    // looks, and in a mirrored picture their left arm looks like a right one.
    let geometry = FrameGeometry(width: width, height: height, mirrored: mirrored, back: back, mirroredPreview: front)

    applyChoice()
    frameID += 1
    let id = frameID
    // Comparing: the same frame to every engine, each on its own queue. Only when all of them are
    // free, so frames are dropped rather than queued and every compared frame has all of them.
    let comparing = !rivals.isEmpty && rivals.allSatisfy { !$0.busy }
    if comparing {
      comparison.begin(id, geometry, t: t, up: upInBuffer.turnedClockwise(turns), primary: engine.kind)
      for r in rivals {
        r.busy = true
        r.queue.async { [weak self] in
          guard let self else { return }
          let result = self.run(r.engine, pixels, orientation[total], at: t)
          r.busy = false
          if let views = self.comparison.add(id, result) { self.onCompare?(views) }
        }
      }
    }
    // The primary engine alone feeds the overlay, rep counting and the coach.
    let result = run(engine, pixels, orientation[total], at: t)
    // Kept on the phone for a minute and a half, with the skeleton the engine found drawn on;
    // sent only if the user allows a look (CameraLook).
    CameraFrames.shared.offer(pixels, orientation: orientation[total], at: t, joints: result.good)
    backCurve.offer(
      pixels, orientation: orientation[total], joints: result.good, width: width, height: height, up: upInBuffer.turnedClockwise(turns),
      mirrored: mirrored, back: back, mirroredPreview: front, body3D: (engine as? Vision3DPoseEngine)?.body3D?.joints, at: t)
    if comparing, let views = comparison.add(id, result) { onCompare?(views) }
    let joints = geometry.joints(result.good)
    for (name, j) in [("nose", Joint.nose), ("lw", .leftWrist), ("rw", .rightWrist), ("lh", .leftHip), ("rh", .rightHip)] {
      if let p = joints[j] { debug! += String(format: " %@ (%.2f,%.2f)", name, p.x / width, p.y / height) }
    }
    debug! += " n=\(joints.count) preview \(Int(previewAngle)) screen \(screen) back \(back) was \(turned) \(previewSeen) cap \(captureAngle.map { Int($0) } ?? -1)"
    guard joints.count >= 4 else {
      onFrame?(nil)
      onMotion?(false, false, false, t)
      onGhost?(nil)
      return
    }
    lastSeenAt = t
    onFrame?(Skeleton.onScreen(joints, width: width, height: height, turns: back, mirroredPreview: front))
    let up = upInBuffer.turnedClockwise(turns)
    let m = PoseMath.measure(PoseFrame(joints: joints, up: up))
    frames.append(m)
    for a in comparison.takeAgreements() { reps.addAgreement(a) }
    let frame = RepFrame(t: t, measures: m, joints: joints, up: up)
    if let set = reps.add(frame) { finished(set) }
    onMotion?(true, reps.midRep, reps.still, t)
    onGhost?(showGhost ? ghost(frame, geometry) : nil)
  }

  /// The best rep of the movement under way, laid on the body: from where the hips were when this
  /// rep left the top, as far into the ghost as the rep is. Between reps, its first frame on the
  /// body as it stands.
  private func ghost(_ f: RepFrame, _ g: FrameGeometry) -> Skeleton? {
    guard let lead = reps.lead, let ghost = reps.ghosts[lead] else { return nil }
    let base = reps.repStart ?? f
    guard let anchor = GhostRep.anchor(base), let torso = RepMath.torso(base) else { return nil }
    let j = ghost.joints(at: f.t - base.t, anchor: anchor, torso: torso, liveFacing: GhostRep.facing(base.joints))
    return j.count >= 4 ? Skeleton.onScreen(j, width: g.width, height: g.height, turns: g.back, mirroredPreview: g.mirroredPreview) : nil
  }

  /// One engine on one frame, timed and counted.
  private func run(_ e: PoseEngine, _ pixels: CVPixelBuffer, _ o: CGImagePropertyOrientation, at t: Double) -> EngineResult {
    let start = CACurrentMediaTime()
    let found = e.joints(in: pixels, orientation: o, at: t) ?? [:]
    let r = EngineResult(
      kind: e.kind, ms: (CACurrentMediaTime() - start) * 1000, good: PoseKeypoints.confident(found, min: e.minConfidence), body3D: e.body3D)
    meters.add(r)
    return r
  }

  /// Brings the engines in line with the picker. Capture queue. An engine not loaded yet is
  /// loaded in the background (YOLO and RTMPose take most of a second) while frames go on with
  /// the engines already there; once loaded, it's kept for as long as the capture is.
  private func applyChoice() {
    var c = choice
    if c.primary != engine.kind {
      if let r = pool[c.primary] {
        // Not while it's finishing a frame on its own queue as a rival.
        if !r.busy { engine = r.engine }
      } else if failed.contains(c.primary) {
        if engine.kind != .vision, let v = pool[.vision] { engine = v.engine }
      } else {
        load(c.primary)
      }
    }
    if c.compare, ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue {
      c.compare = false
      choice.compare = false
      log("pose.compare", "stopped: thermal serious", json(["event": "stopped", "thermal": "serious"]))
      onCompareStopped?()
    }
    let picked = c.compare ? c.compared.filter { $0 != engine.kind && !failed.contains($0) } : []
    for k in picked where pool[k] == nil { load(k) }
    let wanted = picked.compactMap { pool[$0] }
    guard rivals.map(\.engine.kind) != wanted.map(\.engine.kind) else { return }
    // One busy on its queue finishes its frame there.
    rivals = wanted
    if rivals.isEmpty {
      onCompare?([])
    } else {
      comparison.reset([engine.kind] + rivals.map(\.engine.kind))
      compareAt = CACurrentMediaTime()
      log("pose.compare", "started", json(["event": "started", "primary": engine.kind.rawValue, "engines": ([engine] + rivals.map(\.engine)).map(\.kind.rawValue)]))
    }
  }

  /// Loads an engine on the loading queue and adds it to the pool on the capture queue.
  private func load(_ k: PoseEngineKind) {
    guard !loading.contains(k), !failed.contains(k) else { return }
    loading.insert(k)
    loader.async { [weak self] in
      let start = CACurrentMediaTime()
      let made = Result { try k.make() }
      let ms = Int((CACurrentMediaTime() - start) * 1000)
      guard let self else { return }
      self.queue.async {
        self.loading.remove(k)
        switch made {
        case .success(let e):
          self.pool[k] = Rival(e)
          self.log("pose.engine", k.rawValue, json(["engine": k.rawValue, "event": "loaded", "loadMs": ms]))
        case .failure(let error):
          self.failed.insert(k)
          self.log("pose.engine", "\(k.rawValue) failed", json(["engine": k.rawValue, "event": "failed", "error": "\(error)"]))
        }
      }
    }
  }

  private func log(_ kind: String, _ text: String, _ detail: String) {
    Task { @MainActor in AudioLog.shared.note(kind, text, detail: detail) }
  }

  private func report(at t: Double) {
    if !rivals.isEmpty, t - compareAt >= 1 {
      compareAt = t
      if let (text, detail) = comparison.flush() { log("pose.compare", text, detail) }
    }
    guard t - statsAt >= statsEvery else { return }
    statsAt = t
    let camera = camera?.position == .back ? "back" : "front"
    for (k, ms, detail) in meters.report(primary: engine.kind, comparing: !rivals.isEmpty, camera: camera) {
      Task { @MainActor in AudioLog.shared.note("pose.stats", k.rawValue, ms: (ms * 10).rounded() / 10, detail: detail) }
    }
  }

  private func emit(at t: Double) {
    report(at: t)
    let last = reps.tracker.lastSet.flatMap { s in
      t - s.endedAt < lastSetFor ? (signal: s.signal, count: s.count, secondsAgo: t - s.endedAt) : nil
    }
    // Seen when any frame this second found them: a person lying low is found only now and then,
    // and the measures are the median of the frames that did.
    let reading = PoseReading(
      seen: !frames.isEmpty,
      secondsSinceSeen: lastSeenAt.map { t - $0 },
      debug: debug,
      measures: PoseMath.median(frames) ?? PoseMeasures(),
      reps: reps.tracker.current(at: t),
      lastSet: last)
    frames = []
    looked = 0
    windowStart = t
    onSecond?(reading)
  }
}

/// Joints found in one frame, 0...1 across the picture as the preview shows it (the phone held
/// upright, unmirrored, y up), and that picture's width over height.
struct Skeleton: Equatable {
  /// The lines drawn between joints, on the screen and on the pictures kept for a look.
  static let bones: [(Joint, Joint)] = [
    (.leftShoulder, .rightShoulder), (.leftShoulder, .leftElbow), (.leftElbow, .leftWrist),
    (.rightShoulder, .rightElbow), (.rightElbow, .rightWrist), (.leftShoulder, .leftHip),
    (.rightShoulder, .rightHip), (.leftHip, .rightHip), (.leftHip, .leftKnee), (.leftKnee, .leftAnkle),
    (.rightHip, .rightKnee), (.rightKnee, .rightAnkle), (.neck, .nose),
  ]

  var points: [Joint: CGPoint]
  var aspect: Double
  /// The front camera's preview is mirrored like a selfie; the back camera's isn't.
  var mirroredPreview = true

  /// Vision found the joints in the picture stood upright by gravity (`turns` quarter turns
  /// clockwise from the phone's own upright). The preview doesn't turn with gravity: the screen
  /// stays portrait, so with the phone on its side the person lies sideways in it. Turn the
  /// joints back the same `turns` so they sit on the body in the preview.
  static func onScreen(_ joints: [Joint: Vec2], width: Double, height: Double, turns: Int, mirroredPreview: Bool) -> Skeleton {
    let odd = turns % 2 == 1
    let (sw, sh) = odd ? (height, width) : (width, height)
    let points = joints.mapValues { p -> CGPoint in
      var d = Vec2(x: p.x - width / 2, y: p.y - height / 2)
      for _ in 0..<(turns % 4) { d = Vec2(x: -d.y, y: d.x) }  // one quarter turn counterclockwise
      return CGPoint(x: (d.x + sw / 2) / sw, y: (d.y + sh / 2) / sh)
    }
    return Skeleton(points: points, aspect: sw / sh, mirroredPreview: mirroredPreview)
  }
}

// MARK: - The button

/// Next to "Phone on back for planks". Turning it on swaps the conversation for the camera
/// (CameraStage), since the phone is across the room and the chat is too small to read.
struct CameraFormButton: View {
  @ObservedObject var pose: BodyPose

  var body: some View {
    Button { pose.toggle() } label: {
      HStack(spacing: 6) {
        Image(systemName: pose.on ? "video.fill" : "figure.cooldown")
        Text(pose.on ? "Camera on · tap to stop" : "Camera form check")
      }
      .font(.caption.bold())
      .padding(.horizontal, 12).padding(.vertical, 6)
      .background(pose.on ? Color.accent.opacity(0.25) : Color.white.opacity(0.08), in: Capsule())
      .foregroundStyle(pose.on ? Color.accent : .secondary)
    }
    .buttonStyle(.plain)
  }
}

/// The camera filling the screen, the joints it tracks drawn over you, whether it sees you (the
/// coach is told the same), and the coach's latest words big enough to read from across the room.
struct CameraStage: View {
  @ObservedObject var pose: BodyPose
  let coachSaid: String?
  let hearing: String?

  var body: some View {
    ZStack {
      Color.black
      if pose.running, let camera = pose.capture.camera {
        CameraPreview(picture: pose.picture, camera: camera)
        // The best rep, faint, under the live skeleton.
        SkeletonOverlay(skeleton: pose.ghost, picture: pose.picture, color: .white, thin: true).opacity(0.35)
        if pose.compared.isEmpty {
          SkeletonOverlay(skeleton: pose.skeleton, picture: pose.picture)
        } else {
          ForEach(pose.compared) { SkeletonOverlay(skeleton: $0.skeleton, picture: pose.picture, color: $0.kind.color, thin: true) }
        }
        if pose.backCurve { BackCurveOverlay(shown: pose.backShown, picture: pose.picture) }
      }
      VStack(spacing: 0) {
        HStack {
          Label(label, systemImage: pose.status == .seeing ? "eye.fill" : "eye.slash")
            .font(.headline)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(color.opacity(0.85), in: Capsule())
            .foregroundStyle(.black)
          Spacer()
          PoseEngineMenu(pose: pose)
          // The coach can switch too ("use the back camera"); both go through pose:setWish.
          Button {
            let other = pose.position == .front ? "back" : "front"
            Task { try? await Backend.client.run("pose:setWish", with: ["on": true, "camera": other]) }
          } label: {
            Image(systemName: "arrow.triangle.2.circlepath.camera.fill")
              .font(.title3)
              .padding(10)
              .background(.black.opacity(0.5), in: Circle())
              .foregroundStyle(.white)
          }
          .accessibilityLabel("Switch camera")
        }
        .padding(12)
        if !pose.compared.isEmpty { CompareLegend(views: pose.compared, primary: pose.engine) }
        Spacer()
        VStack(alignment: .leading, spacing: 8) {
          if let hearing, !hearing.isEmpty {
            Text(hearing).font(.title3).italic().foregroundStyle(.white.opacity(0.8))
          }
          if let coachSaid {
            Text(coachSaid).font(.title2.weight(.semibold)).foregroundStyle(.white).lineLimit(5)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .top, endPoint: .bottom))
      }
    }
    .clipped()
  }

  private var label: String {
    switch pose.status {
    case .seeing: return pose.reps > 0 ? "I see you · \(pose.reps) reps" : "I see you"
    case .looking:
      if let lost = pose.lostFor { return "Lost you \(Int(lost))s ago" }
      return "Step back so I see all of you"
    case .starting: return "Starting the camera…"
    case .denied: return "Camera is off for Coach in Settings"
    case .noCamera: return "No camera on this device"
    case .off: return ""
    }
  }

  private var color: Color {
    switch pose.status {
    case .seeing: return .green
    case .looking, .starting: return .yellow
    default: return .red
    }
  }
}

/// The debug choice of pose engine, beside the camera switch: which one counts reps and talks to
/// the coach, and whether the others run beside it to compare.
private struct PoseEngineMenu: View {
  @ObservedObject var pose: BodyPose

  var body: some View {
    Menu {
      Picker("Pose engine", selection: $pose.engine) {
        ForEach(PoseEngineKind.available) { Text($0.title).tag($0) }
      }
      Toggle("Compare engines", isOn: $pose.comparing)
      Toggle("Ghost of best rep", isOn: $pose.showGhost)
      Toggle("Back curve", isOn: $pose.backCurve)
      Menu("Engines to compare") {
        ForEach(PoseEngineKind.available) { k in
          Toggle(k.title, isOn: Binding(
            get: { pose.compareSet.contains(k) },
            set: { on in if on { pose.compareSet.insert(k) } else { pose.compareSet.remove(k) } }))
        }
      }
    } label: {
      HStack(spacing: 4) {
        Image(systemName: pose.comparing ? "square.stack.3d.up.fill" : "cpu")
        Text(pose.comparing ? "Compare" : pose.engine.short)
      }
      .font(.caption.bold())
      .padding(.horizontal, 10).padding(.vertical, 10)
      .background(.black.opacity(0.5), in: Capsule())
      .foregroundStyle(.white)
    }
    .accessibilityLabel("Pose engine")
  }
}

/// While comparing: each engine's color, ms per frame and joints found on the latest frame.
private struct CompareLegend: View {
  let views: [EngineView]
  let primary: PoseEngineKind

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      ForEach(views) { v in
        HStack(spacing: 6) {
          Circle().fill(v.kind.color).frame(width: 9, height: 9)
          Text(v.kind.short + (v.kind == primary ? " *" : ""))
          Spacer(minLength: 8)
          Text(String(format: "%.0f ms · %d/%d", v.ms, v.joints, coreJoints.count)).monospacedDigit()
        }
      }
    }
    .font(.caption.bold())
    .foregroundStyle(.white)
    .padding(8)
    .frame(width: 190)
    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 8))
    .frame(maxWidth: .infinity, alignment: .trailing)
    .padding(.horizontal, 12)
  }
}

extension PoseEngineKind {
  var short: String {
    switch self {
    case .vision: return "Vision"
    case .yolo: return "YOLO"
    case .mediapipeLite: return "MP lite"
    case .mediapipeFull: return "MP full"
    case .rtmpose: return "RTMPose"
    case .vision3D: return "Vision 3D"
    }
  }

  var color: Color {
    switch self {
    case .vision: return .green
    case .yolo: return .orange
    case .mediapipeLite: return .cyan
    case .mediapipeFull: return .pink
    case .rtmpose: return .yellow
    case .vision3D: return .purple
    }
  }
}

/// The tracked joints as dots and bones over the preview, which is upright, mirrored like a
/// selfie, and fills its frame (cropping the long side).
private struct SkeletonOverlay: View {
  let skeleton: Skeleton?
  let picture: CameraPicture
  var color: Color = .green
  /// Thinner lines, for several skeletons drawn over each other.
  var thin = false

  var body: some View {
    Canvas { ctx, size in
      guard let skeleton else { return }
      let scale = max(size.width / skeleton.aspect, size.height)
      let w = skeleton.aspect * scale, h = scale
      let ox = (size.width - w) / 2, oy = (size.height - h) / 2
      func at(_ j: Joint) -> CGPoint? {
        skeleton.points[j].map { CGPoint(x: ox + (skeleton.mirroredPreview ? 1 - $0.x : $0.x) * w, y: oy + (1 - $0.y) * h) }
      }
      var path = Path()
      for (a, b) in Skeleton.bones {
        if let p = at(a), let q = at(b) { path.move(to: p); path.addLine(to: q) }
      }
      ctx.stroke(path, with: .color(color.opacity(0.9)), style: StrokeStyle(lineWidth: thin ? 2.5 : 4, lineCap: .round))
      for j in Joint.allCases {
        let r = thin ? 3.5 : 5.0
        if let p = at(j) { ctx.fill(Path(ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r)), with: .color(thin ? color : .white)) }
      }
    }
    .allowsHitTesting(false)
  }
}

/// The camera's live picture, mirrored like a selfie, kept level with the floor however the
/// phone is turned (the app's screen stays portrait). One preview layer for as long as the camera
/// runs: CameraStage is rebuilt whenever the screen's layout changes (turning the phone sideways
/// swaps it to a side-by-side layout), and a new preview layer each time made the running
/// session reconfigure, on the main thread, which blanked the picture and froze the app. Now each
/// new CameraPreview just takes the layer over.
@MainActor
final class CameraPicture {
  let layer = AVCaptureVideoPreviewLayer()
  private var coordinator: AVCaptureDevice.RotationCoordinator?
  private var watch: NSKeyValueObservation?
  private var cameraID: String?
  /// The newest view showing the picture; only it holds the layer.
  weak var host: UIView?
  /// The preview's angle and the screen's quarter turns, whenever either may have changed.
  var changed: (Double, Int) -> Void = { _, _ in }

  init(session: AVCaptureSession) {
    // Set while the session isn't running yet (BodyPose.start), so it costs nothing.
    layer.session = session
    layer.videoGravity = .resizeAspectFill
  }

  /// The rotation coordinator for this camera (a new one only when the camera changes).
  func follow(_ camera: AVCaptureDevice) {
    guard camera.uniqueID != cameraID else { return }
    cameraID = camera.uniqueID
    let c = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: layer)
    coordinator = c
    watch = c.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.apply() }
    }
    watchCapture = c.observe(\.videoRotationAngleForHorizonLevelCapture, options: [.new]) { [weak self] _, _ in
      DispatchQueue.main.async { self?.apply() }
    }
  }
  private var watchCapture: NSKeyValueObservation?

  /// How far the camera's frames must turn to stand level, as the system knows it for this camera
  /// and the phone's orientation. Sensors are mounted differently from model to model (an
  /// iPhone 17's front camera gives level landscape frames held upright), so this is asked, not assumed.
  var captureAngle: Double? { coordinator.map { Double($0.videoRotationAngleForHorizonLevelCapture) } }

  /// A point in the raw camera frame (0...1, y up, unmirrored) where it shows in a view of `size`
  /// that the preview layer fills. The layer knows its own rotation, mirroring and crop.
  func shown(_ p: CGPoint, in size: CGSize) -> CGPoint {
    let l = layer.layerPointConverted(fromCaptureDevicePoint: CGPoint(x: p.x, y: 1 - p.y))
    let b = layer.bounds
    guard b.width > 0, b.height > 0 else { return CGPoint(x: p.x * size.width, y: (1 - p.y) * size.height) }
    return CGPoint(x: l.x / b.width * size.width, y: l.y / b.height * size.height)
  }

  /// What the coordinator wants and what the preview's connection has, for the pose debug line.
  private(set) var seen = "coord - conn -"

  /// Levels the picture and reports the angle it shows and the screen's turn, which the
  /// skeletons are turned by. Only the angle the preview's connection really took is reported:
  /// the overlay must turn with the picture as it is, not as the coordinator would have it. The
  /// connection comes once the layer shows a running session, so until then this tries again.
  func apply() {
    guard let a = coordinator?.videoRotationAngleForHorizonLevelPreview else { return }
    guard let c = layer.connection else {
      guard !retrying else { return }
      retrying = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self] in
        self?.retrying = false
        self?.apply()
      }
      return
    }
    if c.isVideoRotationAngleSupported(a), c.videoRotationAngle != a { c.videoRotationAngle = a }
    seen = "coord \(Int(a)) conn \(Int(c.videoRotationAngle)) ok \(c.isVideoRotationAngleSupported(a) ? 1 : 0)"
    let screen: Int
    switch host?.window?.windowScene?.interfaceOrientation {
    case .landscapeRight: screen = 1
    case .landscapeLeft: screen = 3
    case .portraitUpsideDown: screen = 2
    default: screen = 0
    }
    changed(Double(c.videoRotationAngle), screen)
  }
  private var retrying = false
}

private struct CameraPreview: UIViewRepresentable {
  let picture: CameraPicture
  let camera: AVCaptureDevice

  func makeUIView(context: Context) -> PreviewView {
    let v = PreviewView()
    v.picture = picture
    picture.host = v
    picture.follow(camera)
    return v
  }

  func updateUIView(_ uiView: PreviewView, context: Context) {
    picture.follow(camera)  // the other camera: a new rotation coordinator
    uiView.setNeedsLayout()
  }

  final class PreviewView: UIView {
    var picture: CameraPicture?

    // Takes the layer over and sizes it on every layout: a turn of the screen comes as a layout.
    override func layoutSubviews() {
      super.layoutSubviews()
      guard let picture, picture.host === self else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      if picture.layer.superlayer !== layer { layer.addSublayer(picture.layer) }
      picture.layer.frame = bounds
      CATransaction.commit()
      picture.apply()
    }

    override func didMoveToWindow() {
      super.didMoveToWindow()
      setNeedsLayout()
    }
  }
}
