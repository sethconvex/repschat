import Combine
import ConvexMobile
import Foundation

/// Sign-in the way ar2kit does it: type your email. An address with a passkey signs in with
/// Face ID. Any other gets a 6-digit code by email (the email's button opens the app with the
/// code filled in); a new address then makes a passkey, so next time it's just Face ID.
@MainActor
final class AuthModel: ObservableObject {
  enum Status { case loading, signedOut, signedIn }
  enum Step: Equatable {
    case email
    case code(email: String)
    case newPasskey(email: String, ticket: String)
    case passkeyFailed(email: String, message: String)
  }

  @Published var status: Status = .loading
  @Published var step: Step = .email
  @Published var error: String?
  @Published var busy = false
  /// Filled when the emailed link opens the app.
  @Published var linkedCode: String?
  /// The last code sent for checking, so the same code isn't checked twice.
  private var lastVerified: String?

  private let passkeys = Passkeys()
  private var cancellables = Set<AnyCancellable>()

  init() {
    Backend.client.authState
      .receive(on: DispatchQueue.main)
      .sink { [weak self] state in
        guard let self else { return }
        switch state {
        case .authenticated: self.status = .signedIn
        case .unauthenticated: self.status = .signedOut
        case .loading: if self.status != .signedIn { self.status = .loading }
        }
      }
      .store(in: &cancellables)
    Task {
      if Keychain.load() == nil {
        status = .signedOut
      } else if case .failure = await Backend.client.loginFromCache() {
        status = .signedOut
      }
    }
  }

  // MARK: Wire types

  private struct SignInResult: Decodable {
    let status: String
    let tokens: TokenBundle?
    let userError: JSONValue?
  }
  private struct StartPasskey: Decodable {
    let success: Bool
    let step: String?
    let options: JSONValue?
    let userError: JSONValue?
  }
  private struct Verify: Decodable {
    let ok: Bool
    let ticket: String?
    let next: String?
    let error: String?
  }

  // MARK: Flows

  /// "Continue" after typing an email.
  func submit(email raw: String) async {
    let email = raw.trimmed.lowercased()
    await run {
      let next: String = try await Backend.anon.queryOnce("auth:emailStep", ["email": email])
      if next == "passkey" {
        do {
          try await self.signInWithPasskey(email: email)
        } catch Passkeys.PasskeyError.cancelled {
          self.step = .passkeyFailed(email: email, message: "No passkey was used.")
        } catch {
          self.step = .passkeyFailed(email: email, message: error.localizedDescription)
        }
      } else {
        try await self.sendCode(email: email)
      }
    }
  }

  func sendCode(email: String) async throws {
    try await Backend.anon.mutation("auth:sendEmailCode", with: ["email": email])
    lastVerified = nil
    step = .code(email: email)
  }

  func resendCode(email: String) async {
    await run { try await self.sendCode(email: email) }
  }

  func verify(email: String, code: String) async {
    // A code is checked once: the emailed link and the code box can both fire.
    guard case .code = step, !busy else { return }
    let digits = code.filter(\.isNumber)
    guard digits != lastVerified else { return }
    lastVerified = digits
    await run {
      let r: Verify = try await Backend.anon.mutation(
        "auth:verifyEmailCode", with: ["email": email, "code": code])
      guard r.ok, let ticket = r.ticket else {
        self.lastVerified = nil
        throw AuthError.server(r.error ?? "That code didn't work.")
      }
      if r.next == "signin" {
        try await self.signIn(ticket: ticket, email: email)
      } else {
        self.step = .newPasskey(email: email, ticket: ticket)
      }
    }
  }

  /// A new address: make a passkey named with it, then prove the address with the ticket.
  func makePasskey(email: String, ticket: String) async {
    await run {
      let start: StartPasskey = try await Backend.anon.mutation(
        "auth:startSignInWithUsernamePasskey", with: ["username": email])
      guard start.success, start.step == "register", let options = start.options?.any as? [String: Any] else {
        throw AuthError.server(Self.message(start.userError) ?? "Couldn't start a passkey.")
      }
      let response = try await self.passkeys.register(options: options)
      let r: SignInResult = try await Backend.anon.mutation(
        "auth:finishSignUpWithUsernamePasskey", with: ["username": email, "response": response.convex])
      try await self.finish(r)
      try await Backend.client.run("auth:claimEmail", with: ["email": email, "ticket": ticket])
    }
  }

  /// "Not now": sign in with the ticket, no passkey.
  func skipPasskey(email: String, ticket: String) async {
    await run { try await self.signIn(ticket: ticket, email: email) }
  }

  /// Delete the account and everything in it (account.deleteAccount), then sign out here.
  func deleteAccount() async {
    try? await Backend.client.run("account:deleteAccount")
    Keychain.clear()
    await signOut()
  }

