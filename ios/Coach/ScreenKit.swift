import Charts
import ConvexMobile
import SwiftUI

// Draws screens the server builds (convex/ui.ts, node types in convex/uiNodes.ts). Each node is
// JSON; this file turns it into native SwiftUI. A node type it doesn't know shows its `fallback`,
// or nothing, so the server can add types without breaking this build.

/// The node types this build draws. Sent with every screen request.
let RENDERER = 1.0

// MARK: - JSON

extension JSONValue: ConvexEncodable {
  public func convexEncode() throws -> String {
    String(decoding: try JSONEncoder().encode(self), as: UTF8.self)
  }

  subscript(_ key: String) -> JSONValue? {
    if case .object(let o) = self { return o[key] }
    return nil
  }
  var string: String? {
    switch self {
    case .string(let s): return s
    case .number(let n): return n.clean
    case .bool(let b): return b ? "true" : "false"
    default: return nil
    }
  }
  var double: Double? { if case .number(let n) = self { return n }; return nil }
  var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
  var array: [JSONValue] { if case .array(let a) = self { return a }; return [] }
  var object: [String: JSONValue] { if case .object(let o) = self { return o }; return [:] }
}

extension Dictionary where Key == String, Value == JSONValue {
  var convexArgs: [String: ConvexEncodable?] { mapValues { $0 as ConvexEncodable? } }
}

/// The server's time now, in ms (ServerClock keeps this phone's offset).
@MainActor func serverNowMs() -> Double { -ServerClock.shared.secondsUntil(serverMs: 0) * 1000 }

// MARK: - A live screen

/// Where to go: a screen name and its arguments.
struct ScreenRoute: Hashable {
  let screen: String
  var args: [String: JSONValue] = [:]
  var title: String?
}

/// One screen, kept live: rebuilt on the server when its data, its state or the context changes.
@MainActor
final class ScreenModel: ObservableObject {
  let route: ScreenRoute
  @Published private(set) var screen: JSONValue?
  @Published private(set) var state: [String: JSONValue] = [:]
  /// What's typed in each input, for actions that use it.
  var inputs: [String: String] = [:]
  private var context: [String: JSONValue] = [:]
  private var task: Task<Void, Never>?

  init(route: ScreenRoute) { self.route = route }

  func setContext(_ c: [String: JSONValue]) {
    guard c != context || task == nil else { return }
    context = c
    subscribe()
  }

  func set(_ key: String, _ value: JSONValue) {
    guard state[key] != value else { return }
    state[key] = value
    subscribe()
  }

  func stateString(_ key: String) -> String? { state[key]?.string }

  private func subscribe() {
    task?.cancel()
    let args: [String: ConvexEncodable?] = [
      "name": route.screen,
      "args": JSONValue.object(route.args),
      "state": JSONValue.object(state),
      "context": JSONValue.object(context),
      "renderer": RENDERER,
    ]
    // The old screen stays up until the new one arrives, so a picker or search doesn't flash.
    task = Task { [weak self] in
      for await v in Backend.client.live("ui:screen", args, as: JSONValue.self) {
        guard let self, !Task.isCancelled, let v else { continue }
        self.screen = v
      }
    }
  }

  deinit { task?.cancel() }
}

/// What a screen can't do by itself: pieces only the app draws, and things only it can do.
struct ScreenHooks {
  var slot: (String) -> AnyView = { _ in AnyView(EmptyView()) }
  var local: (String, String?) -> Void = { _, _ in }
}

private struct HooksKey: EnvironmentKey { static let defaultValue = ScreenHooks() }
private struct OpenKey: EnvironmentKey { static let defaultValue: (ScreenRoute) -> Void = { _ in } }
private struct DirKey: EnvironmentKey { static let defaultValue = "v" }
extension EnvironmentValues {
  var screenHooks: ScreenHooks { get { self[HooksKey.self] } set { self[HooksKey.self] = newValue } }
  var openScreen: (ScreenRoute) -> Void { get { self[OpenKey.self] } set { self[OpenKey.self] = newValue } }
  fileprivate var stackDir: String { get { self[DirKey.self] } set { self[DirKey.self] = newValue } }
}

