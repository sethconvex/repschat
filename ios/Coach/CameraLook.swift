import ConvexMobile
import CoreImage
import Foundation
import SwiftUI

/// The last 90 seconds of small camera pictures, two a second, kept only in memory while the
/// camera runs (PoseCapture adds them). Nothing leaves the phone unless the user allows a look
/// (CameraLook). 90 seconds so a minute is still there after the user takes a moment to answer.
final class CameraFrames: @unchecked Sendable {
  static let shared = CameraFrames()

  struct Frame {
    let at: Date
    let jpeg: Data
  }

  private let lock = NSLock()
  private var frames: [Frame] = []
  private var lastAdded = 0.0
  private let context = CIContext()
  private static let keep: TimeInterval = 90
  private static let every: Double = 0.5
  private static let longSide: CGFloat = 512

  /// Called for each camera frame, stood upright the way the pose engines see it, with the joints
  /// the engine found (fractions of that upright picture, from its bottom left) drawn on, so the
  /// look sees what the measurements were taken from.
  func offer(_ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, at t: Double, joints: [Joint: FoundJoint] = [:]) {
    guard t - lastAdded >= Self.every else { return }
    lastAdded = t
    let image = CIImage(cvPixelBuffer: pixels).oriented(orientation)
    let scale = min(1, Self.longSide / max(image.extent.width, image.extent.height))
    let small = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let jpeg = context.jpegRepresentation(of: Self.withSkeleton(small, joints, context), colorSpace: space, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.6])
    else { return }
    let now = Date()
    lock.lock()
    frames.append(Frame(at: now, jpeg: jpeg))
    frames.removeAll { now.timeIntervalSince($0.at) > Self.keep }
    lock.unlock()
  }

  /// The picture with the skeleton's bones and joints drawn over it, as the camera screen shows them.
  private static func withSkeleton(_ image: CIImage, _ joints: [Joint: FoundJoint], _ context: CIContext) -> CIImage {
    guard joints.count >= 4, let cg = context.createCGImage(image, from: image.extent) else { return image }
    let w = cg.width, h = cg.height
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return image }
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    func at(_ j: Joint) -> CGPoint? { joints[j].map { CGPoint(x: $0.x * Double(w), y: $0.y * Double(h)) } }
    ctx.setStrokeColor(CGColor(red: 0.3, green: 0.85, blue: 0.3, alpha: 0.9))
    ctx.setLineWidth(max(2, Double(w) / 200))
    ctx.setLineCap(.round)
    for (a, b) in Skeleton.bones {
      if let p = at(a), let q = at(b) { ctx.move(to: p); ctx.addLine(to: q) }
    }
    ctx.strokePath()
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.95))
    let r = max(2.5, Double(w) / 150)
    for j in Joint.allCases { if let p = at(j) { ctx.fillEllipse(in: CGRect(x: p.x - r, y: p.y - r, width: 2 * r, height: 2 * r)) } }
    guard let out = ctx.makeImage() else { return image }
    return CIImage(cgImage: out)
  }

  /// The camera stopped: forget every picture.
  func clear() {
    lock.lock()
    frames = []
    lastAdded = 0
    lock.unlock()
  }

  var isEmpty: Bool {
    lock.lock()
    defer { lock.unlock() }
    return frames.isEmpty
  }

  /// Up to `count` pictures taken between `from` and `to`, evenly spread.
  func pick(from: Date, to: Date, count: Int) -> [Frame] {
    lock.lock()
    let inRange = frames.filter { $0.at >= from && $0.at <= to }
    lock.unlock()
    if count == 1 {
      // The middle of the stretch: the moment asked for.
      let mid = from.addingTimeInterval(to.timeIntervalSince(from) / 2)
      return inRange.min { abs($0.at.timeIntervalSince(mid)) < abs($1.at.timeIntervalSince(mid)) }.map { [$0] } ?? []
    }
    guard inRange.count > count, count > 1 else { return Array(inRange.suffix(max(count, 0))) }
    return (0..<count).map { i in inRange[Int((Double(i) * Double(inRange.count - 1) / Double(count - 1)).rounded())] }
  }
}

/// The coach asking to look at camera pictures (convex/camera.ts). The phone asks the user,
/// sends nothing unless they say yes or tap Allow, and then uploads only the seconds asked for.
@MainActor
final class CameraLook: ObservableObject {
  static let shared = CameraLook()

  struct Ask: Identifiable, Equatable {
    let id: String
    let from: Date
    let to: Date
    let question: String
    let expiresAt: Date
    var seconds: Int { max(1, Int(to.timeIntervalSince(from).rounded())) }
  }

  @Published private(set) var asking: Ask?
  @Published private(set) var sending = false
  private var task: Task<Void, Never>?
  private static let maxPictures = 1

