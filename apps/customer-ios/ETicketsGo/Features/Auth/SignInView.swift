import SwiftUI
import Observation

@MainActor
@Observable
final class SignInViewModel {
    enum Method: String, CaseIterable, Identifiable {
        case email = "Email", mobile = "Mobile"
        var id: String { rawValue }
    }

    /// Sign in or create an account, for both methods (the website's two pages, each with an
    /// Email and a Mobile tab).
    enum Mode { case signIn, signUp }

    var method: Method = .email
    var mode: Mode = .signIn {
        // A tick given on the sign-up form is never carried into a sign-in.
        didSet { if mode == .signIn { smsConsent = false } }
    }

    var fullName = ""
    var email = ""
    var password = ""
    var phone = "" {
        // Asked only for a +1 number; a tick does not survive a change to another country.
        didSet { if !SmsConsent.applies(toPhone: phone) { smsConsent = false } }
    }
    /// The country the number belongs to; the person types only the local part. Defaults to
    /// the iPhone's region (a US phone starts on +1), never to anything about payment.
    var phoneCountry: PhoneCountry = .defaultForDevice() {
        didSet {
            phone = phoneCountry.e164(localNumber)
            if phoneCountry != .us { smsConsent = false }
        }
    }
    /// What is typed in the number field. A full "+…" number is kept as typed.
    var localNumber = "" {
        didSet { phone = phoneCountry.e164(localNumber) }
    }
    var code = ""
    /// The text-message agreement. OFF until the person ticks it, and never inferred from the
    /// number (see `SmsConsent`).
    var smsConsent = false
    private(set) var codeSent = false

    private(set) var isWorking = false
    private(set) var formError: String?
    private(set) var fieldErrors: [String: String] = [:]

    private let auth: AuthStore

    init(auth: AuthStore) { self.auth = auth }

    // Client checks are only those a request needs to be well-formed; the server decides the rest
    // (password strength, reserved addresses, phone normalisation) and its messages are shown.
    var canSubmit: Bool {
        guard !isWorking else { return false }
        switch method {
        case .email:
            let base = Self.looksLikeEmail(email) && !password.isEmpty
            return mode == .signIn ? base : base && fullName.trimmingCharacters(in: .whitespaces).count >= 2
        case .mobile:
            if codeSent { return code.count == 6 && code.allSatisfy(\.isNumber) }
            return Self.looksLikePhone(phone) && (mode == .signIn || validFullName(fullName) != nil)
        }
    }

    /// Whether the mobile sign-up form shows the text-message agreement: as on the website,
    /// only when creating an account, and only for a number that needs it (+1).
    /// As the website (phone-sign-in.tsx `askConsent`): only a US sign-up is asked, because the
    /// registered A2P campaign's opt-in is that box. Canada also needs consent before a booking
    /// text (policy/sms-consent.ts), given in Notification settings, not at sign-up.
    var asksSmsConsent: Bool {
        method == .mobile && mode == .signUp && phoneCountry == .us && SmsConsent.applies(toPhone: phone)
    }

    /// What the mobile form adds to the verify request: nothing on sign-in; on sign-up the name
    /// and the agreement - true only if it was shown AND ticked.
    var phoneSignUp: PhoneSignUp? {
        guard mode == .signUp else { return nil }
        return PhoneSignUp(fullName: fullName, smsConsent: asksSmsConsent && smsConsent)
    }

    func submit() async {
        await run {
            switch method {
            case .email where mode == .signIn:
                try await auth.login(email: email, password: password)
            case .email:
                try await auth.register(RegistrationForm(fullName: fullName, email: email, password: password))
            case .mobile where !codeSent:
                try await auth.requestPhoneCode(phone: phone)
                codeSent = true
            case .mobile:
                try await auth.verifyPhoneCode(phone: phone, code: code, signUp: phoneSignUp)
            }
        }
        if fieldErrors.isEmpty, formError == nil { password = "" }
    }

    func changeNumber() {
        codeSent = false
        code = ""
        formError = nil
    }

