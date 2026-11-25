import SwiftUI

/// Coach on the wrist: what to do now, its clock, Done and Skip, live heart rate, and dictation
/// to the coach. The screen is built on the server (convex/ui.ts, "watch") and relayed by the
/// phone (ios/Coach/WatchLink.swift), since watchOS can't hold Convex's WebSocket.
@main
struct CoachWatchApp: App {
  @StateObject private var link = PhoneLink()
  @StateObject private var heart = HeartRate()
  @StateObject private var talk = Talk()

  var body: some Scene {
    WindowGroup {
      WatchHome()
        .environmentObject(link)
        .environmentObject(heart)
        .environmentObject(talk)
        .onAppear {
          // App Store screenshots on the simulator, which has no phone to relay a screen:
          // `-shotScreen <base64 JSON of ui:screen "watch">` and `-shotServerNow <ms>` (the
          // server's time when that screen was fetched, so its clocks read as they did then).
          if let b64 = UserDefaults.standard.string(forKey: "shotScreen"), let data = Data(base64Encoded: b64) {
            link.show(screen: data, serverNowMs: UserDefaults.standard.double(forKey: "shotServerNow"))
            return
          }
          talk.send = { [weak link] data in link?.sendAudio(data) }
          link.start()
          heart.onReading = { [weak link] bpm, at in link?.send(["bpm": bpm, "at": at]) }
          heart.start()
        }
    }
  }
}

struct WatchHome: View {
  @EnvironmentObject var link: PhoneLink

  var body: some View {
    ScrollView {
      if let root = link.screen?["root"] {
        WNode(node: root).padding(.horizontal, 2)
      } else {
        VStack(spacing: 8) {
          Image(systemName: "iphone.radiowaves.left.and.right").font(.title2)
          Text("Open Coach on your phone").font(.footnote).multilineTextAlignment(.center)
        }
        .foregroundStyle(.secondary)
        .padding(.top, 20)
      }
    }
  }
}
