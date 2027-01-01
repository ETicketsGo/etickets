import Foundation

enum AuthError: Error, Equatable, Sendable {
    /// QA: the identity is not on the approved test-account list. PROD: sign-in is disabled.
    case notPermittedInThisBuild
    /// Back-office account that must complete MFA; the customer app does not support it.
    case mfaRequired

    var userMessage: String {
        switch self {
        case .notPermittedInThisBuild:
            return "Sign-in isn't available for this account in this build."
        case .mfaRequired:
            return "This account uses two-step verification. Please sign in on the web console."
        }
    }
}

struct RegistrationForm: Sendable, Equatable {
    var fullName: String
    var email: String
    var password: String
    var phone: String?
    var smsConsent: Bool?
    var country: String?
}

/// What the mobile SIGN-UP form adds to `POST /auth/phone/verify`: a name and, for a +1
/// number, the text-message agreement the person ticked. Sign-in sends neither.
struct PhoneSignUp: Sendable, Equatable {
    var fullName: String
    /// True only when the disclosure was shown AND the person ticked it.
    var smsConsent: Bool
}

/// A completed phone sign-in. `isNewAccount` is the server's answer (nil from an older server):
/// false on the sign-up form means the number already had an account, which was signed into
/// and left untouched — no name, no agreement applied (auth.controller.ts).
struct PhoneSignInResult: Sendable, Equatable {
    let user: AuthenticatedUser
    let isNewAccount: Bool?
}

/// Everything the UI needs from authentication. One implementation talks to the API; the mock
/// follows the same rules against fixtures.
protocol AuthService: Sendable {
    /// The session found at launch, if any; refreshed from /auth/me when reachable.
    func restore() async -> AuthenticatedUser?
    func login(email: String, password: String) async throws -> AuthenticatedUser
    func register(_ form: RegistrationForm) async throws -> AuthenticatedUser
    func requestPhoneCode(phone: String) async throws
    func verifyPhoneCode(phone: String, code: String, signUp: PhoneSignUp?) async throws -> PhoneSignInResult
    /// Revokes the refresh token when the server can be reached; always ends the local session.
    func logout() async
    /// Deletes the account (App Store 5.1.1(v)). Ends the local session only once the server
    /// says the account is gone.
    func deleteAccount() async -> AccountDeletionOutcome
    func profile() async throws -> UserProfile
    /// Saves the profile and returns the signed-in user with the new name.
    func updateProfile(fullName: String, countryOfResidence: String?) async throws -> AuthenticatedUser
}

/// A full name the server will accept (2 to 120 characters once trimmed), or nil.
func validFullName(_ name: String) -> String? {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return (2...120).contains(trimmed.count) ? trimmed : nil
}

enum AccountDeletionOutcome: Equatable, Sendable {
    case deleted
    /// A reason the customer can act on (409, e.g. sole owner of an organisation), verbatim.
    case blocked(String)
    case failed(String)
}

extension AuthService {
    /// A sign-in (or a name-only sign-up) with no text-message agreement.
    func verifyPhoneCode(phone: String, code: String, fullName: String?) async throws -> AuthenticatedUser {
        try await verifyPhoneCode(phone: phone, code: code, signUp: fullName.map { PhoneSignUp(fullName: $0, smsConsent: false) }).user
    }