    func error(for field: String) -> String? { fieldErrors[field] }

    private func run(_ action: () async throws -> Void) async {
        isWorking = true
        formError = nil
        fieldErrors = [:]
        defer { isWorking = false }
        do {
            try await action()
        } catch let error as AuthError {
            formError = error.userMessage
        } catch let APIError.server(_, _, message, fields) where !fields.isEmpty {
            fieldErrors = fields.compactMapValues(\.first)
            if fieldErrors.keys.allSatisfy({ !["email", "password", "fullName", "phone", "code"].contains($0) }) {
                formError = message
            }
        } catch {
            formError = error.userMessage
        }
    }

    static func looksLikeEmail(_ value: String) -> Bool {
        let parts = value.trimmingCharacters(in: .whitespaces).split(separator: "@")
        return parts.count == 2 && parts[1].contains(".") && !parts[0].isEmpty
    }

    /// The API refuses a bare national number (it cannot tell India from the US), so the
    /// country code is required: "+" then 6–19 digits.
    static func looksLikePhone(_ value: String) -> Bool {
        let compact = value.filter { !$0.isWhitespace && $0 != "-" }
        return compact.first == "+" && (7...20).contains(compact.count) && compact.dropFirst().allSatisfy(\.isNumber)
    }
}

/// The countries phone sign-in serves (GET /capabilities `phoneSignInCountries`: IN, US, CA).
enum PhoneCountry: String, CaseIterable, Identifiable, Sendable {
    case us = "US", india = "IN", canada = "CA"

    var id: String { rawValue }
    var dialCode: String { self == .india ? "+91" : "+1" }
    var name: String {
        switch self {
        case .us: "United States"
        case .india: "India"
        case .canada: "Canada"
        }
    }
    var label: String { "\(name) \(dialCode)" }
    var example: String { self == .india ? "98765 43210" : "201 555 0123" }

    /// "+1" + digits, or the typed value when it already starts with "+".
    func e164(_ typed: String) -> String {
        let trimmed = typed.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("+") { return trimmed }
        let digits = trimmed.filter(\.isNumber)
        return digits.isEmpty ? "" : dialCode + digits
    }

    static func defaultForDevice(_ region: String? = Locale.current.region?.identifier) -> PhoneCountry {
        switch region {
        case "IN": .india
        case "CA": .canada
        default: .us
        }
    }
}

struct SignInView: View {
    @Environment(AppContainer.self) private var container
    @Environment(\.dismiss) private var dismiss
    @State private var model: SignInViewModel?
    @FocusState private var focus: Field?

    private enum Field: Hashable { case name, email, password, phone, code }