/// A tab: its first screen in a navigation stack, with the screens it opens pushed on top.
struct ScreenTab: View {
  let screen: String
  var context: [String: JSONValue] = [:]
  var hooks = ScreenHooks()
  @State private var path: [ScreenRoute] = []

  var body: some View {
    NavigationStack(path: $path) {
      ScreenHost(route: ScreenRoute(screen: screen), context: context)
        .navigationDestination(for: ScreenRoute.self) { r in ScreenHost(route: r, context: context) }
    }
    .environment(\.screenHooks, hooks)
    .environment(\.openScreen, { path.append($0) })
  }
}

/// One screen: its title, top-bar buttons, content, and a full-screen cover when it asks for one.
struct ScreenHost: View {
  @StateObject private var model: ScreenModel
  let context: [String: JSONValue]
  @Environment(\.screenHooks) private var hooks
  /// Covers the user closed, by key, so they stay closed.
  @State private var closed: Set<String> = []

  init(route: ScreenRoute, context: [String: JSONValue] = [:]) {
    _model = StateObject(wrappedValue: ScreenModel(route: route))
    self.context = context
  }

  var body: some View {
    let s = model.screen
    Group {
      if let root = s?["root"] {
        NodeView(node: root)
      } else {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .environmentObject(model)
    .background(Color.black)
    .navigationTitle(s?["title"]?.string ?? model.route.title ?? "")
    .navigationBarTitleDisplayMode(model.route.title == nil ? .inline : .large)
    .toolbar(s?["bare"]?.bool == true ? .hidden : .automatic, for: .navigationBar, .tabBar)
    .toolbar {
      if let items = s?["toolbar"]?.array, !items.isEmpty {
        ToolbarItem(placement: .topBarTrailing) {
          HStack { ForEach(Array(items.enumerated()), id: \.offset) { NodeView(node: $1) } }.environmentObject(model)
        }
      }
    }
    .fullScreenCover(item: Binding(
      get: { cover.flatMap { closed.contains($0.key) ? nil : $0 } },
      set: { if $0 == nil, let k = cover?.key { closed.insert(k) } }
    )) { c in
      NodeView(node: c.root)
        .environmentObject(model)
        .environment(\.screenHooks, coverHooks(c.key))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black)
    }
    .onAppear { model.setContext(context) }
    .onChange(of: context) { _, c in model.setContext(c) }
  }

  private struct Cover: Identifiable { let key: String; let root: JSONValue; var id: String { key } }
  private var cover: Cover? {
    guard let c = model.screen?["cover"], let key = c["key"]?.string, let root = c["root"] else { return nil }
    return Cover(key: key, root: root)
  }

  /// Inside a cover, "dismissCover" closes it; everything else goes to the tab's hooks.
  private func coverHooks(_ key: String) -> ScreenHooks {
    var h = hooks
    let local = hooks.local
    h.local = { name, arg in
      if name == "dismissCover" { closed.insert(key) } else { local(name, arg) }
    }
    return h
  }
}

// MARK: - Actions

@MainActor
struct ActionRunner {
  let model: ScreenModel
  let hooks: ScreenHooks
  let open: (ScreenRoute) -> Void
  let session: CoachSession

  func run(_ a: JSONValue?) {
    guard let a, let kind = a["kind"]?.string else { return }
    switch kind {
    case "mutation":
      guard let name = a["name"]?.string else { return }
      let args = (a["args"]?.object ?? [:]).mapValues(resolve)
      Task { try? await Backend.client.run(name, with: args.convexArgs) }
    case "say": if let t = a["text"]?.string { session.send(t) }
    case "speak": if let t = a["text"]?.string { session.speakOwn(t) }
    case "open":
      guard let screen = a["screen"]?.string else { return }
      open(ScreenRoute(screen: screen, args: a["args"]?.object ?? [:], title: a["title"]?.string))
    case "set": if let k = a["key"]?.string { model.set(k, a["value"] ?? .null) }
    case "local": if let n = a["name"]?.string { hooks.local(n, a["arg"]?.string) }
    default: break
    }
  }