    /// Trims and lower-cases an email as `emailSchema` does, so the identity the QA rule sees
    /// is the one the server stores.
    static func normalisedEmail(_ email: String) -> String {
        email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

struct RemoteAuthService: AuthService {
    /// Sends no bearer token: auth-flow requests only.
    let publicClient: APIClient
    /// Bearer-authenticated, with refresh. For /auth/me.
    let client: APIClient
    let session: AuthSession
    let configuration: AppConfiguration

    func restore() async -> AuthenticatedUser? {
        guard let stored = await session.current else { return nil }
        do {
            let user = try await client.send(CustomerAPI.me())
            await session.updateUser(user)
            return user
        } catch APIError.unauthorized {
            // The refresh was rejected too (AuthSession has already cleared the tokens).
            await session.end()
            return nil
        } catch {
            // Offline or the server is down: stay signed in with the cached profile.
            return stored.user
        }
    }

    func login(email: String, password: String) async throws -> AuthenticatedUser {
        let email = Self.normalisedEmail(email)
        try requireApproved(email)
        let result = try await publicClient.send(AuthAPI.login(LoginBody(email: email, password: password)))
        return try await begin(result, identity: email)
    }

    func register(_ form: RegistrationForm) async throws -> AuthenticatedUser {
        let email = Self.normalisedEmail(form.email)
        try requireApproved(email)
        let body = RegisterBody(
            email: email, password: form.password,
            fullName: form.fullName.trimmingCharacters(in: .whitespaces),
            phone: form.phone, smsConsent: form.smsConsent, country: form.country)
        let result = try await publicClient.send(AuthAPI.register(body))
        return try await begin(result, identity: email)
    }

    func requestPhoneCode(phone: String) async throws {
        try requireApproved(phone)
        _ = try await publicClient.send(AuthAPI.requestPhoneCode(phone))
    }

    func verifyPhoneCode(phone: String, code: String, signUp: PhoneSignUp?) async throws -> PhoneSignInResult {
        try requireApproved(phone)
        let body = PhoneVerifyBody(
            phone: phone, code: code,
            fullName: signUp.flatMap { validFullName($0.fullName) },
            smsConsent: signUp?.smsConsent == true)
        let result = try await publicClient.send(AuthAPI.verifyPhoneCode(body))
        let user = try await begin(.tokens(result.tokens), identity: phone)
        return PhoneSignInResult(user: user, isNewAccount: result.isNewAccount)
    }

    func logout() async {
        if let refresh = await session.refreshTokenForLogout() {
            // Best effort: an unreachable server must not keep someone signed in on this device.
            _ = try? await publicClient.send(AuthAPI.logout(refresh))
        }
        await session.end()
    }

    /// A 401 counts as deleted, as on Android (customer-mobile delete-account.ts): the server
    /// revokes the session with the account, so a retry after a dropped response is refused
    /// for an account that no longer exists. Telling that customer "couldn't delete" would be
    /// wrong and leave them stuck.
    func deleteAccount() async -> AccountDeletionOutcome {
        do {
            _ = try await client.send(AuthAPI.deleteAccount())
        } catch APIError.unauthorized {
            // Already deleted; the session died with it. (A renewal that merely could not be
            // settled arrives as `.sessionUnconfirmed` and is reported as a failure below.)
            // Only the server's own refusal says that: a renewal this device gave up on (a lost
            // reply, a theft alarm) ends the session without the DELETE ever being answered.
            guard await session.lastEndWasPlainRefusal else {
                return .failed("We couldn't confirm that your account was deleted. Please sign in again and try once more.")
            }
        } catch let APIError.server(status, _, message, _) where status == 401 || status == 409 {
            if status == 409 { return .blocked(message ?? "Your account can't be deleted yet.") }
        } catch let error as APIError {
            if case .mutationBlocked = error { return .failed(error.userMessage) }
            return .failed("We couldn't delete your account. Check your connection and try again.")
        } catch {
            return .failed("We couldn't delete your account. Check your connection and try again.")
        }
        await session.end()
        return .deleted
    }

    func profile() async throws -> UserProfile {
        try await client.send(AuthAPI.profile())
    }

    func updateProfile(fullName: String, countryOfResidence: String?) async throws -> AuthenticatedUser {
        let saved = try await client.send(AuthAPI.updateProfile(UpdateProfileBody(fullName: fullName, countryOfResidence: countryOfResidence)))
        return await renamed(to: saved.fullName, session: session)
    }

    private func begin(_ result: LoginResult, identity: String) async throws -> AuthenticatedUser {
        guard case let .tokens(tokens) = result else { throw AuthError.mfaRequired }
        try await session.begin(tokens: tokens, identity: identity, user: nil)
        do {
            let user = try await client.send(CustomerAPI.me())
            await session.updateUser(user)
            return user
        } catch {
            await session.end()
            throw error
        }
    }

    /// QA: only approved test accounts may sign in or sign up. PROD: nobody, this phase.
    /// Checked before anything is sent, so an unapproved identity never reaches the server.
    private func requireApproved(_ identity: String) throws {
        guard configuration.permits(.post), configuration.isApprovedTestAccount(identity) else {
            throw AuthError.notPermittedInThisBuild
        }
    }
}

/// MOCK authentication: the same flow and the same error shapes as the API, with no network.
///
/// - Email: `demo.customer@example.com` with password `Tickets-Demo-2026` signs in. Any other
///   password gets the API's INVALID_CREDENTIALS response.
/// - Sign-up: succeeds for any new address. The demo address gets a field error, as a duplicate
///   would. Passwords under 10 characters get the API's VALIDATION_FAILED shape.
/// - Phone: any number gets a code; the code is always 123456.
/// MOCK: the country of residence, which the session does not carry.
actor MockResidence {
    private(set) var code: String?
    func set(_ code: String?) { self.code = code }
}

/// The stored user with a new name, kept in the session so a relaunch shows it too.
private func renamed(to name: String, session: AuthSession) async -> AuthenticatedUser {
    let current = await session.current?.user
    let user = AuthenticatedUser(id: current?.id ?? "", email: current?.email, fullName: name,
                                 roles: current?.roles ?? [], organizationId: current?.organizationId)
    await session.updateUser(user)
    return user
}

struct MockAuthService: AuthService {
    #if ETG_PROD
    // The App Store build never runs MOCK services and carries no demo sign-in: nothing here
    // can sign in (no address matches "", and the password is random per launch).
    static let demoEmail = ""
    static let demoPassword = UUID().uuidString
    static let demoOTP = UUID().uuidString
    static let demoExistingPhone = ""
    #else
    static let demoEmail = "demo.customer@example.com"
    static let demoPassword = "Tickets-Demo-2026"
    static let demoOTP = "123456"
    /// A number that already has an account, to show the sign-up form's "you already had one".
    static let demoExistingPhone = "+15550100000"
    #endif

    let session: AuthSession
    var fixtures = FixtureStore()
    var latency: Duration = .milliseconds(400)
    var residence = MockResidence()

    func restore() async -> AuthenticatedUser? {
        await session.current?.user
    }

    func login(email: String, password: String) async throws -> AuthenticatedUser {
        try await pause()
        let email = Self.normalisedEmail(email)
        guard email == Self.demoEmail, password == Self.demoPassword else {
            throw APIError.server(status: 401, code: "INVALID_CREDENTIALS", message: "Incorrect email or password.")
        }
        return try await begin(identity: email, user: fixtures.load("me"))
    }

    func register(_ form: RegistrationForm) async throws -> AuthenticatedUser {
        try await pause()
        let email = Self.normalisedEmail(form.email)
        var fields: [String: [String]] = [:]
        if email == Self.demoEmail { fields["email"] = ["An account already exists with this email."] }
        if form.password.count < 10 { fields["password"] = ["Use at least 10 characters."] }
        guard fields.isEmpty else {
            throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "The request failed validation.", fields: fields)
        }
        let user = AuthenticatedUser(
            id: "usr-\(UUID().uuidString.prefix(8))", email: email,
            fullName: form.fullName.trimmingCharacters(in: .whitespaces), roles: ["CUSTOMER"], organizationId: nil)
        return try await begin(identity: email, user: user)
    }

    func requestPhoneCode(phone: String) async throws {
        try await pause()
    }

    /// MOCK: `demoExistingPhone` already has an account (isNewAccount false); any other
    /// number makes a new one.
    func verifyPhoneCode(phone: String, code: String, signUp: PhoneSignUp?) async throws -> PhoneSignInResult {
        try await pause()
        guard code == Self.demoOTP else {
            throw APIError.server(status: 400, code: "INVALID_CODE", message: "That code isn't right. Check it and try again.")
        }
        let compact = phone.filter { $0 == "+" || $0.isNumber }
        let existing = compact == Self.demoExistingPhone
        let user = AuthenticatedUser(
            id: "usr-phone", email: nil,
            fullName: existing ? "Mobile Customer" : (signUp?.fullName ?? "Mobile Customer"),
            roles: ["CUSTOMER"], organizationId: nil)
        return PhoneSignInResult(user: try await begin(identity: phone, user: user), isNewAccount: !existing)
    }

    func logout() async {
        await session.end()
    }

    func deleteAccount() async -> AccountDeletionOutcome {
        try? await pause()
        await session.end()
        return .deleted
    }

    func profile() async throws -> UserProfile {
        try await pause()
        guard let user = await session.current?.user else { throw APIError.unauthorized }
        return UserProfile(fullName: user.fullName, email: user.email, countryOfResidence: await residence.code)
    }

    func updateProfile(fullName: String, countryOfResidence: String?) async throws -> AuthenticatedUser {
        try await pause()
        guard let name = validFullName(fullName) else {
            throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "The request failed validation.",
                                  fields: ["fullName": ["Use 2 to 120 characters."]])
        }
        await residence.set(countryOfResidence)
        return await renamed(to: name, session: session)
    }

    private func begin(identity: String, user: AuthenticatedUser) async throws -> AuthenticatedUser {
        let tokens = TokenPair(accessToken: "mock-access-\(UUID().uuidString)", refreshToken: "mock-refresh-\(UUID().uuidString)")
        try await session.begin(tokens: tokens, identity: identity, user: user)
        return user
    }

    private func pause() async throws {
        if latency > .zero { try await Task.sleep(for: latency) }
    }
}