    var body: some View {
        NavigationStack {
            Group {
                if let model { form(model) }
            }
            .scrollContentBackground(.hidden)
            .etgScreenBackground()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        .task {
            if model == nil { model = SignInViewModel(auth: container.auth) }
        }
    }

    /// "By continuing, you agree to the Terms of Service and Privacy Policy", with both as links
    /// to the website's pages (the MOCK build has no web host and links to production).
    static func legalNotice(webHost: String?) -> AttributedString {
        let host = webHost ?? "eticketsgo.com"
        let markdown = "By continuing, you agree to the [Terms of Service](https://\(host)/terms) and acknowledge the [Privacy Policy](https://\(host)/privacy)."
        return (try? AttributedString(markdown: markdown)) ?? AttributedString(markdown)
    }

    private var title: String {
        guard let model else { return "Sign in" }
        return model.mode == .signUp ? "Create account" : "Sign in"
    }

    private func form(_ model: SignInViewModel) -> some View {
        @Bindable var model = model
        return Form {
            Section {
                Picker("Sign in with", selection: $model.method) {
                    ForEach(SignInViewModel.Method.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())

            switch model.method {
            case .email: emailFields(model)
            case .mobile: mobileFields(model)
            }

            if let error = model.formError {
                Section {
                    Label(error, systemImage: "exclamationmark.circle")
                        .foregroundStyle(ETGColor.critical)
                        .font(ETGFont.subheadline)
                        .accessibilityAddTraits(.isStaticText)
                }
            }

            Section {
                Button {
                    Task { await model.submit() }
                } label: {
                    HStack(spacing: ETGSpace.sm) {
                        if model.isWorking { ProgressView().tint(ETGColor.onAction) }
                        Text(submitTitle(model))
                    }
                }
                .buttonStyle(.etgPrimary)
                .disabled(!model.canSubmit)
                .accessibilityIdentifier("signIn.submit")
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())

                if !(model.method == .mobile && model.codeSent) {
                    Button(model.mode == .signIn ? "New here? Create an account" : "Have an account? Sign in") {
                        model.mode = model.mode == .signIn ? .signUp : .signIn
                    }
                    .font(ETGFont.subheadline.weight(.semibold))
                    .foregroundStyle(ETGColor.ink)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
            }

            // The terms and privacy policy, reachable before an account is made (App Review 5.1.1(i)).
            Section {
                Text(Self.legalNotice(webHost: container.configuration.webHost))
                    .font(ETGFont.caption)
                    .foregroundStyle(ETGColor.muted)
                    .tint(ETGColor.ink)
                    .accessibilityIdentifier("signIn.legal")
            }
            .listRowBackground(Color.clear)

            if container.configuration.environment == .mock {
                Section("Sample data") {
                    Text("Email \(MockAuthService.demoEmail), password \(MockAuthService.demoPassword). Mobile code \(MockAuthService.demoOTP).")
                        .font(ETGFont.caption)
                        .foregroundStyle(ETGColor.muted)
                        .textSelection(.enabled)
                }
            }
        }
    }

    @ViewBuilder
    private func emailFields(_ model: SignInViewModel) -> some View {
        @Bindable var model = model
        Section {
            if model.mode == .signUp {
                field("Full name", error: model.error(for: "fullName")) {
                    TextField("Full name", text: $model.fullName)
                        .textContentType(.name)
                        .submitLabel(.next)
                        .focused($focus, equals: .name)
                        .onSubmit { focus = .email }
                }
            }
            field("Email", error: model.error(for: "email")) {
                // An explicit prompt: a bare email placeholder is styled as a link.
                TextField("Email", text: $model.email, prompt: Text(verbatim: "you@example.com").foregroundStyle(ETGColor.muted))
                    .textContentType(.username)
                    .accessibilityIdentifier("signIn.email")
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focus, equals: .email)
                    .onSubmit { focus = .password }
            }
            field("Password", error: model.error(for: "password")) {
                SecureField(model.mode == .signUp ? "At least 10 characters" : "Password", text: $model.password)
                    .textContentType(model.mode == .signUp ? .newPassword : .password)
                    .accessibilityIdentifier("signIn.password")
                    .submitLabel(.go)
                    .focused($focus, equals: .password)
                    .onSubmit { if model.canSubmit { Task { await model.submit() } } }
            }
            // Reset happens on the website, as on Android (login.tsx): the emailed link opens there.
            if model.mode == .signIn,
               let reset = URL(string: "https://\(container.configuration.webHost ?? "eticketsgo.com")/forgot-password") {
                Link("Forgot your password?", destination: reset)
                    .font(ETGFont.subheadline.weight(.semibold))
                    .foregroundStyle(ETGColor.ink)
                    .accessibilityHint("Opens in your browser")
                    .accessibilityIdentifier("signIn.forgotPassword")
            }
        }
    }

    @ViewBuilder
    private func mobileFields(_ model: SignInViewModel) -> some View {
        @Bindable var model = model
        Section {
            if model.mode == .signUp {
                field("Full name", error: model.error(for: "fullName")) {
                    TextField("Full name", text: $model.fullName)
                        .textContentType(.name)
                        .disabled(model.codeSent)
                        .focused($focus, equals: .name)
                }
            }
            Picker("Country", selection: $model.phoneCountry) {
                ForEach(PhoneCountry.allCases) { Text($0.label).tag($0) }
            }
            .disabled(model.codeSent)
            .accessibilityIdentifier("signIn.country")
            field("Mobile number", error: model.error(for: "phone")) {
                HStack(spacing: ETGSpace.sm) {
                    Text(model.phoneCountry.dialCode)
                        .foregroundStyle(ETGColor.inkSecondary)
                        .monospacedDigit()
                    TextField("Mobile number", text: $model.localNumber,
                              prompt: Text(verbatim: model.phoneCountry.example).foregroundStyle(ETGColor.muted))
                        .textContentType(.telephoneNumber)
                        .keyboardType(.phonePad)
                        .disabled(model.codeSent)
                        .focused($focus, equals: .phone)
                        .accessibilityIdentifier("signIn.phone")
                }
            }
            if model.codeSent {
                field("6-digit code", error: model.error(for: "code")) {
                    TextField("123456", text: $model.code)
                        .textContentType(.oneTimeCode)
                        .keyboardType(.numberPad)
                        .focused($focus, equals: .code)
                }
                Button("Use a different number") { model.changeNumber() }
                    .font(ETGFont.subheadline)
                    .foregroundStyle(ETGColor.ink)
            }
        } footer: {
            Text(model.codeSent
                 ? "We sent a code to \(model.phone). It can take a minute to arrive."
                 : "We'll text you a sign-in code; standard rates may apply.")
        }
        if model.asksSmsConsent && !model.codeSent {
            smsConsentSection(model)
        }
    }

    /// Optional, off by default, and its own question: separate from the terms and from any
    /// marketing. The registered wording sits with the control, so the person can read what
    /// they are agreeing to without leaving the form.
    private func smsConsentSection(_ model: SignInViewModel) -> some View {
        Section {
            Button {
                model.smsConsent.toggle()
            } label: {
                HStack(alignment: .top, spacing: ETGSpace.sm) {
                    Image(systemName: model.smsConsent ? "checkmark.square.fill" : "square")
                        .font(.title3)
                        .foregroundStyle(ETGColor.ink)
                        .accessibilityHidden(true)
                    Text(SmsConsent.disclosure)
                        .font(ETGFont.subheadline)
                        .foregroundStyle(ETGColor.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("signIn.smsConsent")
            .accessibilityAddTraits(model.smsConsent ? [.isSelected] : [])
            .accessibilityValue(model.smsConsent ? "Checked" : "Not checked")
            .accessibilityHint("Optional. Double-tap to agree or to stop agreeing.")
            SmsConsentLinks(webHost: container.configuration.webHost)
        }
    }

    private func field<Content: View>(_ label: String, error: String?, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.xs) {
            Text(label).font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.muted)
            content()
                .font(ETGFont.body)
                .accessibilityLabel(label)
                .accessibilityHint(error ?? "")
            if let error {
                Text(error).font(ETGFont.caption).foregroundStyle(ETGColor.critical)
            }
        }
        .padding(.vertical, 2)
    }

    private func submitTitle(_ model: SignInViewModel) -> String {
        switch model.method {
        case .email: return model.mode == .signIn ? "Sign in" : "Create account"
        case .mobile:
            guard model.codeSent else { return "Send code" }
            return model.mode == .signUp ? "Verify and create account" : "Verify and sign in"
        }
    }
}

/// "See our Terms & Conditions and Privacy Policy." with the website's pages, as beside the
/// disclosure on the website.
struct SmsConsentLinks: View {
    let webHost: String?

    var body: some View {
        let host = webHost ?? "eticketsgo.com"
        Text(.init("See our [Terms & Conditions](https://\(host)/terms) and [Privacy Policy](https://\(host)/privacy)."))
            .font(ETGFont.caption)
            .foregroundStyle(ETGColor.muted)
            .tint(ETGColor.ink)
    }
}

#Preview {
    SignInView()
        .environment(AppContainer.preview)
}
