import SwiftUI

/// The Coach tab. The server lays it out (convex/ui.ts, screen "coach"): what's running, then
/// the conversation or the camera, then the mic. The pieces only the phone can draw are slots.
struct CoachView: View {
  @EnvironmentObject var session: CoachSession
  @EnvironmentObject var training: TrainingStore
  @State private var typed = ""
  @State private var showSettings = false
  @AppStorage("xray") private var xray = false
  @State private var xrayMessage: ChatMessage?
  @StateObject private var back = BackSensor()
  @StateObject private var pose = BodyPose()
  /// Compact height: the phone is on its side.
  @Environment(\.verticalSizeClass) private var heightClass

  var body: some View {
    ScreenTab(
      screen: "coach",
      context: ["camera": .bool(pose.on), "backSensor": .bool(back.on), "xray": .bool(xray), "landscape": .bool(heightClass == .compact)],
      hooks: ScreenHooks(slot: slot, local: local)
    )
    // Asks that need an answer (may the coach look at the camera; what's your heart rate) sit
    // over every layout, not in a slot: the server's camera layout had no slot for them, so the
    // Allow button never showed while the camera was on.
    .overlay(alignment: .top) {
      VStack(spacing: 0) { HeartRateCard(); CameraLookCard() }
    }
    .sheet(isPresented: $showSettings) { SettingsView() }
    .sheet(item: $xrayMessage) { m in XrayView(message: m) }
    .onAppear {
      back.session = session
      pose.follow()
      // `-listen` on launch (devicectl … launch com.magicseth.repschat -listen) opens the mic.
      if ProcessInfo.processInfo.arguments.contains("-listen"), session.phase == .idle { session.toggle() }
    }
    .onDisappear { back.stop() }
  }