  /// Watch for the coach's requests. Call after sign-in; safe to call again.
  func start() {
    guard task == nil else { return }
    task = Task { [weak self] in
      struct Input: Decodable { let secondsAgo: Double?; let atMs: Double?; let question: String? }
      struct Req: Decodable { let _id: String; let kind: String; let at: Double; let expiresAt: Double; let input: Input? }
      var seen = Set<String>()
      for await reqs in Backend.client.live("device:pending", as: [Req].self) {
        guard let self, let reqs else { continue }
        // Answered, refused or timed out: stop asking.
        if let a = self.asking, !reqs.contains(where: { $0._id == a.id }) { self.asking = nil }
        for r in reqs where r.kind == "lookAtCamera" && !seen.contains(r._id) {
          seen.insert(r._id)
          if CameraFrames.shared.isEmpty {
            self.respond(r._id, "The camera is off, so there are no pictures. Ask them to turn it on and try again.")
            continue
          }
          let at = Date(timeIntervalSince1970: r.at / 1000)
          // One picture per look: the one nearest the moment asked for, within a second either side.
          // The server sets atMs from when the user spoke (convex/device.ts), not when the coach asked.
          let moment = r.input?.atMs.map { Date(timeIntervalSince1970: $0 / 1000) } ?? at.addingTimeInterval(-min(60, max(0, r.input?.secondsAgo ?? 0)))
          let from = moment.addingTimeInterval(-1), to = moment.addingTimeInterval(1)
          self.asking = Ask(id: r._id, from: min(from, to), to: max(from, to), question: r.input?.question ?? "", expiresAt: Date(timeIntervalSince1970: r.expiresAt / 1000))
          AudioLog.shared.note("look.asked", r.input?.question)
        }
      }
      self?.task = nil
    }
  }

  func stop() {
    task?.cancel()
    task = nil
    asking = nil
  }

  /// Whether these words answer the open ask: true for yes (allowed), false for no, nil if they
  /// aren't an answer and should go to the coach as usual.
  /// Only a whole answer counts ("yes", "sure, go ahead"), never a yes inside other words
  /// ("ok what's next" goes to the coach, and the ask waits for a real answer).
  func answer(byVoice text: String) -> Bool? {
    guard asking != nil else { return nil }
    let said = text.lowercased().split(whereSeparator: { !$0.isLetter && $0 != "'" }).joined(separator: " ")
    if Self.yes.contains(said) { allow(); return true }
    if Self.no.contains(said) { deny(); return false }
    return nil
  }

  private static let yes: Set<String> = [
    "yes", "yeah", "yep", "yup", "sure", "ok", "okay", "allow", "allow it", "go ahead", "yes please", "sure go ahead",
    "yes go ahead", "ok go ahead", "okay go ahead", "do it", "go for it", "yes you can", "you can", "look", "take a look",
  ]
  private static let no: Set<String> = ["no", "nope", "nah", "no thanks", "no thank you", "don't", "dont", "don't look", "no don't", "not now"]

  func deny() {
    guard let a = asking else { return }
    asking = nil
    AudioLog.shared.note("look.denied")
    respond(a.id, "The user said no to showing the pictures. Carry on without them, and don't ask again unless they bring it up.")
  }

  func allow() {
    guard let a = asking, !sending else { return }
    asking = nil
    sending = true
    AudioLog.shared.note("look.allowed", "\(a.seconds)s")
    Task { [weak self] in
      defer { self?.sending = false }
      guard let ok: Bool = try? await Backend.client.mutation("device:allow", with: ["requestId": a.id]), ok else { return }
      let frames = CameraFrames.shared.pick(from: a.from, to: a.to, count: Self.maxPictures)
      var sent: [ConvexEncodable?] = []
      for f in frames {
        if let id = await Self.upload(f.jpeg) {
          let frame: [String: ConvexEncodable?] = ["storageId": id, "secondsAgo": max(0, a.to.timeIntervalSince(f.at))]
          sent.append(frame)
        }
      }
      do {
        try await Backend.client.runAction("camera:look", with: ["requestId": a.id, "frames": sent])
        AudioLog.shared.note("look.sent", "\(sent.count) pictures")
      } catch {
        AudioLog.shared.note("look.failed", error.localizedDescription)
      }
    }
  }

  private func respond(_ id: String, _ answer: String) {
    Task { let _: Bool? = try? await Backend.client.mutation("device:respond", with: ["requestId": id, "answer": answer]) }
  }

  private static func upload(_ jpeg: Data) async -> String? {
    guard let s: String = try? await Backend.client.mutation("camera:uploadUrl"), let url = URL(string: s) else { return nil }
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
    struct Uploaded: Decodable { let storageId: String }
    guard let r = try? await URLSession.shared.upload(for: req, from: jpeg), (r.1 as? HTTPURLResponse)?.statusCode == 200 else { return nil }
    return (try? JSONDecoder().decode(Uploaded.self, from: r.0))?.storageId
  }
}

/// The coach asked to see camera pictures: Allow or Don't allow (saying yes or no works too).
struct CameraLookCard: View {
  @ObservedObject var look = CameraLook.shared

  var body: some View {
    if let a = look.asking {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Label("Coach wants to look at your camera", systemImage: "camera.fill").font(.headline).foregroundStyle(.orange)
          Spacer()
          TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text("\(max(0, Int(a.expiresAt.timeIntervalSince(ctx.date))))s").monospacedDigit().foregroundStyle(.secondary)
          }
        }
        Text("Up to \(Self.count(a)) pictures from \(a.seconds) seconds. They're looked at once and deleted. Say yes or no, or tap.")
          .font(.caption).foregroundStyle(.secondary)
        if !a.question.isEmpty { Text("“\(a.question)”").font(.caption).italic() }
        HStack {
          Button("Allow") { look.allow() }.buttonStyle(.borderedProminent).tint(.orange)
          Button("Don't allow") { look.deny() }.buttonStyle(.bordered)
        }
      }
      .padding(12)
      .background(Color.card, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(.orange.opacity(0.5)))
      .padding(.horizontal)
      .padding(.top, 6)
    } else if look.sending {
      Label("Sending pictures to the coach…", systemImage: "camera").font(.caption).foregroundStyle(.secondary).padding(.horizontal)
    }
  }

  private static func count(_ a: CameraLook.Ask) -> Int { min(6, max(1, a.seconds * 2)) }
}
