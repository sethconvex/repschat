// Records the Simulator app's audio to an .m4a until SIGINT. Prints the wall-clock time of the first sample.
import Foundation
import ScreenCaptureKit
import AVFoundation

let out = URL(fileURLWithPath: CommandLine.arguments[1])
try? FileManager.default.removeItem(at: out)

final class Rec: NSObject, SCStreamOutput {
  let writer: AVAssetWriter
  let input: AVAssetWriterInput
  var started = false
  init(_ url: URL) throws {
    writer = try AVAssetWriter(outputURL: url, fileType: .m4a)
    input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
      AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 192000,
    ])
    input.expectsMediaDataInRealTime = true
    writer.add(input)
  }
  func stream(_ s: SCStream, didOutputSampleBuffer b: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .audio, b.isValid else { return }
    if !started {
      started = true
      writer.startWriting()
      writer.startSession(atSourceTime: b.presentationTimeStamp)
      print("FIRST_SAMPLE \(Date().timeIntervalSince1970)"); fflush(stdout)
    }
    if input.isReadyForMoreMediaData { input.append(b) }
  }
}

let sema = DispatchSemaphore(value: 0)
var rec: Rec!
var stream: SCStream!
Task {
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    guard let display = content.displays.first else { print("no display"); exit(1) }
    // Xcode 26 and earlier play the simulator's sound through Simulator.app; Xcode 27 has no such
    // app (its sound comes from CoreSimulator's SimAudioProcessorService), so record the whole Mac.
    let sim = content.applications.filter { $0.bundleIdentifier == "com.apple.iphonesimulator" }
    let filter = sim.isEmpty
      ? SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
      : SCContentFilter(display: display, including: sim, exceptingWindows: [])
    print(sim.isEmpty ? "recording all of the Mac's sound" : "recording Simulator.app's sound")
    let cfg = SCStreamConfiguration()
    cfg.capturesAudio = true
    cfg.excludesCurrentProcessAudio = true
    cfg.sampleRate = 48000
    cfg.channelCount = 2
    cfg.width = 2; cfg.height = 2
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
    rec = try Rec(out)
    stream = SCStream(filter: filter, configuration: cfg, delegate: nil)
    try stream.addStreamOutput(rec, type: .audio, sampleHandlerQueue: DispatchQueue(label: "a"))
    try stream.addStreamOutput(rec, type: .screen, sampleHandlerQueue: DispatchQueue(label: "v"))
    try await stream.startCapture()
    print("CAPTURING \(Date().timeIntervalSince1970)"); fflush(stdout)
  } catch { print("ERROR \(error)"); exit(1) }
}
signal(SIGINT, SIG_IGN)
let src = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
src.setEventHandler {
  Task {
    try? await stream.stopCapture()
    if rec.started { rec.input.markAsFinished() }
    await rec.writer.finishWriting()
    print("DONE \(rec.writer.status.rawValue) \(rec.writer.error.map { "\($0)" } ?? "")")
    exit(0)
  }
}
src.resume()
dispatchMain()
