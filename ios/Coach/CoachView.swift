import SwiftUI

struct CoachView: View {
  @EnvironmentObject var session: CoachSession
  @EnvironmentObject var training: TrainingStore
  @State private var typed = ""
  @State private var showSettings = false
  @AppStorage("xray") private var xray = true
  @State private var xrayMessage: ChatMessage?

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        ActiveStrip()
        WorkflowTimeline()
        HeartRateCard()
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
          .scrollDismissesKeyboard(.interactively)
          // Keep the newest words in view: new messages, the live transcript, and the
          // timer card growing or shrinking above.
          .onChange(of: session.messages.count) { _, _ in scrollDown(proxy) }
          .onChange(of: session.listener.partial) { _, _ in scrollDown(proxy, animated: false) }
          .onChange(of: session.phase) { _, _ in scrollDown(proxy) }
          .onChange(of: training.events.count) { _, _ in scrollDown(proxy) }
          .onAppear { scrollDown(proxy, animated: false) }
        }
        if let err = session.lastError {
          Text(err).font(.footnote).foregroundStyle(.red).padding(.horizontal)
        }
        controls
      }
      .background(Color.black)
      .navigationTitle("Coach")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button { showSettings = true } label: { Image(systemName: "gearshape") }
        }
      }
      .sheet(isPresented: $showSettings) { SettingsView() }
      .sheet(item: $xrayMessage) { m in XrayView(message: m) }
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
    if m.ack == true {
      Label(m.text, systemImage: "bolt.fill")
        .font(.caption.bold())
        .foregroundStyle(.yellow)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(Color.yellow.opacity(0.12), in: Capsule())
        .frame(maxWidth: .infinity, alignment: .leading)
    } else {
      fullBubble(m)
    }
  }

  private func fullBubble(_ m: ChatMessage) -> some View {
    let mine = m.role == "user"
    return VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
      Text(m.text)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(mine ? Color.accent.opacity(0.85) : Color.card, in: RoundedRectangle(cornerRadius: 18))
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

  private var controls: some View {
    VStack(spacing: 12) {
      Button { session.toggle() } label: {
        ZStack {
          Circle()
            .fill(buttonColor)
            .frame(width: 96, height: 96)
            .scaleEffect(session.phase == .listening ? 1 + CGFloat(session.listener.level) * 0.25 : 1)
            .animation(.easeOut(duration: 0.1), value: session.listener.level)
          Image(systemName: buttonIcon).font(.system(size: 36, weight: .semibold)).foregroundStyle(.white)
        }
      }
      .buttonStyle(.plain)
      Text(statusText).font(.footnote).foregroundStyle(.secondary)
      HStack {
        TextField("Or type…", text: $typed)
          .submitLabel(.send)
          .onSubmit(sendTyped)
          .field()
        if !typed.isEmpty {
          Button(action: sendTyped) { Image(systemName: "arrow.up.circle.fill").font(.title) }
        }
      }
    }
    .padding()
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
    case .idle: return "Tap to talk. It keeps listening until you tap again."
    case .listening: return "Listening… tap to stop"
    case .thinking: return session.listener.isListening ? "Thinking… (still listening: add to it)" : "Thinking…"
    case .speaking: return "Tap to interrupt"
    }
  }
}

/// Running timers and stopwatches, always visible on the Coach and Today tabs.
struct ActiveStrip: View {
  @EnvironmentObject var training: TrainingStore

  var body: some View {
    let timers = training.runningTimers
    let activities = training.current?.activities ?? []
    if !timers.isEmpty || !activities.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 10) {
          ForEach(timers) { t in
            let left = t.endDate.timeIntervalSince(training.now)
            chip(
              title: t.label, value: left > 0 ? clock(left) : "Done", icon: "timer",
              progress: max(0, left) / t.durationSec, color: left > 0 ? .accent : .green,
              onExtend: { training.extendTimer(t, seconds: 15) }
            ) { training.cancelTimer(t) }
          }
          ForEach(activities) { a in
            chip(
              title: a.exercise, value: clock(training.now.timeIntervalSince(a.startDate)),
              icon: "stopwatch", progress: nil, color: .blue
            ) { training.finishActivity(a) }
          }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
      }
      .background(Color.black)
    }
  }

  private func chip(
    title: String, value: String, icon: String, progress: Double?, color: Color,
    onExtend: (() -> Void)? = nil, onStop: @escaping () -> Void
  ) -> some View {
    HStack(spacing: 10) {
      ZStack {
        Circle().stroke(color.opacity(0.25), lineWidth: 4)
        if let progress {
          Circle().trim(from: 0, to: progress).stroke(color, style: StrokeStyle(lineWidth: 4, lineCap: .round))
            .rotationEffect(.degrees(-90))
        } else {
          Circle().stroke(color, lineWidth: 4)
        }
        Image(systemName: icon).font(.caption).foregroundStyle(color)
      }
      .frame(width: 34, height: 34)
      VStack(alignment: .leading, spacing: 0) {
        Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        Text(value).font(.title3.monospacedDigit().bold())
      }
      if let onExtend {
        Button(action: onExtend) {
          Text("+15s").font(.caption.bold()).padding(.horizontal, 8).padding(.vertical, 5)
            .background(Color.white.opacity(0.12), in: Capsule())
        }
        .buttonStyle(.plain)
      }
      Button(action: onStop) { Image(systemName: "stop.circle.fill").font(.title2).foregroundStyle(.secondary) }
    }
    .padding(10)
    .background(Color.card, in: RoundedRectangle(cornerRadius: 14))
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
