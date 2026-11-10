import SwiftUI

struct AuthView: View {
  @EnvironmentObject var auth: AuthModel
  @State private var email = ""
  @State private var code = ""
  @FocusState private var codeFocused: Bool

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 8) {
          Text("Coach").font(.system(size: 44, weight: .bold))
          Text("Talk to it between sets. It times, logs, and plans.")
            .foregroundStyle(.secondary)
        }
        .padding(.top, 60)

        switch auth.step {
        case .email: emailForm
        case .code(let e): codeForm(e)
        case .newPasskey(let e, let ticket): newPasskey(e, ticket)
        case .passkeyFailed(let e, let message): passkeyFailed(e, message)
        }

        if let error = auth.error {
          Text(error).foregroundStyle(.red).font(.callout)
        }
      }
      .padding(.horizontal, 24)
    }
    .background(Color.black)
    .onChange(of: auth.linkedCode) { _, c in if let c { code = c } }
  }

  private var emailForm: some View {
    VStack(alignment: .leading, spacing: 14) {
      TextField("Email", text: $email)
        .textContentType(.username)
        .keyboardType(.emailAddress)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.continue)
        .onSubmit { Task { await auth.submit(email: email) } }
        .field()
      primary(auth.busy ? nil : "Continue", disabled: email.trimmed.isEmpty) {
        await auth.submit(email: email)
      }
      Text("Have a passkey? Face ID signs you in. Otherwise we email you a code.")
        .font(.footnote).foregroundStyle(.secondary)
    }
  }

  private func codeForm(_ e: String) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Check your email").font(.title2.bold())
      Text("We sent a 6-digit code to \(e). Tap the button in the email, or type the code.")
        .foregroundStyle(.secondary)
      TextField("123456", text: $code)
        .textContentType(.oneTimeCode)
        .keyboardType(.numberPad)
        .font(.system(size: 28, weight: .bold, design: .monospaced))
        .focused($codeFocused)
        .onChange(of: code) { _, c in
          if c.filter(\.isNumber).count == 6 { Task { await auth.verify(email: e, code: c) } }
        }
        .field()
      primary(auth.busy ? nil : "Continue", disabled: code.filter(\.isNumber).count != 6) {
        await auth.verify(email: e, code: code)
      }
      HStack {
        Button("Send a new code") { Task { await auth.resendCode(email: e) } }
        Spacer()
        Button("Different email") { auth.startOver() }
      }
      .font(.callout)
    }
    .onAppear { codeFocused = true }
  }

  private func newPasskey(_ e: String, _ ticket: String) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("One more step").font(.title2.bold())
      Text("Make a passkey for \(e), so next time you sign in with Face ID instead of a code.")
        .foregroundStyle(.secondary)
      primary(auth.busy ? nil : "Make a passkey", disabled: false) {
        await auth.makePasskey(email: e, ticket: ticket)
      }
      Button("Not now") { Task { await auth.skipPasskey(email: e, ticket: ticket) } }
        .font(.callout)
        .disabled(auth.busy)
    }
  }

  private func passkeyFailed(_ e: String, _ message: String) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Sign in").font(.title2.bold())
      Text("\(message) You can get a code by email instead.").foregroundStyle(.secondary)
      primary(auth.busy ? nil : "Email me a code", disabled: false) {
        await auth.resendCode(email: e)
      }
      HStack {
        Button("Try the passkey again") { Task { await auth.submit(email: e) } }
        Spacer()
        Button("Different email") { auth.startOver() }
      }
      .font(.callout)
    }
  }

  private func primary(_ title: String?, disabled: Bool, action: @escaping () async -> Void) -> some View {
    Button {
      Task { await action() }
    } label: {
      Group {
        if let title { Text(title) } else { ProgressView() }
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 6)
    }
    .buttonStyle(.borderedProminent)
    .disabled(disabled || auth.busy)
  }
}

extension View {
  func field() -> some View {
    padding(14)
      .background(Color.card, in: RoundedRectangle(cornerRadius: 12))
  }
}
