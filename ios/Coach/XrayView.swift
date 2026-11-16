import SwiftUI

/// `xray:forMessage`: every step behind one message, with what the model saw.
struct XrayTurn: Decodable {
  let prompt: String?
  let startAt: Double
  let replyAt: Double?
  let steps: [XrayStep]
}

struct XrayStep: Decodable, Identifiable {
  let _id: String
  let kind: String
  let label: String
  let offsetMs: Double
  let ms: Double?
  let detail: String
  /// A camera look's pictures, as the vision model saw them (skeleton drawn on).
  let pictures: [XrayPicture]?
  var id: String { _id }
  var json: [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(detail.utf8))) as? [String: Any] ?? [:]
  }
}

struct XrayPicture: Decodable, Hashable {
  let url: String
  let secondsAgo: Double
}

/// Everything that went into one coach message: each model call's full context, each write,
/// the speech, with timings from when you spoke.
struct XrayView: View {
  let message: ChatMessage
  @Environment(\.dismiss) var dismiss
  @State private var turn: XrayTurn?
  @State private var loaded = false

  var body: some View {
    NavigationStack {
      List {
        if let turn {
          Section {
            if let p = turn.prompt { LabeledContent("You said", value: p) }
            if let r = turn.replyAt { LabeledContent("Reply after", value: seconds(r - turn.startAt)) }
            LabeledContent("Steps", value: "\(turn.steps.count)")
          }
          if turn.steps.isEmpty {
            Text("Nothing recorded for this message. Turns before the X-ray was added have no trace.")
              .font(.footnote).foregroundStyle(.secondary)
          }
          ForEach(turn.steps) { step in
            Section {
              DisclosureGroup {
                StepDetail(step: step)
              } label: {
                VStack(alignment: .leading, spacing: 2) {
                  Label(step.label, systemImage: icon(step.kind)).font(.subheadline.bold())
                  Text(timing(step)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
              }
              if let pictures = step.pictures, !pictures.isEmpty { LookPictures(pictures: pictures) }
            }
          }
        } else if loaded {
          Text("No X-ray for this message.").foregroundStyle(.secondary)
        } else {
          ProgressView()
        }
      }
      .navigationTitle("X-ray")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
      .task {
        for await value in Backend.client.live("xray:forMessage", ["messageId": message._id], as: XrayTurn?.self) {
          turn = value ?? nil
          loaded = true
        }
      }
    }
  }

  private func timing(_ s: XrayStep) -> String {
    var t = "at +\(seconds(s.offsetMs))"
    if let ms = s.ms { t += " · took \(seconds(ms))" }
    return t
  }

  private func seconds(_ ms: Double) -> String { String(format: "%.2fs", ms / 1000) }

  private func icon(_ kind: String) -> String {
    switch kind {
    case "model": return "brain"
    case "write": return "square.and.pencil"
    case "speech": return "speaker.wave.2"
    default: return "point.3.connected.trianglepath.dotted"
    }
  }
}

private struct StepDetail: View {
  let step: XrayStep

  var body: some View {
    let j = step.json
    switch step.kind {
    case "model": model(j)
    case "write":
      block("Input", pretty(j["input"]))
      block("Result", j["output"] as? String ?? pretty(j["output"]))
      if let e = j["exactlyOnce"] as? String { Text(e).font(.caption).foregroundStyle(.secondary) }
    case "speech":
      block("Text", j["text"] as? String ?? "")
      if let v = j["voiceId"] as? String { LabeledContent("Voice", value: v).font(.caption) }
    default:
      block("Detail", pretty(j))
    }
  }

  @ViewBuilder private func model(_ j: [String: Any]) -> some View {
    let req = j["request"] as? [String: Any] ?? [:]
    let res = j["response"] as? [String: Any] ?? [:]
    let usage = j["usage"] as? [String: Any] ?? [:]
    let msgs = req["messages"] as? [[String: Any]] ?? []
    let tools = req["tools"] as? [String] ?? []
    VStack(alignment: .leading, spacing: 4) {
      if let m = j["model"] as? String { LabeledContent("Model", value: m) }
      if let e = j["effort"] as? String { LabeledContent("Effort", value: e) }
      if let i = usage["inputTokens"] as? Double { LabeledContent("Tokens in / out", value: "\(Int(i)) / \(Int(usage["outputTokens"] as? Double ?? 0))") }
    }
    .font(.caption)
    DisclosureGroup("Instructions + current state") {
      mono(req["system"] as? String ?? "")
    }
    DisclosureGroup("Context: \(msgs.count) messages") {
      ForEach(Array(msgs.enumerated()), id: \.offset) { _, m in
        VStack(alignment: .leading, spacing: 2) {
          Text((m["role"] as? String ?? "").uppercased()).font(.caption2.bold()).foregroundStyle(.secondary)
          mono(m["text"] as? String ?? "")
        }
      }
    }
    DisclosureGroup("Tools offered: \(tools.count)") {
      Text(tools.joined(separator: ", ")).font(.caption)
    }
    if let r = res["reasoning"] as? String, !r.isEmpty { block("Reasoning", r) }
    if let calls = res["toolCalls"] as? [[String: Any]], !calls.isEmpty {
      block("Tool calls", calls.map { "\($0["tool"] as? String ?? "?")(\(compact($0["input"])))" }.joined(separator: "\n"))
    }
    if let results = res["toolResults"] as? [[String: Any]], !results.isEmpty {
      block("Lookups (ran inside the call)", results.map { "\($0["tool"] as? String ?? "?") → \(compact($0["output"]))" }.joined(separator: "\n"))
    }
    if let t = res["text"] as? String, !t.isEmpty { block("Said", t) }
    if let f = res["finishReason"] as? String { LabeledContent("Finish", value: f).font(.caption) }
  }

  private func block(_ title: String, _ text: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.caption.bold()).foregroundStyle(.secondary)
      mono(text)
    }
  }

  private func mono(_ s: String) -> some View {
    Text(s).font(.caption.monospaced()).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
  }

  private func pretty(_ v: Any?) -> String {
    guard let v, JSONSerialization.isValidJSONObject(v),
      let d = try? JSONSerialization.data(withJSONObject: v, options: [.prettyPrinted, .sortedKeys])
    else { return v.map { "\($0)" } ?? "" }
    return String(decoding: d, as: UTF8.self)
  }

  private func compact(_ v: Any?) -> String {
    guard let v else { return "" }
    if let s = v as? String { return s }
    guard JSONSerialization.isValidJSONObject(v), let d = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys])
    else { return "\(v)" }
    return String(decoding: d, as: UTF8.self)
  }
}

/// What a camera look sent the vision model, oldest first; tap one to see it large.
private struct LookPictures: View {
  let pictures: [XrayPicture]
  @State private var open: XrayPicture?

  var body: some View {
    ScrollView(.horizontal) {
      HStack(spacing: 8) {
        ForEach(pictures, id: \.self) { p in
          Button { open = p } label: {
            VStack(spacing: 2) {
              AsyncImage(url: URL(string: p.url)) { $0.resizable().scaledToFit() } placeholder: { ProgressView() }
                .frame(height: 120)
              Text(String(format: "%.0fs ago", p.secondsAgo)).font(.caption2).foregroundStyle(.secondary)
            }
          }
          .buttonStyle(.plain)
        }
      }
    }
    .sheet(item: $open) { p in
      AsyncImage(url: URL(string: p.url)) { $0.resizable().scaledToFit() } placeholder: { ProgressView() }
        .padding()
    }
  }
}

extension XrayPicture: Identifiable { var id: String { url } }