  /// Try it without an account: a demo account, like the homepage's button.
  func tryWithoutAccount() async {
    await run {
      let r: SignInResult = try await Backend.anon.mutation("auth:signInDemo", with: [:])
      try await self.finish(r)
    }
  }

  func signOut() async {
    await Backend.client.logout()
    step = .email
    status = .signedOut
  }

  func startOver() {
    lastVerified = nil
    step = .email
    error = nil
    linkedCode = nil
  }

  /// repschat://signin?c=123456&e=you@x.com, or the universal link https://reps.chat/signin#c=...&e=...
  func handle(url: URL) {
    var items: [URLQueryItem] = []
    if let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems { items += q }
    if let fragment = url.fragment, let f = URLComponents(string: "?" + fragment)?.queryItems { items += f }
    guard let code = items.first(where: { $0.name == "c" })?.value else { return }
    let email = items.first(where: { $0.name == "e" })?.value ?? {
      if case .code(let e) = step { return e }
      return ""
    }()
    guard !email.isEmpty, status != .signedIn else { return }
    step = .code(email: email)
    linkedCode = code
    Task { await verify(email: email, code: code) }
  }

  // MARK: Helpers

  private func signInWithPasskey(email: String) async throws {
    let start: StartPasskey = try await Backend.anon.mutation(
      "auth:startSignInWithUsernamePasskey", with: ["username": email])
    guard start.success, start.step == "authenticate", let options = start.options?.any as? [String: Any] else {
      throw AuthError.server(Self.message(start.userError) ?? "Couldn't start the passkey sign-in.")
    }
    let response = try await passkeys.assert(options: options)
    let r: SignInResult = try await Backend.anon.mutation(
      "auth:finishSignInWithUsernamePasskey", with: ["response": response.convex])
    try await finish(r)
  }

  /// Sign in with Apple: the server checks Apple's identity token (appleSignIn.verify), then a
  /// one-time ticket signs in.
  func signInWithApple(identityToken: String, nonce: String, name: String?) async {
    await run {
      var args: [String: ConvexEncodable?] = ["identityToken": identityToken, "nonce": nonce]
      if let name, !name.isEmpty { args["name"] = name }
      let ticket: String = try await Backend.anon.action("appleSignIn:verify", with: args)
      let r: SignInResult = try await Backend.anon.mutation("auth:signInWithAppleTicket", with: ["ticket": ticket])
      try await self.finish(r)
    }
  }

  func appleFailed(_ message: String) { error = message }

  private func signIn(ticket: String, email: String) async throws {
    let r: SignInResult = try await Backend.anon.mutation(
      "auth:signInWithEmailTicket", with: ["email": email, "ticket": ticket])
    try await finish(r)
  }

  private func finish(_ r: SignInResult) async throws {
    guard r.status == "complete", let tokens = r.tokens else {
      throw AuthError.server(Self.message(r.userError) ?? "Sign-in didn't finish.")
    }
    Backend.auth.pending = tokens
    if case .failure(let e) = await Backend.client.login() { throw e }
    step = .email
    linkedCode = nil
    status = .signedIn
  }

  private func run(_ body: @escaping () async throws -> Void) async {
    busy = true
    error = nil
    defer { busy = false }
    do { try await body() } catch { self.error = Self.describe(error) }
  }

  static func describe(_ error: Error) -> String {
    if let e = error as? ClientError {
      switch e {
      case .ConvexError(let data):
        // ConvexError("...") arrives as a JSON string.
        if let d = data.data(using: .utf8), let s = try? JSONDecoder().decode(String.self, from: d) { return s }
        return data
      case .ServerError: return "The server had a problem. Try again."
      case .InternalError: return "Couldn't connect. Check your internet."
      }
    }
    return error.localizedDescription
  }

  private static func message(_ userError: JSONValue?) -> String? {
    guard case .object(let o)? = userError, case .string(let code)? = o["error"] else { return nil }
    switch code {
    case "USERNAME_TAKEN": return "That email already has an account. Use an email code."
    case "UNKNOWN_CREDENTIAL": return "This passkey isn't registered here."
    case "PASSKEY_ALREADY_REGISTERED": return "This phone already has a passkey here."
    default: return "Something went wrong (\(code))."
    }
  }
}

extension JSONValue {
  /// As Foundation types ([String: Any], [Any], String, Double, Bool, NSNull).
  var any: Any {
    switch self {
    case .null: return NSNull()
    case .bool(let b): return b
    case .number(let n): return n
    case .string(let s): return s
    case .array(let a): return a.map(\.any)
    case .object(let o): return o.mapValues(\.any)
    }
  }
}

extension ConvexClient {
  /// The current result of a query, once.
  func queryOnce<T: Decodable>(_ name: String, _ args: [String: ConvexEncodable?]? = nil) async throws -> T {
    for try await value in subscribe(to: name, with: args, yielding: T.self).values {
      return value
    }
    throw AuthError.server("No answer from the server.")
  }
}

extension String {
  var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
