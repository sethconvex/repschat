import Foundation

/// Tells the coach's own voice, picked up by the mic, apart from the user's words
/// (Listener.userPart in Voice.swift). The recognizer's copy of a coach line is rarely exact: it
/// writes "56" where the line said "fifty-six", hears "Text when you finish" for "Say done when
/// you finish", and "steps" for "sets". Matching only exact words let those through as the
/// user's turn, and the coach answered itself.
enum EchoText {
  /// Lowercase words, one spelling each: numbers spelled out, no possessive or plural s.
  static func words(_ s: String) -> [String] {
    s.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
      .split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" })
      .flatMap { spelled(String($0)) }
      .map(root)
  }

  /// "56" as "fifty six", "14th" as "fourteen", so the mic's digits match the reply's words.
  private static func spelled(_ w: String) -> [String] {
    let digits = w.prefix(while: \.isNumber)
    guard !digits.isEmpty, let n = Int(digits), w.dropFirst(digits.count).allSatisfy(\.isLetter) else { return [w] }
    let f = NumberFormatter()
    f.locale = Locale(identifier: "en_US")
    f.numberStyle = .spellOut
    guard let s = f.string(from: NSNumber(value: n)) else { return [w] }
    return s.split(whereSeparator: { !$0.isLetter }).map(String.init)
  }

  private static func root(_ w: String) -> String {
    var w = w
    if w.hasSuffix("'s") { w.removeLast(2) }
    w = w.trimmingCharacters(in: CharacterSet(charactersIn: "'"))
    if w.count > 3, w.hasSuffix("s"), !w.hasSuffix("ss") { w.removeLast() }
    return w
  }

  /// A heard word is the coach's word, or the start of it cut off ("alter" for "alternating").
  private static func same(_ heard: String, _ coach: String) -> Bool {
    heard == coach || (heard.count >= 4 && coach.hasPrefix(heard))
  }

  /// What's left of `heard` after the leading part that is the coach's `echo`.
  ///
  /// The echo part follows the coach's words in order, a few words of slack at a time. One stray
  /// word between two of the coach's counts as misheard; two in a row are the user talking. A
  /// stray is only trusted inside at least three of the coach's words, so a reply like "Yes,
  /// start it" to "Ready to start it?" stays the user's.
  static func userPart(_ heard: String, echo: String) -> String {
    let parts = heard.split(separator: " ").map(String.init)
    let coach = words(echo)
    guard !coach.isEmpty else { return heard.trimmingCharacters(in: .whitespacesAndNewlines) }
    var at: Int? = nil
    var end = 0, matched = 0, strays = 0, i = 0
    var lastStray = false
    while i < parts.count {
      let ws = words(parts[i])
      if ws.isEmpty {
        i += 1
        continue
      }
      if let p = find(ws, in: coach, after: at) {
        at = p + ws.count - 1
        matched += ws.count
        lastStray = false
        i += 1
        if strays == 0 || matched >= 3 { end = i }
        continue
      }
      if lastStray || i + 1 >= parts.count { break }
      lastStray = true
      strays += 1
      i += 1
    }
    return parts[end...].joined(separator: " ")
  }

  /// Where `ws` sits in `coach` shortly after position `after` (anywhere, for the first word).
  private static func find(_ ws: [String], in coach: [String], after: Int?) -> Int? {
    let from = after.map { $0 + 1 } ?? 0
    let to = after.map { min(coach.count - ws.count, $0 + 6) } ?? coach.count - ws.count
    guard from <= to else { return nil }
    for p in from...to where zip(ws, coach[p..<(p + ws.count)]).allSatisfy({ same($0, $1) }) { return p }
    return nil
  }
}