  /// `{ "fromInput": key }` becomes what's typed in that input: a number when it reads as one.
  private func resolve(_ v: JSONValue) -> JSONValue {
    if let key = v["fromInput"]?.string {
      let typed = (model.inputs[key] ?? "").trimmingCharacters(in: .whitespaces)
      if let n = Double(typed) { return .number(n) }
      return .string(typed)
    }
    if case .object(let o) = v { return .object(o.mapValues(resolve)) }
    if case .array(let xs) = v { return .array(xs.map(resolve)) }
    return v
  }
}

// MARK: - Nodes

struct NodeView: View {
  let node: JSONValue
  @Environment(\.stackDir) private var dir

  var body: some View {
    if node["showFrom"]?.double != nil || node["showUntil"]?.double != nil {
      TimelineView(.periodic(from: .now, by: 1)) { _ in
        if visible { sized }
      }
    } else {
      sized
    }
  }

  private var visible: Bool {
    let now = serverNowMs()
    if let f = node["showFrom"]?.double, now < f { return false }
    if let u = node["showUntil"]?.double, now > u { return false }
    return true
  }

  @ViewBuilder private var sized: some View {
    let v = content.padding(CGFloat(node["pad"]?.double ?? 0))
      .frame(width: node["width"]?.double.map { CGFloat($0) })
    if node["grow"]?.bool == true {
      if dir == "h" { v.frame(maxWidth: .infinity, alignment: .leading) } else { v.frame(maxWidth: .infinity, maxHeight: .infinity) }
    } else {
      v
    }
  }

