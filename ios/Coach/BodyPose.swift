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
  private var sending = false

  func toggle() { on ? stop() : start() }

  func start() {
    status = .starting
    Task {
      let allowed = await Self.cameraAllowed()
      guard on else { return }
      guard allowed else { status = .denied; return }
      capture.onSecond = { [weak self] r in Task { @MainActor in self?.receive(r) } }
      capture.onFrame = { [weak self] s in Task { @MainActor in if self?.running == true { self?.skeleton = s } } }
      let ok = await capture.start()
      guard on else { capture.stop(); return }
      guard ok else { status = .noCamera; return }
      status = .looking
      // Propped up across the room, nobody touches the screen; keep it (and the camera) on.
      UIApplication.shared.isIdleTimerDisabled = true
    }
  }

  func stop() {
    guard on else { return }
    let wasRunning = running
    capture.stop()
    status = .off
    reps = 0
    lostFor = nil
    skeleton = nil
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
  /// Called on the capture queue about once a second.
  var onSecond: ((PoseReading) -> Void)?
  /// Called on the capture queue for every frame looked at.
  var onFrame: ((Skeleton?) -> Void)?
  private(set) var camera: AVCaptureDevice?
  private var lastSeenAt: Double?
  private var debug: String?

  private let queue = DispatchQueue(label: "coach.pose")
  private let motion = CMMotionManager()
  private let request = VNDetectHumanBodyPoseRequest()
  private var configured = false
  private var tracker = RepTracker()
  private var frames: [PoseMeasures] = []
  private var looked = 0
  private var lastFrame = 0.0
  private var windowStart = 0.0
  /// A finished movement is mentioned for this long after it stops.
  private let lastSetFor = 300.0

  func start() async -> Bool {
    await withCheckedContinuation { done in
      queue.async {
        guard self.configure() else { return done.resume(returning: false) }
        self.tracker = RepTracker()
        self.frames = []
        self.looked = 0
        self.lastSeenAt = nil
        self.windowStart = CACurrentMediaTime()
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
      self.motion.stopDeviceMotionUpdates()
    }
  }

  private func configure() -> Bool {
    if configured { return true }
    guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front),
      let input = try? AVCaptureDeviceInput(device: camera)
    else { return false }
    // Video only: leave the microphone's audio setup to the coach (Voice.swift).
    session.automaticallyConfiguresApplicationAudioSession = false
    session.beginConfiguration()
    // 720p: someone across the room is only a few hundred pixels tall, and VGA loses them.
    session.sessionPreset = session.canSetSessionPreset(.hd1280x720) ? .hd1280x720 : .vga640x480
    let output = AVCaptureVideoDataOutput()
    output.alwaysDiscardsLateVideoFrames = true
    output.setSampleBufferDelegate(self, queue: queue)
    guard session.canAddInput(input), session.canAddOutput(output) else {
      session.commitConfiguration()
      return false
    }
    session.addInput(input)
    session.addOutput(output)
    session.commitConfiguration()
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
    guard t - lastFrame >= 1.0 / 15, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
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
    let upInBuffer = g.map { Vec2(x: $0.x, y: -$0.y) } ?? Vec2(x: 0, y: 1)
    // Stand the picture upright for Vision, which finds people best that way.
    let turns = PoseMath.uprightTurns(for: upInBuffer)
    // A frame still in the front sensor's own landscape shape (the portrait rotation didn't take)
    // needs a quarter turn counterclockwise (three clockwise) first. Checked on an iPhone 17 Pro
    // Max: turned clockwise instead, Vision got the person upside down, and the joints it found
    // sat at the right x but measured from the top.
    let w = Double(CVPixelBufferGetWidth(pixels)), h = Double(CVPixelBufferGetHeight(pixels))
    let toPortrait = w > h ? 3 : 0
    let total = (toPortrait + turns) % 4
    let orientation: [CGImagePropertyOrientation] = [.up, .right, .down, .left]
    let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation[total])
    looked += 1
    debug = String(format: "buf %.0fx%.0f mirrored %d turns %d total %d g %.2f,%.2f,%.2f", w, h, mirrored ? 1 : 0, turns, total, g?.x ?? 9, g?.y ?? 9, g?.z ?? 9)
    guard (try? handler.perform([request])) != nil,
      let body = (request.results ?? []).max(by: { visible($0) < visible($1) }),
      let points = try? body.recognizedPoints(.all)
    else { onFrame?(nil); return }
    // Vision gives 0...1 of the upright picture's width and height; make the units square.
    let (width, height) = total % 2 == 1 ? (h, w) : (w, h)
    // Unmirrored, so x and "left" are the person's own: Vision names sides by how the body looks,
    // and in a mirrored picture their left arm looks like a right one.
    var joints: [Joint: Vec2] = [:]
    for j in Joint.allCases {
      if let p = points[j.vision], p.confidence > 0.3 {
        let x = mirrored ? 1 - Double(p.location.x) : Double(p.location.x)
        joints[mirrored ? j.otherSide : j] = Vec2(x: x * width, y: Double(p.location.y) * height)
      }
    }
    for (name, j) in [("nose", Joint.nose), ("lw", .leftWrist), ("rw", .rightWrist), ("lh", .leftHip), ("rh", .rightHip)] {
      if let p = joints[j] { debug! += String(format: " %@ (%.2f,%.2f)", name, p.x / width, p.y / height) }
    }
    debug! += " n=\(joints.count)"
    guard joints.count >= 4 else { onFrame?(nil); return }
    lastSeenAt = t
    onFrame?(Skeleton(points: joints.mapValues { CGPoint(x: $0.x / width, y: $0.y / height) }, aspect: width / height))
    let m = PoseMath.measure(PoseFrame(joints: joints, up: upInBuffer.turnedClockwise(turns)))
    frames.append(m)
    tracker.update(m, at: t)
  }

  private func visible(_ o: VNHumanBodyPoseObservation) -> Int {
    ((try? o.recognizedPoints(.all)) ?? [:]).values.filter { $0.confidence > 0.3 }.count
  }

  private func emit(at t: Double) {
    let last = tracker.lastSet.flatMap { s in
      t - s.endedAt < lastSetFor ? (signal: s.signal, count: s.count, secondsAgo: t - s.endedAt) : nil
    }
    // Seen when any frame this second found them: a person lying low is found only now and then,
    // and the measures are the median of the frames that did.
    let reading = PoseReading(
      seen: !frames.isEmpty,
      secondsSinceSeen: lastSeenAt.map { t - $0 },
      debug: debug,
      measures: PoseMath.median(frames) ?? PoseMeasures(),
      reps: tracker.current(at: t),
      lastSet: last)
    frames = []
    looked = 0
    windowStart = t
    onSecond?(reading)
  }
}

