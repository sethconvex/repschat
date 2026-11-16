import Foundation
import QuartzCore

// Checks for BodyMotion.swift: how long the coach's voice waits for a rep, in real time
// (a few seconds). Run from main.swift.

/// Feeds `m` a frame every 1/15 s for `secs`; `state(t)` says mid-rep and still at t seconds in.
@MainActor
func feed(_ m: BodyMotion, secs: Double, seen: Bool = true, _ state: @escaping (Double) -> (Bool, Bool)) -> Task<Void, Never> {
  let start = CACurrentMediaTime()
  return Task { @MainActor in
    while CACurrentMediaTime() - start < secs {
      let t = CACurrentMediaTime() - start
      let (mid, still) = state(t)
      m.update(seen: seen, midRep: mid, still: still, at: CACurrentMediaTime())
      try? await Task.sleep(for: .milliseconds(66))
    }
  }
}

@MainActor
func motionChecks() async {
  do {
    let m = BodyMotion()
    let r = await m.waitForBreak()
    check("hold: camera off, no wait", r == nil)
  }
  do {
    let m = BodyMotion()
    let f = feed(m, secs: 2) { _ in (false, false) }
    try? await Task.sleep(for: .milliseconds(150))
    check("hold: tracking but not mid-rep, no wait", await m.waitForBreak() == nil)
    f.cancel()
  }
  do {
    // Mid-rep for the first 0.8 s: waits until the rep is done.
    let m = BodyMotion()
    let f = feed(m, secs: 3) { t in (t < 0.8, false) }
    try? await Task.sleep(for: .milliseconds(100))
    let r = await m.waitForBreak()
    check("hold: waits for the rep to finish", r?.why == "rep done" && (r?.ms ?? 0) > 550 && (r?.ms ?? 0) < 900, "\(String(describing: r))")
    f.cancel()
  }
  do {
    // Mid-rep but still from 0.5 s on (paused at the bottom): goes then.
    let m = BodyMotion()
    let f = feed(m, secs: 3) { t in (true, t > 0.5) }
    try? await Task.sleep(for: .milliseconds(100))
    let r = await m.waitForBreak()
    check("hold: a still moment releases it", r?.why == "still" && (r?.ms ?? 0) < 700, "\(String(describing: r))")
    f.cancel()
  }
  do {
    // Never stops moving: the cap.
    let m = BodyMotion()
    let f = feed(m, secs: 5) { _ in (true, false) }
    try? await Task.sleep(for: .milliseconds(100))
    let r = await m.waitForBreak()
    check("hold: never past the cap", r?.why == "cap" && abs((r?.ms ?? 0) - 3000) < 150, "\(String(describing: r))")
    f.cancel()
  }
  do {
    // The camera stops sending frames mid-rep: goes within half a second.
    let m = BodyMotion()
    let f = feed(m, secs: 0.4) { _ in (true, false) }
    try? await Task.sleep(for: .milliseconds(100))
    let r = await m.waitForBreak()
    check("hold: frames stopping releases it", r?.why == "camera lost them" && (r?.ms ?? 0) < 1000, "\(String(describing: r))")
    f.cancel()
  }
  do {
    // Turned off mid-rep.
    let m = BodyMotion()
    let f = feed(m, secs: 0.3) { _ in (true, false) }
    try? await Task.sleep(for: .milliseconds(100))
    Task { @MainActor in try? await Task.sleep(for: .milliseconds(300)); m.cameraOff() }
    let r = await m.waitForBreak()
    check("hold: camera off releases it", r?.why == "camera lost them" && (r?.ms ?? 0) < 600, "\(String(describing: r))")
    f.cancel()
  }
}