  private func slot(_ name: String) -> AnyView {
    switch name {
    case "transcript": return AnyView(transcript)
    case "mic": return AnyView(micBar)
    case "sensors": return AnyView(sensorChips.padding(.horizontal).padding(.top, 8))
    case "camera": return AnyView(CameraStage(pose: pose, coachSaid: nil, hearing: nil))
    case "heard": return AnyView(heard)
    case "coachSaid":
      return AnyView(Text(session.messages.last(where: { $0.role == "coach" && $0.ack != true })?.text ?? "")
        .font(.callout).foregroundStyle(.secondary).lineLimit(1...3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .layoutPriority(-1))
    // Drawn over the whole screen instead (body), so it shows in every layout.
    case "heartRateAsk": return AnyView(EmptyView())
    case "timerWorkflow": return AnyView(WorkflowTimeline())
    case "hints": return AnyView(hints)
    case "error":
      if let err = session.lastError { return AnyView(Text(err).font(.footnote).foregroundStyle(.red).padding(.horizontal)) }
      return AnyView(EmptyView())
    default: return AnyView(EmptyView())
    }
  }

  private func local(_ name: String, _ arg: String?) {
    switch name {
    case "settings": showSettings = true
    case "mic": session.toggle()
    case "camera": pose.toggle()
    case "backSensor": back.toggle()
    case "xray": xrayMessage = session.messages.first { $0._id == arg }
    default: break
    }
  }

  /// What the phone heard: the words as they come while listening, else their last message. Big,
  /// so a mishearing can be caught from across the room.
  private var heard: some View {
    let live = session.phase == .listening && !session.listener.partial.isEmpty
    let words = live ? session.listener.partial : session.messages.last(where: { $0.role == "user" })?.text
    return HStack(alignment: .top, spacing: 8) {
      Image(systemName: live ? "waveform" : "ear").foregroundStyle(live ? Color.red : .secondary)
      Text(words.map { "“\($0)”" } ?? "Heard nothing yet")
        .font(.title2.weight(.semibold))
        .italic(!live)
        .foregroundStyle(live ? .primary : .secondary)
        .lineLimit(3)
        .minimumScaleFactor(0.7)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .layoutPriority(1)
  }

  private var transcript: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          if session.messages.isEmpty { hints }
          ForEach(session.messages) { m in bubble(m).id(m._id) }
          if session.phase == .listening, !session.listener.partial.isEmpty {
            Text(session.listener.partial)
              .foregroundStyle(.secondary)
              .italic()
              .frame(maxWidth: .infinity, alignment: .trailing)
              .id("partial")
          }
          Color.clear.frame(height: 1).id("bottom")
        }
        .padding()
      }
      .defaultScrollAnchor(.bottom)
      .mask(VStack(spacing: 0) {
        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: 16)
        Color.black
      })
      .scrollDismissesKeyboard(.interactively)
      // Keep the newest words in view: new messages, the live transcript, and the
      // timer card growing or shrinking above.
      .onChange(of: session.messages.count) { _, _ in scrollDown(proxy) }
      .onChange(of: session.listener.partial) { _, _ in scrollDown(proxy, animated: false) }
      .onChange(of: session.phase) { _, _ in scrollDown(proxy) }
      .onChange(of: training.events.count) { _, _ in scrollDown(proxy) }
      .onAppear { scrollDown(proxy, animated: false) }
    }
  }

  private var hints: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Tap the button and talk. Try:").foregroundStyle(.secondary)
      ForEach(
        [
          "I'm doing core today.", "Starting my plank.", "Done.",
          "Ten squats at one thirty-five.", "Give me ninety seconds.", "What's next?",
          "Remind me how to do a Romanian deadlift.", "What did I bench last week?",
          "I weigh one eighty-two.", "I'm done for today.",
        ], id: \.self
      ) { Text("“\($0)”").foregroundStyle(.white.opacity(0.8)) }
    }
    .padding(.vertical, 20)
  }

  @ViewBuilder private func bubble(_ m: ChatMessage) -> some View {
    // The fast path's "Starting." is heard as a cue after the start tone; the clock above shows it.
    // The interjection said as the user stopped talking is shown, as the coach's.
    if m.ack != true || m.opener == true { fullBubble(m) }
  }

  private func fullBubble(_ m: ChatMessage) -> some View {
    let mine = m.role == "user"
    return VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
      Text(m.text)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(mine ? Color.accent.opacity(0.85) : Color.card, in: RoundedRectangle(cornerRadius: 18))
      ForEach(m.shows ?? [], id: \.self) { ExercisePicture(name: $0) }
      if let s = m.share, let url = URL(string: s.url) {
        ShareLink(item: url) {
          Label(s.label, systemImage: "square.and.arrow.up").font(.subheadline.bold())
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(Color.accent, in: Capsule())
            .foregroundStyle(.white)
        }
      }
      if xray, !mine {
        Button { xrayMessage = m } label: {
          Label("X-ray", systemImage: "eye").font(.caption2.bold())
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(Color.white.opacity(0.1), in: Capsule())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
      }
    }
    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    .contentShape(Rectangle())
    .onTapGesture { if xray { xrayMessage = m } }
  }

  /// One bar at the bottom: the mic, and a field that says what the coach is doing (or takes
  /// typing).
  private var micBar: some View {
    VStack(spacing: 8) {
      HStack(spacing: 10) {
        Button { session.toggle() } label: {
          ZStack {
            Circle()
              .fill(buttonColor)
              .frame(width: 52, height: 52)
              .scaleEffect(session.phase == .listening ? 1 + CGFloat(session.listener.level) * 0.25 : 1)
              .animation(.easeOut(duration: 0.1), value: session.listener.level)
            Image(systemName: buttonIcon).font(.system(size: 22, weight: .semibold)).foregroundStyle(.white)
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(statusText)
        TextField(statusText, text: $typed)
          .submitLabel(.send)
          .onSubmit(sendTyped)
          .field()
        if !typed.isEmpty {
          Button(action: sendTyped) { Image(systemName: "arrow.up.circle.fill").font(.title) }
        }
      }
    }
    .padding(.horizontal)
    .padding(.vertical, 8)
  }

  /// Ways the phone can watch the workout.
  private var sensorChips: some View {
    HStack(spacing: 8) {
      backSensorButton
      CameraFormButton(pose: pose)
    }
  }

  /// Phone on your back for a plank: it starts the hold, calls your hips, and reports at the end.
  private var backSensorButton: some View {
    Button { back.toggle() } label: {
      HStack(spacing: 6) {
        Image(systemName: "iphone.gen3.radiowaves.left.and.right")
        Text(backLabel)
      }
      .font(.caption.bold())
      .padding(.horizontal, 12).padding(.vertical, 6)
      .background(back.on ? backColor.opacity(0.25) : Color.white.opacity(0.08), in: Capsule())
      .foregroundStyle(back.on ? backColor : .secondary)
    }
    .buttonStyle(.plain)
  }

  private var backLabel: String {
    switch back.reading {
    case .off: return "Phone on back for planks"
    case .waiting: return "Lay it on your back, top to your head"
    case .holding: return "Holding · straight line"
    case .low: return "Hips sagging"
    case .high: return "Hips too high"
    }
  }

  private var backColor: Color {
    switch back.reading {
    case .low, .high: return .yellow
    case .holding: return .green
    default: return .accent
    }
  }

  private func scrollDown(_ proxy: ScrollViewProxy, animated: Bool = true) {
    // After layout, so a bubble that just appeared is measured before we scroll to it.
    DispatchQueue.main.async {
      if animated {
        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
      } else {
        proxy.scrollTo("bottom", anchor: .bottom)
      }
    }
  }

  private func sendTyped() {
    let t = typed.trimmed
    guard !t.isEmpty else { return }
    typed = ""
    // For the audio log's timing: from here to the reply's first sound.
    AudioLog.shared.note("typed", t)
    session.send(t)
  }

  private var buttonColor: Color {
    switch session.phase {
    case .idle: return .accent
    case .listening: return .red
    case .thinking: return .gray
    case .speaking: return .blue
    }
  }

  private var buttonIcon: String {
    switch session.phase {
    case .idle: return "mic.fill"
    case .listening: return "waveform"
    case .thinking: return "ellipsis"
    case .speaking: return "speaker.wave.2.fill"
    }
  }

  private var statusText: String {
    switch session.phase {
    case .idle: return "Tap the mic, or type…"
    case .listening: return "Listening… tap the mic to stop"
    case .thinking: return session.listener.isListening ? "Thinking… keep talking to add" : "Thinking…"
    case .speaking: return "Talking… tap the mic to interrupt"
    }
  }
}

/// The steps a timer's durable workflow has scheduled, fired, or had canceled, live from Convex.
struct WorkflowTimeline: View {
  @EnvironmentObject var training: TrainingStore
  @State private var expanded = true

  var body: some View {
    let events = visible
    if !events.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        Button { withAnimation { expanded.toggle() } } label: {
          HStack {
            Image(systemName: "point.3.connected.trianglepath.dotted")
            Text("Timer workflow").font(.caption.bold())
            Spacer()
            Text(summary(events)).font(.caption2).foregroundStyle(.secondary)
            Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption2)
          }
          .foregroundStyle(.white)
        }
        .buttonStyle(.plain)
        if expanded {
          ForEach(events) { e in row(e) }
        }
      }
      .padding(10)
      .background(Color.card, in: RoundedRectangle(cornerRadius: 14))
      .padding(.horizontal)
      .padding(.bottom, 6)
    }
  }

  /// Everything still scheduled, plus the last minute of history.
  private var visible: [TimerEvent] {
    let cutoff = training.now.addingTimeInterval(-60)
    return training.events.filter { $0.status == "scheduled" || $0.date > cutoff }.suffix(12)
  }

  private func summary(_ events: [TimerEvent]) -> String {
    let n = events.filter { $0.status == "scheduled" }.count
    return n > 0 ? "\(n) scheduled" : "finished"
  }

  private func row(_ e: TimerEvent) -> some View {
    let wait = e.date.timeIntervalSince(training.now)
    return HStack(spacing: 8) {
      Image(systemName: icon(e)).foregroundStyle(color(e)).frame(width: 16)
      Text(label(e)).font(.caption).lineLimit(1)
        .strikethrough(e.status == "canceled")
        .foregroundStyle(e.status == "canceled" ? .secondary : .primary)
      Spacer()
      Text(status(e, wait: wait)).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
    }
  }

  private func label(_ e: TimerEvent) -> String {
    switch e.kind {
    case "end": return e.detail.map { "\(e.text) logged \($0)" } ?? "\(e.text) · log the set"
    case "followUp": return e.detail ?? "Coach follow-up (AI step)"
    default: return "Say “\(e.text)”"
    }
  }

  private func status(_ e: TimerEvent, wait: TimeInterval) -> String {
    switch e.status {
    case "scheduled": return wait > 0 ? "in \(clock(wait))" : "running…"
    case "fired": return e.lateMs.map { "fired +\($0)ms" } ?? "fired"
    default: return "canceled"
    }
  }

  private func icon(_ e: TimerEvent) -> String {
    switch e.status {
    case "scheduled": return e.kind == "followUp" ? "sparkles" : "clock"
    case "fired": return "checkmark.circle.fill"
    default: return "xmark.circle"
    }
  }

  private func color(_ e: TimerEvent) -> Color {
    switch e.status {
    case "scheduled": return .accent
    case "fired": return .green
    default: return .secondary
    }
  }
}