extension Joint {
  var vision: VNHumanBodyPoseObservation.JointName {
    switch self {
    case .nose: return .nose
    case .neck: return .neck
    case .root: return .root
    case .leftShoulder: return .leftShoulder
    case .rightShoulder: return .rightShoulder
    case .leftElbow: return .leftElbow
    case .rightElbow: return .rightElbow
    case .leftWrist: return .leftWrist
    case .rightWrist: return .rightWrist
    case .leftHip: return .leftHip
    case .rightHip: return .rightHip
    case .leftKnee: return .leftKnee
    case .rightKnee: return .rightKnee
    case .leftAnkle: return .leftAnkle
    case .rightAnkle: return .rightAnkle
    }
  }
}

/// Joints found in one frame, 0...1 across the upright, unmirrored picture (y up), and that
/// picture's width over height.
struct Skeleton: Equatable {
  var points: [Joint: CGPoint]
  var aspect: Double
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
    .onDisappear { pose.stop() }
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
        CameraPreview(session: pose.capture.session, camera: camera)
        SkeletonOverlay(skeleton: pose.skeleton)
      }
      VStack(spacing: 0) {
        HStack {
          Label(label, systemImage: pose.status == .seeing ? "eye.fill" : "eye.slash")
            .font(.headline)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(color.opacity(0.85), in: Capsule())
            .foregroundStyle(.black)
          Spacer()
        }
        .padding(12)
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

/// The tracked joints as dots and bones over the preview, which is upright, mirrored like a
/// selfie, and fills its frame (cropping the long side).
private struct SkeletonOverlay: View {
  let skeleton: Skeleton?
  private static let bones: [(Joint, Joint)] = [
    (.leftShoulder, .rightShoulder), (.leftShoulder, .leftElbow), (.leftElbow, .leftWrist),
    (.rightShoulder, .rightElbow), (.rightElbow, .rightWrist), (.leftShoulder, .leftHip),
    (.rightShoulder, .rightHip), (.leftHip, .rightHip), (.leftHip, .leftKnee), (.leftKnee, .leftAnkle),
    (.rightHip, .rightKnee), (.rightKnee, .rightAnkle), (.neck, .nose),
  ]

  var body: some View {
    Canvas { ctx, size in
      guard let skeleton else { return }
      let scale = max(size.width / skeleton.aspect, size.height)
      let w = skeleton.aspect * scale, h = scale
      let ox = (size.width - w) / 2, oy = (size.height - h) / 2
      func at(_ j: Joint) -> CGPoint? {
        skeleton.points[j].map { CGPoint(x: ox + (1 - $0.x) * w, y: oy + (1 - $0.y) * h) }
      }
      var path = Path()
      for (a, b) in Self.bones {
        if let p = at(a), let q = at(b) { path.move(to: p); path.addLine(to: q) }
      }
      ctx.stroke(path, with: .color(.green.opacity(0.9)), style: StrokeStyle(lineWidth: 4, lineCap: .round))
      for j in Joint.allCases {
        if let p = at(j) { ctx.fill(Path(ellipseIn: CGRect(x: p.x - 5, y: p.y - 5, width: 10, height: 10)), with: .color(.white)) }
      }
    }
    .allowsHitTesting(false)
  }
}

/// The camera's live picture, mirrored like a selfie, kept level with the floor however the
/// phone is turned (the app's screen stays portrait).
private struct CameraPreview: UIViewRepresentable {
  let session: AVCaptureSession
  let camera: AVCaptureDevice

  func makeUIView(context: Context) -> PreviewView {
    let v = PreviewView()
    v.preview.session = session
    v.preview.videoGravity = .resizeAspectFill
    v.follow(camera)
    return v
  }

  func updateUIView(_ uiView: PreviewView, context: Context) {}

  final class PreviewView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    private var coordinator: AVCaptureDevice.RotationCoordinator?
    private var watch: NSKeyValueObservation?

    func follow(_ camera: AVCaptureDevice) {
      let c = AVCaptureDevice.RotationCoordinator(device: camera, previewLayer: preview)
      coordinator = c
      watch = c.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] c, _ in
        let angle = c.videoRotationAngleForHorizonLevelPreview
        DispatchQueue.main.async { self?.rotate(angle) }
      }
    }

    // The preview's connection exists only once the layer has a session running, so the angle is
    // applied again on layout, not just when it changes.
    override func layoutSubviews() {
      super.layoutSubviews()
      if let a = coordinator?.videoRotationAngleForHorizonLevelPreview { rotate(a) }
    }

    private func rotate(_ angle: CGFloat) {
      guard let c = preview.connection, c.isVideoRotationAngleSupported(angle), c.videoRotationAngle != angle else { return }
      c.videoRotationAngle = angle
    }
  }
}
