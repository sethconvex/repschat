import Combine
import ConvexMobile
import Foundation
import Security

/// The session tokens Convex Auth v2 mints on sign-in and on refresh.
struct TokenBundle: Codable {
  let accessToken: String
  let refreshToken: String
  let refreshTokenExpiresAt: Double
  let userId: String
}

enum AuthError: LocalizedError {
  case noSession
  case server(String)

  var errorDescription: String? {
    switch self {
    case .noSession: return "You're signed out."
    case .server(let message): return message
    }
  }
}

// MARK: - Keychain

enum Keychain {
  private static let service = "com.magicseth.repschat.session"

  static func save(_ bundle: TokenBundle) {
    guard let data = try? JSONEncoder().encode(bundle) else { return }
    clear()
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
      kSecValueData as String: data,
    ]
    SecItemAdd(query as CFDictionary, nil)
  }

  static func load() -> TokenBundle? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data
    else { return nil }
    return try? JSONDecoder().decode(TokenBundle.self, from: data)
  }

  static func clear() {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
    ]
    SecItemDelete(query as CFDictionary)
  }
}

// MARK: - Auth provider

/// Rotates the refresh token one call at a time. Presenting a superseded refresh token revokes the
/// session, so two refreshes must never race with the same token.
actor SessionRefresher {
  private let anon: ConvexClient
  init(anon: ConvexClient) { self.anon = anon }

  private struct RefreshResult: Decodable {
    let kind: String
    let tokens: TokenBundle?
  }

  func validBundle(minLeft: TimeInterval = 60) async throws -> TokenBundle {
    guard let stored = Keychain.load() else { throw AuthError.noSession }
    // Reuse the access token while it has a minute left (or `minLeft`).
    if let exp = jwtExpiry(stored.accessToken), exp > Date().addingTimeInterval(minLeft) {
      return stored
    }
    let result: RefreshResult
    do {
      result = try await anon.mutation(
        "auth:refreshSession", with: ["refreshToken": stored.refreshToken])
    } catch {
      // Offline: keep the stored session so cached query results still show. The client asks
      // again for a valid token when it reconnects.
      return stored
    }
    guard result.kind == "rotated", let tokens = result.tokens else {
      Keychain.clear()
      throw AuthError.noSession
    }
    Keychain.save(tokens)
    return tokens
  }
}

func jwtExpiry(_ jwt: String) -> Date? {
  let parts = jwt.split(separator: ".")
  guard parts.count == 3 else { return nil }
  var b64 = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(
    of: "_", with: "/")
  while b64.count % 4 != 0 { b64 += "=" }
  guard let data = Data(base64Encoded: b64),
    let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let exp = obj["exp"] as? Double
  else { return nil }
  return Date(timeIntervalSince1970: exp)
}

/// Bridges Convex Auth v2 (email + password, tokens from plain mutations) to ConvexMobile.
final class RepsAuthProvider: AuthProvider {
  typealias T = TokenBundle

  private let anon: ConvexClient
  private let refresher: SessionRefresher
  /// Tokens from a sign-in that just happened, handed over by `login`.
  var pending: TokenBundle?

  init(anon: ConvexClient) {
    self.anon = anon
    self.refresher = SessionRefresher(anon: anon)
  }

  func login(onIdToken: @Sendable @escaping (String?) -> Void) async throws -> TokenBundle {
    guard let bundle = pending else { throw AuthError.noSession }
    pending = nil
    Keychain.save(bundle)
    return bundle
  }

  func loginFromCache(onIdToken: @Sendable @escaping (String?) -> Void) async throws -> TokenBundle
  {
    try await refresher.validBundle()
  }

  func logout() async throws {
    if let bundle = Keychain.load() {
      try? await anon.mutation("auth:signOut", with: ["refreshToken": bundle.refreshToken])
    }
    Keychain.clear()
  }

  func extractIdToken(from authResult: TokenBundle) -> String { authResult.accessToken }

  /// An access token for a plain HTTP request to the deployment (Voice.swift, SpeechFetcher).
  /// One request needs only a few seconds of it, so it isn't refreshed as eagerly.
  func accessToken() async -> String? {
    try? await refresher.validBundle(minLeft: 15).accessToken
  }
}

// MARK: - Backend

let convexURL: String =
  (Bundle.main.object(forInfoDictionaryKey: "CoachConvexURL") as? String)
  ?? "https://grand-loris-783.convex.cloud"

/// The deployment's HTTP actions (convex/http.ts).
let convexSiteURL = convexURL.replacingOccurrences(of: ".convex.cloud", with: ".convex.site")

/// The app's Convex clients: `client` carries the user's session, `anon` runs the sign-in mutations.
enum Backend {
  static let anon = ConvexClient(deploymentUrl: convexURL)
  static let auth = RepsAuthProvider(anon: anon)
  static let client = ConvexClientWithAuth(
    deploymentUrl: convexURL, authProvider: auth,
    queryCacheDirectory: try? ConvexClient.defaultQueryCacheDirectory(for: convexURL))
}

extension ConvexClient {
  /// A subscription as an async sequence. A failed query (signed in a moment ago and the token
  /// hasn't reached the server, a network blip, a deploy) subscribes again after a pause, so a
  /// screen never stops updating because of one error. It ends only when the caller stops.
  func live<T: Decodable>(_ name: String, _ args: [String: ConvexEncodable?]? = nil, as: T.Type)
    -> AsyncStream<T?>
  {
    AsyncStream { continuation in
      let task = Task {
        var pause: Double = 0.5
        while !Task.isCancelled {
          do {
            for try await value in subscribe(to: name, with: args, yielding: T.self).values {
              pause = 0.5
              continuation.yield(value)
            }
          } catch {
            NSLog("Subscription \(name) failed, retrying in \(pause)s: \(error)")
          }
          try? await Task.sleep(for: .seconds(pause))
          pause = min(pause * 2, 30)
        }
        continuation.finish()
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }
}

/// A function's result, read and thrown away. Any JSON decodes into it.
private struct Discarded: Decodable { init(from decoder: Decoder) throws {} }

extension ConvexClient {
  /// Run a mutation whose result the caller doesn't need. ConvexMobile's result-less
  /// `mutation(_:with:)` decodes the result as `String?`, so a mutation that returns a number or an
  /// object (importBodyWeights returns how many it added) runs and then throws "the data isn't in
  /// the correct format". Every call that ignores the result goes through here instead.
  func run(_ name: String, with args: [String: ConvexEncodable?]? = nil) async throws {
    let _: Discarded = try await mutation(name, with: args)
  }

  /// Run an action whose result the caller doesn't need.
  func runAction(_ name: String, with args: [String: ConvexEncodable?]? = nil) async throws {
    let _: Discarded = try await action(name, with: args)
  }

  func run(
    _ name: String, with args: [String: ConvexEncodable?]? = nil, optimisticUpdate: @escaping OptimisticUpdate
  ) async throws {
    let _: Discarded = try await mutation(name, with: args, optimisticUpdate: optimisticUpdate)
  }
}