/// The coach's workflow is paused waiting for a heart rate, and Health has nothing fresh.
struct HeartRateCard: View {
  @EnvironmentObject var health: HealthSync
  @State private var typed = ""

  var body: some View {
    if let a = health.asking {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Label("Coach wants your heart rate", systemImage: "heart.fill").font(.headline).foregroundStyle(.pink)
          Spacer()
          TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text("\(max(0, Int(a.expiresAt.timeIntervalSince(ctx.date))))s").monospacedDigit().foregroundStyle(.secondary)
          }
        }
        Text("Open Heart Rate on your Apple Watch and Coach will pick up the new reading. Or type it in.")
          .font(.caption).foregroundStyle(.secondary)
        HStack {
          TextField("bpm", text: $typed).keyboardType(.numberPad).textFieldStyle(.roundedBorder).frame(width: 80)
          Button("Send") {
            if let n = Int(typed), n > 20, n < 250 { health.answerTyped(n); typed = "" }
          }
          .buttonStyle(.borderedProminent)
          .disabled(Int(typed) == nil)
          Spacer()
          Button("Skip") { health.declineHeartRate() }.buttonStyle(.bordered)
        }
        if let last = a.last {
          Button("Use last reading (\(last))") { health.useLastReading() }.font(.caption)
        }
      }
      .padding(12)
      .background(Color.card, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(.pink.opacity(0.5)))
      .padding(.horizontal)
      .padding(.top, 6)
    }
  }
}
