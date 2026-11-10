import AuthenticationServices
import ConvexMobile
import UIKit

/// Native passkeys for reps.chat (the app has the webcredentials:reps.chat entitlement and
/// reps.chat serves the association file). Takes the WebAuthn options JSON that Convex Auth v2's
/// username-passkey method returns and gives back the response JSON its finish mutations take.
@MainActor
final class Passkeys: NSObject, ASAuthorizationControllerDelegate,
  ASAuthorizationControllerPresentationContextProviding
{
  static let rpId = "reps.chat"

  enum PasskeyError: LocalizedError {
    case cancelled, failed(String)
    var errorDescription: String? {
      switch self {
      case .cancelled: return "No passkey was used."
      case .failed(let m): return m
      }
    }
  }

  private var continuation: CheckedContinuation<[String: ConvexEncodableValue], Error>?
  private var controller: ASAuthorizationController?

  /// Make a new passkey. `options` is PublicKeyCredentialCreationOptionsJSON.
  func register(options: [String: Any]) async throws -> [String: ConvexEncodableValue] {
    guard let challenge = (options["challenge"] as? String).flatMap(Data.init(base64URL:)),
      let user = options["user"] as? [String: Any],
      let userId = (user["id"] as? String).flatMap(Data.init(base64URL:)),
      let name = user["name"] as? String
    else { throw PasskeyError.failed("The passkey request was malformed.") }
    let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: Self.rpId)
    let request = provider.createCredentialRegistrationRequest(challenge: challenge, name: name, userID: userId)
    return try await perform(request)
  }

  /// Use an existing passkey. `options` is PublicKeyCredentialRequestOptionsJSON.
  func assert(options: [String: Any]) async throws -> [String: ConvexEncodableValue] {
    guard let challenge = (options["challenge"] as? String).flatMap(Data.init(base64URL:)) else {
      throw PasskeyError.failed("The passkey request was malformed.")
    }
    let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: Self.rpId)
    let request = provider.createCredentialAssertionRequest(challenge: challenge)
    let allow = (options["allowCredentials"] as? [[String: Any]] ?? [])
      .compactMap { ($0["id"] as? String).flatMap(Data.init(base64URL:)) }
    request.allowedCredentials = allow.map { ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: $0) }
    request.userVerificationPreference = .required
    return try await perform(request)
  }

  private func perform(_ request: ASAuthorizationRequest) async throws -> [String: ConvexEncodableValue] {
    continuation?.resume(throwing: PasskeyError.cancelled)
    return try await withCheckedThrowingContinuation { c in
      continuation = c
      let controller = ASAuthorizationController(authorizationRequests: [request])
      controller.delegate = self
      controller.presentationContextProvider = self
      self.controller = controller
      controller.performRequests()
    }
  }

  private func finish(_ result: Result<[String: ConvexEncodableValue], Error>) {
    let c = continuation
    continuation = nil
    controller = nil
    c?.resume(with: result)
  }

  nonisolated func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
    MainActor.assumeIsolated {
      UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first ?? UIWindow()
    }
  }

  nonisolated func authorizationController(
    controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization
  ) {
    MainActor.assumeIsolated {
      switch authorization.credential {
      case let c as ASAuthorizationPlatformPublicKeyCredentialRegistration:
        guard let att = c.rawAttestationObject else {
          finish(.failure(PasskeyError.failed("The passkey wasn't created.")))
          return
        }
        let id = c.credentialID.base64URL
        finish(
          .success([
            "id": .string(id), "rawId": .string(id), "type": .string("public-key"),
            "clientExtensionResults": .object([:]),
            "response": .object([
              "clientDataJSON": .string(c.rawClientDataJSON.base64URL),
              "attestationObject": .string(att.base64URL),
              "transports": .array([.string("internal"), .string("hybrid")]),
            ]),
          ]))
      case let c as ASAuthorizationPlatformPublicKeyCredentialAssertion:
        let id = c.credentialID.base64URL
        finish(
          .success([
            "id": .string(id), "rawId": .string(id), "type": .string("public-key"),
            "clientExtensionResults": .object([:]),
            "response": .object([
              "clientDataJSON": .string(c.rawClientDataJSON.base64URL),
              "authenticatorData": .string(c.rawAuthenticatorData.base64URL),
              "signature": .string(c.signature.base64URL),
              "userHandle": .string(c.userID.base64URL),
            ]),
          ]))
      default:
        finish(.failure(PasskeyError.failed("That passkey type isn't supported.")))
      }
    }
  }

  nonisolated func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
    MainActor.assumeIsolated {
      NSLog("Coach passkey error: %@", String(describing: error))
      if (error as? ASAuthorizationError)?.code == .canceled {
        finish(.failure(PasskeyError.cancelled))
      } else {
        finish(.failure(PasskeyError.failed("Your passkey didn't work. You can use an email code instead.")))
      }
    }
  }
}

/// A JSON value that can be sent as a Convex argument (nested objects and arrays included).
indirect enum ConvexEncodableValue {
  case string(String), number(Double), bool(Bool), array([ConvexEncodableValue]), object([String: ConvexEncodableValue])

  var convex: ConvexEncodable? {
    switch self {
    case .string(let s): return s
    case .number(let n): return n
    case .bool(let b): return b
    case .array(let a): return a.map(\.convex) as [ConvexEncodable?]
    case .object(let o): return o.mapValues(\.convex) as [String: ConvexEncodable?]
    }
  }
}

extension Dictionary where Key == String, Value == ConvexEncodableValue {
  var convex: [String: ConvexEncodable?] { mapValues(\.convex) }
}

extension Data {
  init?(base64URL s: String) {
    var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while b.count % 4 != 0 { b += "=" }
    self.init(base64Encoded: b)
  }

  var base64URL: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}