  @ViewBuilder private var content: some View {
    switch node["t"]?.string ?? "" {
    case "stack": StackNode(node: node)
    case "card": CardNode(node: node)
    case "scroll":
      ScrollView { VStack(spacing: gap(node, 10)) { children(node) }.padding(.horizontal) }
        .defaultScrollAnchor(node["bottom"]?.bool == true ? .bottom : .top)
    case "spacer":
      if let s = node["size"]?.double { Color.clear.frame(width: s, height: s) } else { Spacer(minLength: 0) }
    case "divider": Divider()
    case "text": TextNode(node: node)
    case "icon":
      Image(systemName: node["name"]?.string ?? "questionmark")
        .font(.system(size: node["size"]?.double.map { CGFloat($0) } ?? 17))
        .foregroundStyle(tone(node["tone"]?.string, default: .primary))
    case "picture":
      ExercisePicture(name: node["exercise"]?.string ?? "", size: CGFloat(node["size"]?.double ?? 160), thumbnail: node["thumb"]?.bool == true)
    case "progress":
      ProgressView(value: max(0, min(1, node["value"]?.double ?? 0))).tint(tone(node["tone"]?.string))
    case "badge": BadgeNode(node: node)
    case "timer": TimerNode(node: node)
    case "stopwatch": StopwatchNode(node: node)
    case "button": ButtonNode(node: node)
    case "picker": PickerNode(node: node)
    case "input": InputNode(node: node)
    case "labeled": LabeledNode(node: node)
    case "chart": ChartNode(node: node)
    case "list": ListNode(node: node)
    case "disclosure": DisclosureNode(node: node)
    case "slot": SlotNode(name: node["name"]?.string ?? "")
    default:
      if let f = node["fallback"] { NodeView(node: f) }
    }
  }
}

private func gap(_ n: JSONValue, _ d: Double) -> CGFloat { CGFloat(n["gap"]?.double ?? d) }

@ViewBuilder private func children(_ n: JSONValue) -> some View {
  ForEach(Array(n["children"]?.array.enumerated() ?? [].enumerated()), id: \.offset) { _, c in NodeView(node: c) }
}

func tone(_ name: String?, default d: Color = .accent) -> Color {
  switch name {
  case "accent": return .accent
  case "green": return .green
  case "yellow": return .yellow
  case "red": return .red
  case "pink": return .pink
  case "blue": return .blue
  case "gray": return .gray
  case "primary": return .primary
  case "secondary": return .secondary
  default: return d
  }
}

private struct StackNode: View {
  let node: JSONValue
  var body: some View {
    let align = node["align"]?.string
    switch node["dir"]?.string ?? "v" {
    case "h":
      HStack(alignment: .center, spacing: gap(node, 8)) { children(node) }.environment(\.stackDir, "h")
    case "z":
      ZStack { children(node) }
    default:
      VStack(alignment: align == "center" ? .center : align == "end" ? .trailing : .leading, spacing: gap(node, 8)) { children(node) }
        .frame(maxWidth: .infinity, alignment: align == "center" ? .center : align == "end" ? .trailing : .leading)
        .environment(\.stackDir, "v")
    }
  }
}

private struct CardNode: View {
  let node: JSONValue
  var body: some View {
    Group {
      if node["dir"]?.string == "h" {
        HStack(spacing: gap(node, 8)) { children(node) }.environment(\.stackDir, "h")
      } else {
        VStack(alignment: .leading, spacing: gap(node, 10)) { children(node) }.environment(\.stackDir, "v")
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(node["tone"] != nil ? tone(node["tone"]?.string).opacity(0.15) : Color.card, in: RoundedRectangle(cornerRadius: 16))
    .overlay {
      if let o = node["outline"]?.string { RoundedRectangle(cornerRadius: 16).stroke(tone(o).opacity(0.5)) }
    }
  }
}

private func textFont(_ style: String?) -> Font {
  switch style {
  case "giant": return .system(size: 96, weight: .bold, design: .rounded)
  case "largeTitle": return .largeTitle
  case "title": return .title
  case "title2": return .title2
  case "headline": return .headline
  case "subheadline": return .subheadline
  case "callout": return .callout
  case "footnote": return .footnote
  case "caption": return .caption
  case "caption2": return .caption2
  default: return .body
  }
}

/// A date the server sent as ms, written in this phone's time zone and language.
func dateString(_ ms: Double, _ style: String?) -> String {
  let d = Date(timeIntervalSince1970: ms / 1000)
  switch style {
  case "date": return d.formatted(date: .abbreviated, time: .omitted)
  case "relative": return d.formatted(.relative(presentation: .named))
  default: return d.formatted(date: .abbreviated, time: .shortened)
  }
}

private struct TextNode: View {
  let node: JSONValue
  var body: some View {
    let s = node["date"]?.double.map { dateString($0, node["dateStyle"]?.string) } ?? node["text"]?.string ?? ""
    var f = textFont(node["style"]?.string)
    if node["bold"]?.bool == true { f = f.bold() }
    if node["mono"]?.bool == true { f = f.monospacedDigit() }
    if node["italic"]?.bool == true { f = f.italic() }
    let align = node["align"]?.string
    return Text(s)
      .font(f)
      .strikethrough(node["strike"]?.bool == true)
      .foregroundStyle(tone(node["tone"]?.string, default: .primary))
      .lineLimit(node["lines"]?.double.map { Int($0) })
      .multilineTextAlignment(align == "center" ? .center : align == "end" ? .trailing : .leading)
  }
}

private struct BadgeNode: View {
  let node: JSONValue
  var body: some View {
    let c = tone(node["tone"]?.string, default: .gray)
    Text(node["text"]?.string ?? "")
      .font(.caption2.bold())
      .frame(minWidth: 20, minHeight: 20)
      .padding(.horizontal, 2)
      .background(c == .gray ? Color.clear : c, in: Capsule())
      .overlay(Capsule().stroke(Color.white.opacity(c == .gray ? 0.3 : 0)))
  }
}

private struct LabeledNode: View {
  let node: JSONValue
  var body: some View {
    let value = node["date"]?.double.map { dateString($0, node["dateStyle"]?.string) } ?? node["value"]?.string ?? ""
    LabeledContent(node["label"]?.string ?? "", value: value)
  }
}

// MARK: Clocks

/// What a countdown shows now: "Get ready" before it starts, each side of a per-side hold in
/// turn, otherwise the whole countdown. (title, seconds left, seconds in this part)
private func timerFace(_ n: JSONValue, now: Double) -> (String, Double, Double) {
  let label = n["label"]?.string ?? ""
  let start = n["startsAt"]?.double ?? now, end = n["endsAt"]?.double ?? now
  if now < start {
    let wait = (start - now) / 1000
    return ("\(wait > 4 ? "Rest" : "Get ready") · \(label)", wait, wait)
  }
  guard let per = n["perSideSec"]?.double else { return (label, (end - now) / 1000, n["durationSec"]?.double ?? 1) }
  let firstEnds = start + per * 1000
  return now < firstEnds ? ("Side 1 of 2 · \(label)", (firstEnds - now) / 1000, per) : ("Side 2 of 2 · \(label)", (end - now) / 1000, per)
}

private struct TimerNode: View {
  let node: JSONValue
  var body: some View {
    TimelineView(.periodic(from: .now, by: 0.25)) { _ in
      let (title, left, length) = timerFace(node, now: serverNowMs())
      let done = left <= 0
      let c = done ? Color.green : tone(node["tone"]?.string)
      let time = done ? "Done" : clock(left)
      let progress = max(0, min(1, left / max(length, 1)))
      switch node["style"]?.string ?? "row" {
      case "digits":
        VStack(alignment: .trailing, spacing: 4) {
          Text(time).font(.title2.monospacedDigit().bold()).foregroundStyle(c)
          bar(progress, c, width: 56)
        }
      case "bar":
        VStack(alignment: .leading, spacing: 4) {
          HStack { Text(title).font(.subheadline.bold()); Spacer(); Text(time).font(.headline.monospacedDigit()).foregroundStyle(c) }
          ProgressView(value: progress).tint(c)
        }
      case "ring":
        ZStack {
          Circle().stroke(c.opacity(0.2), lineWidth: 12)
          Circle().trim(from: 0, to: progress).stroke(c, style: StrokeStyle(lineWidth: 12, lineCap: .round)).rotationEffect(.degrees(-90))
          VStack(spacing: 2) {
            Text(time).font(.system(size: 44, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(c)
            Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
          }
          .padding(16)
        }
        .frame(width: 180, height: 180)
        .frame(maxWidth: .infinity)
      case "giant":
        VStack(spacing: 4) {
          Text(title).font(.title3.bold()).foregroundStyle(.secondary).lineLimit(1)
          Text(time).font(.system(size: 120, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(c)
            .minimumScaleFactor(0.4).lineLimit(1)
          bar(progress, c, width: 240)
        }
        .frame(maxWidth: .infinity)
      default:
        ClockRow(picture: node["exercise"]?.string, title: title, clock: time, progress: progress, color: c)
      }
    }
  }
}

private func bar(_ p: Double, _ c: Color, width: CGFloat) -> some View {
  Capsule().fill(c.opacity(0.2)).frame(width: width, height: 4)
    .overlay(alignment: .leading) { Capsule().fill(c).frame(width: width * p, height: 4) }
}

private struct StopwatchNode: View {
  let node: JSONValue
  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { _ in
      let elapsed = max(0, (serverNowMs() - (node["startedAt"]?.double ?? 0)) / 1000)
      let c = tone(node["tone"]?.string, default: .blue)
      let label = node["label"]?.string ?? ""
      switch node["style"]?.string ?? "row" {
      case "digits":
        Text("\(label) \(elapsed >= 3600 ? formatDuration(elapsed) : clock(elapsed)) ago").font(.subheadline.monospacedDigit()).foregroundStyle(c)
      case "giant":
        VStack {
          if !label.isEmpty { Text(label).font(.title3.bold()).foregroundStyle(.secondary) }
          Text(clock(elapsed)).font(.system(size: 120, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(c).minimumScaleFactor(0.4).lineLimit(1)
        }
        .frame(maxWidth: .infinity)
      default:
        ClockRow(picture: node["exercise"]?.string, title: label, subtitle: "Stopwatch", clock: clock(elapsed), color: c)
      }
    }
  }
}

/// One line of what's happening now: a picture, what it is, and its clock.
private struct ClockRow: View {
  let picture: String?
  let title: String
  var subtitle: String? = nil
  let clock: String
  var progress: Double? = nil
  let color: Color

  var body: some View {
    HStack(spacing: 12) {
      if let picture {
        ExercisePicture(name: picture, size: 52, thumbnail: true)
      } else {
        Image(systemName: "timer").font(.title3).foregroundStyle(color)
          .frame(width: 52, height: 52)
          .background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 12))
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.subheadline.weight(.semibold)).lineLimit(2)
        if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
      }
      Spacer(minLength: 6)
      VStack(alignment: .trailing, spacing: 4) {
        Text(clock).font(.title2.monospacedDigit().bold()).foregroundStyle(color)
        if let progress { bar(progress, color, width: 56) }
      }
    }
  }
}

// MARK: Controls

private struct ButtonNode: View {
  let node: JSONValue
  @EnvironmentObject private var model: ScreenModel
  @EnvironmentObject private var session: CoachSession
  @Environment(\.screenHooks) private var hooks
  @Environment(\.openScreen) private var open
  @State private var confirming = false

  var body: some View {
    let label = node["label"]?.string ?? ""
    let icon = node["icon"]?.string
    let style = node["style"]?.string ?? "secondary"
    let c = tone(node["tone"]?.string, default: style == "plain" ? .accent : .accent)
    let small = node["size"]?.string == "small"
    let large = node["size"]?.string == "large"
    let b = Button(role: style == "destructive" ? .destructive : nil) {
      if node["confirm"] != nil { confirming = true } else { act() }
    } label: {
      Group {
        if label.isEmpty, let icon {
          Image(systemName: icon).font(large ? .largeTitle : small ? .body : .title2)
        } else if let icon {
          Label(label, systemImage: icon)
        } else {
          Text(label)
        }
      }
      .frame(maxWidth: node["grow"]?.bool == true ? .infinity : nil)
    }
    .font(small ? .footnote.bold() : nil)
    .controlSize(small ? .small : large ? .large : .regular)
    .confirmationDialog(node["confirm"]?["title"]?.string ?? "", isPresented: $confirming, titleVisibility: .visible) {
      Button(node["confirm"]?["button"]?.string ?? "OK", role: node["confirm"]?["destructive"]?.bool == true ? .destructive : nil) { act() }
    } message: {
      if let m = node["confirm"]?["message"]?.string { Text(m) }
    }
    switch style {
    case "primary": b.buttonStyle(.borderedProminent)
    case "plain", "destructive": b.buttonStyle(.plain).foregroundStyle(style == "destructive" ? Color.red : c)
    case "chip":
      b.buttonStyle(.plain).font(.caption.bold()).padding(.horizontal, 8).padding(.vertical, 5)
        .background(Color.white.opacity(0.12), in: Capsule())
    default: b.buttonStyle(.bordered)
    }
  }

  private func act() {
    ActionRunner(model: model, hooks: hooks, open: open, session: session).run(node["action"])
  }
}

private struct PickerNode: View {
  let node: JSONValue
  @EnvironmentObject private var model: ScreenModel
  var body: some View {
    let key = node["key"]?.string ?? ""
    Picker("", selection: Binding(
      get: { model.stateString(key) ?? node["value"]?.string ?? "" },
      set: { model.set(key, .string($0)) }
    )) {
      ForEach(node["options"]?.array ?? [], id: \.self) { o in
        Text(o["label"]?.string ?? "").tag(o["value"]?.string ?? "")
      }
    }
    .pickerStyle(.segmented)
  }
}

private struct InputNode: View {
  let node: JSONValue
  @EnvironmentObject private var model: ScreenModel
  @EnvironmentObject private var session: CoachSession
  @Environment(\.screenHooks) private var hooks
  @Environment(\.openScreen) private var open
  @State private var text = ""

  var body: some View {
    let key = node["key"]?.string ?? ""
    TextField(node["placeholder"]?.string ?? "", text: $text)
      .keyboardType(node["keyboard"]?.string == "number" ? .numberPad : node["keyboard"]?.string == "decimal" ? .decimalPad : .default)
      .onChange(of: text) { _, t in
        model.inputs[key] = t
        if let s = node["stateKey"]?.string { model.set(s, .string(t)) }
      }
      .onSubmit {
        ActionRunner(model: model, hooks: hooks, open: open, session: session).run(node["submit"])
      }
      .onAppear { text = model.inputs[key] ?? "" }
  }
}

private struct ChartNode: View {
  let node: JSONValue
  var body: some View {
    let pts = (node["points"]?.array ?? []).compactMap { p -> (Double, Double)? in
      guard let x = p["x"]?.double, let y = p["y"]?.double else { return nil }
      return (x, y)
    }
    let c = tone(node["tone"]?.string)
    let dates = node["xIsDate"]?.bool == true
    let spark = node["spark"]?.bool == true
    VStack(alignment: .leading, spacing: 6) {
      Chart(Array(pts.enumerated()), id: \.offset) { _, p in
        if dates {
          LineMark(x: .value("Date", Date(timeIntervalSince1970: p.0 / 1000)), y: .value("Value", p.1)).foregroundStyle(c)
          if !spark { PointMark(x: .value("Date", Date(timeIntervalSince1970: p.0 / 1000)), y: .value("Value", p.1)).foregroundStyle(c) }
        } else {
          LineMark(x: .value("X", p.0), y: .value("Value", p.1)).foregroundStyle(c)
        }
      }
      .chartYScale(domain: .automatic(includesZero: node["includesZero"]?.bool ?? true))
      .chartXAxis(spark ? .hidden : .automatic)
      .chartYAxis(spark ? .hidden : .automatic)
      .frame(height: CGFloat(node["height"]?.double ?? 200))
      if let cap = node["caption"]?.string { Text(cap).font(.caption).foregroundStyle(.secondary) }
    }
  }
}

private struct DisclosureNode: View {
  let node: JSONValue
  @State private var open = false
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Button { withAnimation(.snappy) { open.toggle() } } label: {
        Label(node["label"]?.string ?? "", systemImage: open ? "chevron.up" : "chevron.down")
          .font(.caption.bold()).foregroundStyle(.secondary)
      }
      .buttonStyle(.plain)
      if open { children(node) }
    }
  }
}

private struct SlotNode: View {
  let name: String
  @Environment(\.screenHooks) private var hooks
  var body: some View { hooks.slot(name) }
}

// MARK: Lists

private struct ListNode: View {
  let node: JSONValue
  @EnvironmentObject private var model: ScreenModel
  @EnvironmentObject private var session: CoachSession
  @Environment(\.screenHooks) private var hooks
  @Environment(\.openScreen) private var open
  @State private var search = ""

  var body: some View {
    let list = List {
      ForEach(Array((node["sections"]?.array ?? []).enumerated()), id: \.offset) { i, s in
        Section {
          ForEach(Array(s["rows"]?.array.enumerated() ?? [].enumerated()), id: \.offset) { j, r in
            RowView(row: r, runner: runner)
              .id(r["id"]?.string ?? "\(i)-\(j)")
          }
        } header: {
          if let t = s["title"]?.string { Text(t) }
        } footer: {
          if let f = s["footer"]?.string { Text(f) }
        }
      }
    }
    if let key = node["searchKey"]?.string {
      list
        .searchable(text: $search)
        .onAppear { search = model.stateString(key) ?? node["searchValue"]?.string ?? "" }
        .onChange(of: search) { _, q in model.set(key, .string(q)) }
    } else {
      list
    }
  }

  private var runner: ActionRunner { ActionRunner(model: model, hooks: hooks, open: open, session: session) }
}

private struct RowView: View {
  let row: JSONValue
  let runner: ActionRunner
  @State private var confirming = false

  var body: some View {
    let content = NodeView(node: row["content"] ?? .null)
    Group {
      if let tap = row["tap"] {
        Button { row["confirm"] != nil ? (confirming = true) : runner.run(tap) } label: {
          HStack {
            content
            if tap["kind"]?.string == "open" {
              Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      } else {
        content
      }
    }
    .swipeActions {
      ForEach(Array((row["swipe"]?.array ?? []).enumerated()), id: \.offset) { _, s in
        Button(s["label"]?.string ?? "", role: s["destructive"]?.bool == true ? .destructive : nil) { runner.run(s["action"]) }
      }
    }
    .confirmationDialog(row["confirm"]?["title"]?.string ?? "", isPresented: $confirming, titleVisibility: .visible) {
      Button(row["confirm"]?["button"]?.string ?? "OK") { runner.run(row["tap"]) }
    }
  }
}
