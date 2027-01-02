import Foundation
import Security
import Testing
@testable import ETicketsGo

/// Answers each request from a handler and records what was sent. No network.
final class RoutingTransport: HTTPTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) -> (status: Int, json: String)
    private let lock = NSLock()
    private var log: [URLRequest] = []
    private let handler: Handler
    private let delay: Duration

    init(delay: Duration = .zero, handler: @escaping Handler) {
        self.handler = handler
        self.delay = delay
    }

    var requests: [URLRequest] { lock.withLock { log } }
    func count(path: String) -> Int { requests.filter { $0.url?.path().hasSuffix(path) == true }.count }

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        lock.withLock { log.append(request) }
        if delay > .zero { try await Task.sleep(for: delay) }
        let (status, json) = handler(request)
        return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

/// A clock the tests move by hand.
final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current = Date(timeIntervalSince1970: 1_800_000_000)
    var now: @Sendable () -> Date { { [self] in lock.withLock { current } } }
    func advance(by seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
}

/// Counts refresh calls across concurrent callers.
actor Counter {
    private(set) var value = 0
    func increment() -> Int { value += 1; return value }
}

private let qaURL = URL(string: "https://api-qa.eticketsgo.com/api")!
private let meJSON = #"{"id":"u1","email":"tester@qa.eticketsgo.test","fullName":"QA Tester","roles":["CUSTOMER"],"organizationId":null,"lastBuyerRegion":null,"permissions":[]}"#
private let pairJSON = #"{"accessToken":"access-1","refreshToken":"refresh-1"}"#

private func qaConfig(accounts: [String] = ["tester@qa.eticketsgo.test", "t@qa.eticketsgo.test", "+15550100"]) -> AppConfiguration {
    AppConfiguration(environment: .qa, apiBaseURL: qaURL, allowsMutations: true, qaTestAccounts: accounts)
}

private func body(_ request: URLRequest) -> [String: Any] {
    (request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
}

private func remote(
    _ config: AppConfiguration, store: any TokenStore = InMemoryTokenStore(), transport: RoutingTransport,
    refresher: AuthSession.Refresher? = nil
) -> (RemoteAuthService, AuthSession, APIClient) {
    let publicClient = APIClient(configuration: config, transport: transport)
    let session = AuthSession(store: store, configuration: config, refresher: refresher ?? { token in
        try await publicClient.send(AuthAPI.refresh(token))
    })
    let client = APIClient(configuration: config, transport: transport, tokens: session)
    return (RemoteAuthService(publicClient: publicClient, client: client, session: session, configuration: config), session, client)
}

// MARK: - Contract

@Suite("Auth contract (apps/api/src/auth/auth.controller.ts, packages/validation/src/auth.ts)")
struct AuthContractTests {
    @Test("Login posts exactly {email, password}: email normalised, no bearer, nothing in the URL")
    func loginRequest() async throws {
        let transport = RoutingTransport { req in req.url!.path().hasSuffix("/auth/me") ? (200, meJSON) : (201, pairJSON) }
        let (service, _, _) = remote(qaConfig(), transport: transport)
        _ = try await service.login(email: "  Tester@QA.eticketsgo.test ", password: "s3cret-Pass!")

        let login = try #require(transport.requests.first)
        #expect(login.httpMethod == "POST")
        #expect(login.url?.absoluteString == "https://api-qa.eticketsgo.com/api/auth/login")
        #expect(login.value(forHTTPHeaderField: "Authorization") == nil)
        let sent = body(login)
        #expect(Set(sent.keys) == ["email", "password"])
        #expect(sent["email"] as? String == "tester@qa.eticketsgo.test")
        #expect(login.url?.query == nil)

        let me = try #require(transport.requests.last)
        #expect(me.url?.path() == "/api/auth/me")
        #expect(me.value(forHTTPHeaderField: "Authorization") == "Bearer access-1")
    }

    @Test("Register omits unset optionals; phone verify and request-code send the controller's keys")
    func otherBodies() throws {
        let register = AuthAPI.register(RegisterBody(email: "a@b.co", password: "p", fullName: "A B", phone: nil, smsConsent: nil, country: nil))
        let registerKeys = Set((try JSONSerialization.jsonObject(with: register.body!) as! [String: Any]).keys)
        #expect(registerKeys == ["email", "password", "fullName"])

        let verify = AuthAPI.verifyPhoneCode(PhoneVerifyBody(phone: "+919000000001", code: "123456", fullName: nil))
        let verifyBody = try JSONSerialization.jsonObject(with: verify.body!) as! [String: Any]
        #expect(Set(verifyBody.keys) == ["phone", "code"])
        #expect(verify.path == "/auth/phone/verify" && verify.isAuthFlow)

        let request = AuthAPI.requestPhoneCode("+919000000001")
        #expect(Set((try JSONSerialization.jsonObject(with: request.body!) as! [String: Any]).keys) == ["phone"])

        for endpoint in [AuthAPI.logout("r").body, AuthAPI.refresh("r").body] {
            #expect((try JSONSerialization.jsonObject(with: endpoint!) as! [String: String]) == ["refreshToken": "r"])
        }
    }

    @Test("Decodes a token pair, the back-office MFA answer, phone verify and an enriched /auth/me")
    func decodesResponses() throws {
        #expect(try JSONDecoder.etg.decode(LoginResult.self, from: Data(pairJSON.utf8))
                == .tokens(TokenPair(accessToken: "access-1", refreshToken: "refresh-1")))
        let mfa = #"{"mfaRequired":true,"challengeToken":"c","methods":["totp"]}"#
        #expect(try JSONDecoder.etg.decode(LoginResult.self, from: Data(mfa.utf8)) == .mfaRequired)
        let phone = #"{"accessToken":"a","refreshToken":"r","isNewAccount":true}"#
        #expect(try JSONDecoder.etg.decode(PhoneVerifyResult.self, from: Data(phone.utf8)).isNewAccount == true)
        #expect(try JSONDecoder.etg.decode(AuthenticatedUser.self, from: Data(meJSON.utf8)).fullName == "QA Tester")
    }

    @Test("A wrong password surfaces the server's message, not a generic sign-in prompt")
    func invalidCredentials() async {
        let transport = RoutingTransport { _ in
            (401, #"{"code":"INVALID_CREDENTIALS","message":"Incorrect email or password.","correlationId":"x"}"#)
        }
        let (service, session, _) = remote(qaConfig(), transport: transport)
        await #expect(throws: APIError.server(status: 401, code: "INVALID_CREDENTIALS", message: "Incorrect email or password.")) {
            _ = try await service.login(email: "tester@qa.eticketsgo.test", password: "wrong")
        }
        #expect(await session.current == nil)
    }

    @Test("Validation failures map to per-field messages")
    func validationFields() async {
        let json = #"{"code":"VALIDATION_FAILED","message":"The request failed validation.","details":{"fields":{"password":["Use at least 10 characters."]}}}"#
        let transport = RoutingTransport { _ in (400, json) }
        let (service, _, _) = remote(qaConfig(), transport: transport)
        await #expect(throws: APIError.server(status: 400, code: "VALIDATION_FAILED", message: "The request failed validation.",
                                              fields: ["password": ["Use at least 10 characters."]])) {
            _ = try await service.register(RegistrationForm(fullName: "QA Tester", email: "t@qa.eticketsgo.test", password: "short"))
        }
    }

    @Test("A back-office MFA answer is refused and leaves no session")
    func mfaRefused() async {
        let transport = RoutingTransport { _ in (201, #"{"mfaRequired":true,"challengeToken":"c","methods":["totp"]}"#) }
        let (service, session, _) = remote(qaConfig(), transport: transport)
        await #expect(throws: AuthError.mfaRequired) { _ = try await service.login(email: "t@qa.eticketsgo.test", password: "p") }
        #expect(await session.current == nil)
    }
}

// MARK: - Security

@Suite("Auth security", .serialized)
struct AuthSecurityTests {
    @Test("Keychain item: this-device-only after first unlock, not synchronised, removed on clear")
    func keychainAttributes() throws {
        let store = KeychainTokenStore(service: "com.eticketsgo.tests.\(UUID().uuidString)")
        defer { store.clear() }
        let session = StoredSession(tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "x@y.z", user: nil)
        try store.save(session)
        #expect(store.read() == session)

        let attributes = try #require(store.attributes())
        #expect(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        let sync = attributes[kSecAttrSynchronizable as String]
        #expect(sync == nil || (sync as? NSNumber)?.boolValue == false)

        // Overwrite keeps one item.
        try store.save(StoredSession(tokens: TokenPair(accessToken: "b", refreshToken: "s"), identity: "x@y.z", user: nil))
        #expect(store.read()?.tokens.accessToken == "b")

        store.clear()
        #expect(store.read() == nil)
        #expect(store.attributes() == nil)
    }

    @Test("First launch of an install clears a session the Keychain kept from before; later launches keep it")
    func freshInstallClearsKeychain() throws {
        let defaults = try #require(UserDefaults(suiteName: "etg.tests.\(UUID().uuidString)"))
        let store = InMemoryTokenStore(StoredSession(tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "x", user: nil))
        FreshInstallGuard.clearSessionIfNewInstall(store, defaults: defaults)
        #expect(store.read() == nil)

        try store.save(StoredSession(tokens: TokenPair(accessToken: "b", refreshToken: "s"), identity: "x", user: nil))
        FreshInstallGuard.clearSessionIfNewInstall(store, defaults: defaults)
        #expect(store.read() != nil)
    }

    @Test("Tokens never appear in descriptions or UserDefaults")
    func noLeaks() async throws {
        let pair = TokenPair(accessToken: "secret-access-123", refreshToken: "secret-refresh-456")
        #expect(!String(describing: pair).contains("secret"))
        #expect(!String(reflecting: pair).contains("secret"))
        let stored = StoredSession(tokens: pair, identity: "tester@qa.eticketsgo.test", user: nil)
        #expect(!String(describing: stored).contains("secret") && !String(describing: stored).contains("tester"))

        let container = await AppContainer.mock(latency: .zero)
        try await container.auth.login(email: MockAuthService.demoEmail, password: MockAuthService.demoPassword)
        let defaults = UserDefaults.standard.dictionaryRepresentation().values.map { "\($0)" }.joined()
        #expect(!defaults.contains("mock-access-") && !defaults.contains("mock-refresh-"))
    }

    @Test("Concurrent 401s share one refresh; every request retries with the new token")
    func singleFlightRefresh() async throws {
        let calls = Counter()
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "refresh-old"), identity: "t@qa.eticketsgo.test", user: nil))
        let transport = RoutingTransport(delay: .milliseconds(20)) { req in
            req.value(forHTTPHeaderField: "Authorization") == "Bearer new" ? (200, "[]") : (401, #"{"code":"UNAUTHORIZED"}"#)
        }
        let session = AuthSession(store: store, configuration: qaConfig()) { refreshToken in
            #expect(refreshToken == "refresh-old")
            _ = await calls.increment()
            try await Task.sleep(for: .milliseconds(50))
            return TokenPair(accessToken: "new", refreshToken: "refresh-new")
        }
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)

        try await withThrowingTaskGroup(of: [Ticket].self) { group in
            for _ in 0..<5 { group.addTask { try await client.send(CustomerAPI.tickets()) } }
            for try await result in group { #expect(result.isEmpty) }
        }
        #expect(await calls.value == 1)
        #expect(store.read()?.tokens == TokenPair(accessToken: "new", refreshToken: "refresh-new"))
    }

    @Test("A rejected refresh clears the session and reports it expired")
    func rejectedRefreshSignsOut() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "revoked"), identity: "t@qa.eticketsgo.test", user: nil))
        let transport = RoutingTransport { req in
            req.url!.path().hasSuffix("/auth/refresh")
                ? (401, #"{"code":"INVALID_REFRESH_TOKEN","message":"Your session has expired. Please sign in again."}"#)
                : (401, "{}")
        }
        let (_, session, client) = remote(qaConfig(), store: store, transport: transport)
        var events = session.events.makeAsyncIterator()

        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(store.read() == nil)
        #expect(await events.next() == .expired)
        #expect(transport.count(path: "/auth/refresh") == 1)
        // The refresh call itself carried no bearer token.
        let refresh = try #require(transport.requests.first { $0.url!.path().hasSuffix("/auth/refresh") })
        #expect(refresh.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test("A refresh that fails on the network keeps the session")
    func offlineRefreshKeepsSession() async {
        let original = StoredSession(tokens: TokenPair(accessToken: "old", refreshToken: "r"), identity: "t@qa.eticketsgo.test", user: nil)
        let store = InMemoryTokenStore(original)
        let transport = RoutingTransport { _ in (401, "{}") }
        let clock = TestClock()
        let session = AuthSession(
            store: store, configuration: qaConfig(),
            refresher: { _ in clock.advance(by: 4); throw APIError.transport(.notConnectedToInternet) },
            now: clock.now, pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        await #expect(throws: APIError.sessionUnconfirmed) { _ = try await client.send(CustomerAPI.tickets()) }
        // Same session, and no doubt recorded: offline, the request never reached the server, so
        // the token is unspent and a later renewal may present it (no sign-out after 6 s).
        #expect(store.read()?.tokens == original.tokens)
        #expect(store.read()?.refreshPendingSince == nil)
    }

    // MARK: - Lost renewal replies (production 2026-11-26; docs/security/AUTH-SESSION-RENEWAL-2026-11.md)

    private static let supersededJSON =
        #"{"code":"INVALID_REFRESH_TOKEN","message":"Your session has expired. Please sign in again.","details":{"reason":"SUPERSEDED"}}"#

    @Test("The lost reply: one prompt retry learns SUPERSEDED, this device signs out with a notice, nothing is presented later")
    func lostReplySettlesInWindow() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "spent-by-lost-reply"), identity: "t@qa.eticketsgo.test", user: nil))
        let calls = Counter()
        let transport = RoutingTransport { req in
            req.url!.path().hasSuffix("/auth/refresh") ? (401, Self.supersededJSON) : (401, "{}")
        }
        let publicClient = APIClient(configuration: qaConfig(), transport: transport)
        let session = AuthSession(
            store: store, configuration: qaConfig(),
            refresher: { token in
                // First attempt: the server spent it, the answer was lost.
                if await calls.increment() == 1 { throw APIError.transport(.networkConnectionLost) }
                return try await publicClient.send(AuthAPI.refresh(token))
            },
            pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        var events = session.events.makeAsyncIterator()

        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(await calls.value == 2)
        #expect(store.read() == nil)
        #expect(await events.next() == .expired)
        #expect(await session.takeEndNotice() == AuthSession.lostReplyNotice)
        #expect(await session.takeEndNotice() == nil)
    }

    @Test("A renewed pair that can't be stored ends this session; the spent token is never presented again")
    func unsavableRenewalEndsSession() async throws {
        let store = SaveFailsAfterFirstRead(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "spent"), identity: "t@qa.eticketsgo.test", user: nil))
        let calls = Counter()
        let transport = RoutingTransport { _ in (401, "{}") }
        let session = AuthSession(store: store, configuration: qaConfig(), refresher: { _ in
            _ = await calls.increment()
            return TokenPair(accessToken: "new", refreshToken: "rotated")
        }, pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(await calls.value == 1)
        #expect(store.read() == nil)
    }

    @Test("Reopened long after a renewal with no recorded answer, the token is never sent again")
    func stalePendingRenewalIsNotPresented() async throws {
        var stale = StoredSession(tokens: TokenPair(accessToken: "old", refreshToken: "doubtful"), identity: "t@qa.eticketsgo.test", user: nil)
        stale.refreshPendingSince = Date().addingTimeInterval(-9 * 3600)
        let store = InMemoryTokenStore(stale)
        let calls = Counter()
        let transport = RoutingTransport { _ in (401, "{}") }
        let session = AuthSession(store: store, configuration: qaConfig()) { _ in
            _ = await calls.increment()
            return TokenPair(accessToken: "never", refreshToken: "never")
        }
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(await calls.value == 0)
        #expect(store.read() == nil)
        #expect(await session.takeEndNotice() == AuthSession.lostReplyNotice)
    }

    @Test("No answer for the whole window keeps the session; the next attempt signs out instead of presenting it")
    func unresolvedWindowThenSignsOut() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "unknown"), identity: "t@qa.eticketsgo.test", user: nil))
        let calls = Counter()
        let clock = TestClock()
        let transport = RoutingTransport { _ in (401, "{}") }
        let session = AuthSession(
            store: store, configuration: qaConfig(),
            refresher: { _ in
                _ = await calls.increment()
                clock.advance(by: AuthSession.safeRetryWindow + 1)
                throw APIError.transport(.timedOut)
            },
            now: clock.now, pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        await #expect(throws: APIError.sessionUnconfirmed) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(store.read()?.tokens.refreshToken == "unknown")
        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(await calls.value == 1)
        #expect(store.read() == nil)
    }

    @Test("A genuine replay ends the session with the server's sentence")
    func reuseDetectedUsesServerSentence() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "stolen-copy"), identity: "t@qa.eticketsgo.test", user: nil))
        let transport = RoutingTransport { req in
            req.url!.path().hasSuffix("/auth/refresh")
                ? (401, #"{"code":"INVALID_REFRESH_TOKEN","message":"For your security we signed you out on all your devices. Please sign in again.","details":{"reason":"REUSE_DETECTED"}}"#)
                : (401, "{}")
        }
        let (_, session, client) = remote(qaConfig(), store: store, transport: transport)
        await #expect(throws: APIError.unauthorized) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(store.read() == nil)
        #expect(await session.takeEndNotice() == AuthSession.reuseNotice)
    }

    @Test("A throttled renewal keeps the session and forgets the doubt")
    func throttledKeepsSession() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "fine"), identity: "t@qa.eticketsgo.test", user: nil))
        let transport = RoutingTransport { req in
            req.url!.path().hasSuffix("/auth/refresh") ? (429, #"{"code":"RATE_LIMITED"}"#) : (401, "{}")
        }
        let (_, _, client) = remote(qaConfig(), store: store, transport: transport)
        await #expect(throws: APIError.sessionUnconfirmed) { _ = try await client.send(CustomerAPI.tickets()) }
        #expect(store.read()?.tokens.refreshToken == "fine")
        #expect(store.read()?.refreshPendingSince == nil)
    }

    @Test("A session saved by an older build (no pending time) still decodes")
    func oldStoredSessionDecodes() throws {
        let json = #"{"tokens":{"accessToken":"a","refreshToken":"r"},"identity":"t@qa.eticketsgo.test"}"#
        let decoded = try JSONDecoder().decode(StoredSession.self, from: Data(json.utf8))
        #expect(decoded.refreshPendingSince == nil)
        #expect(decoded.tokens.refreshToken == "r")
    }

    @Test("Logout revokes the refresh token and ends the local session even when the server is unreachable")
    func logout() async throws {
        let store = InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "a", refreshToken: "refresh-to-revoke"), identity: "t@qa.eticketsgo.test", user: nil))
        let transport = RoutingTransport { _ in (503, "{}") }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        await service.logout()
        #expect(store.read() == nil)
        let request = try #require(transport.requests.first)
        #expect(request.url?.path() == "/api/auth/logout")
        #expect(body(request)["refreshToken"] as? String == "refresh-to-revoke")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test("QA: an identity off the allowlist is refused before anything is sent")
    func qaUnapprovedBlocked() async {
        let transport = RoutingTransport { _ in (201, pairJSON) }
        let (service, _, _) = remote(qaConfig(), transport: transport)
        await #expect(throws: AuthError.notPermittedInThisBuild) { _ = try await service.login(email: "real.customer@gmail.com", password: "p") }
        await #expect(throws: AuthError.notPermittedInThisBuild) { try await service.requestPhoneCode(phone: "+15550199") }
        await #expect(throws: AuthError.notPermittedInThisBuild) {
            _ = try await service.register(RegistrationForm(fullName: "X Y", email: "x@gmail.com", password: "long-enough-1"))
        }
        #expect(transport.requests.isEmpty)
    }

    @Test("PROD: sign-in and sign-up are refused before anything is sent")
    func prodBlocked() async {
        let prod = AppConfiguration(environment: .prod, apiBaseURL: URL(string: "https://api.eticketsgo.com/api")!, allowsMutations: true,
                                    qaTestAccounts: ["t@qa.eticketsgo.test"])
        let transport = RoutingTransport { _ in (201, pairJSON) }
        let (service, _, _) = remote(prod, transport: transport)
        await #expect(throws: AuthError.notPermittedInThisBuild) { _ = try await service.login(email: "t@qa.eticketsgo.test", password: "p") }
        await #expect(throws: AuthError.notPermittedInThisBuild) { try await service.requestPhoneCode(phone: "+15550100") }
        #expect(transport.requests.isEmpty)
    }

    @Test("QA: non-auth writes need a signed-in approved test account")
    func qaWritesNeedApprovedSession() async throws {
        let write = Endpoint<IgnoredResponse>(method: .post, path: "/bookings/quote")
        let transport = RoutingTransport { _ in (200, "{}") }

        let unapproved = AuthSession(store: InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "someone@gmail.com", user: nil)),
            configuration: qaConfig()) { _ in throw APIError.unauthorized }
        let blocked = APIClient(configuration: qaConfig(), transport: transport, tokens: unapproved)
        await #expect(throws: APIError.mutationBlocked(.qa)) { _ = try await blocked.send(write) }
        await #expect(throws: APIError.mutationBlocked(.qa)) { _ = try await APIClient(configuration: qaConfig(), transport: transport).send(write) }
        #expect(transport.requests.isEmpty)

        let approved = AuthSession(store: InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "tester@qa.eticketsgo.test", user: nil)),
            configuration: qaConfig()) { _ in throw APIError.unauthorized }
        _ = try await APIClient(configuration: qaConfig(), transport: transport, tokens: approved).send(write)
        #expect(transport.requests.count == 1)
    }
}

// MARK: - Mock adapter and store

@Suite("Mock auth adapter and AuthStore")
@MainActor
struct MockAuthTests {
    @Test("Mock sign-in, wrong password, tickets gated on the session, sign-out")
    func mockFlow() async throws {
        let container = AppContainer.mock(latency: .zero)
        await container.auth.start()
        #expect(container.auth.state == .signedOut)
        await #expect(throws: APIError.unauthorized) { _ = try await container.tickets.tickets() }

        await #expect(throws: APIError.server(status: 401, code: "INVALID_CREDENTIALS", message: "Incorrect email or password.")) {
            try await container.auth.login(email: MockAuthService.demoEmail, password: "nope")
        }
        try await container.auth.login(email: "Demo.Customer@example.com ", password: MockAuthService.demoPassword)
        #expect(container.auth.user?.fullName == "Demo Customer")
        #expect(try await container.tickets.tickets().count == 6)

        await container.auth.logout()
        #expect(container.auth.state == .signedOut)
        await #expect(throws: APIError.unauthorized) { _ = try await container.tickets.tickets() }
    }

    @Test("Mock OTP: code 123456 signs in; anything else is refused")
    func mockOTP() async throws {
        let container = AppContainer.mock(latency: .zero)
        try await container.auth.requestPhoneCode(phone: "+919000000001")
        await #expect(throws: (any Error).self) { try await container.auth.verifyPhoneCode(phone: "+919000000001", code: "000000", fullName: nil) }
        try await container.auth.verifyPhoneCode(phone: "+919000000001", code: MockAuthService.demoOTP, fullName: "Asha")
        #expect(container.auth.user?.fullName == "Asha")
    }

    @Test("A session restored from storage is signed in at launch")
    func restore() async throws {
        let user = try FixtureStore().load("me", as: AuthenticatedUser.self)
        let store = InMemoryTokenStore(StoredSession(tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: user.email ?? user.id, user: user))
        let container = AppContainer.mock(store: store, latency: .zero)
        await container.auth.start()
        #expect(container.auth.state == .signedIn(user))
    }

    @Test("The session key changes from restoring to signed out, so screens reload")
    func sessionKey() async {
        let container = AppContainer.mock(latency: .zero)
        #expect(container.auth.sessionKey == "restoring")
        await container.auth.start()
        #expect(container.auth.sessionKey == "signed-out")
    }

    @Test("Sign-in form: well-formedness only; the server judges the rest")
    func formRules() {
        #expect(SignInViewModel.looksLikeEmail("a@b.co"))
        #expect(!SignInViewModel.looksLikeEmail("a@b"))
        #expect(SignInViewModel.looksLikePhone("+91 90000 00001"))
        #expect(!SignInViewModel.looksLikePhone("9000000001"))  // national number: country code required
    }
}

// MARK: - Account deletion (App Store 5.1.1(v); DELETE /users/me)

@Suite("Account deletion")
struct AccountDeletionTests {
    private func signedIn() -> InMemoryTokenStore {
        InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "access-del", refreshToken: "r"), identity: "tester@qa.eticketsgo.test", user: nil))
    }

    @Test("Sends an authenticated DELETE /users/me and ends the session once the server confirms")
    func deletes() async throws {
        let store = signedIn()
        let transport = RoutingTransport { _ in (200, #"{"deleted":true}"#) }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        #expect(await service.deleteAccount() == .deleted)
        let request = try #require(transport.requests.first)
        #expect(request.httpMethod == "DELETE")
        #expect(request.url?.path() == "/api/users/me")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer access-del")
        #expect(store.read() == nil)
    }

    @Test("409 (sole organisation owner) shows the server's reason and keeps the session")
    func blocked() async {
        let store = signedIn()
        let transport = RoutingTransport { _ in (409, #"{"code":"ACCOUNT_DELETION_BLOCKED","message":"Transfer your organization first."}"#) }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        #expect(await service.deleteAccount() == .blocked("Transfer your organization first."))
        #expect(store.read() != nil)
    }

    @Test("A retry refused with 401 means the account is already gone: treated as deleted")
    func alreadyDeleted() async {
        let store = signedIn()
        let transport = RoutingTransport { request in
            request.url?.path().hasSuffix("/auth/refresh") == true ? (401, "{}") : (401, #"{"code":"UNAUTHORIZED"}"#)
        }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        #expect(await service.deleteAccount() == .deleted)
        #expect(store.read() == nil)
    }

    @Test("A renewal that can't be settled is a failure, never 'deleted' (App Store 5.1.1(v))")
    func unresolvedRenewalIsNotDeletion() async {
        let store = signedIn()
        let transport = RoutingTransport { request in
            request.url?.path().hasSuffix("/auth/refresh") == true ? (503, "{}") : (401, #"{"code":"UNAUTHORIZED"}"#)
        }
        let clock = TestClock()
        let publicClient = APIClient(configuration: qaConfig(), transport: transport)
        let session = AuthSession(
            store: store, configuration: qaConfig(),
            refresher: { token in
                clock.advance(by: AuthSession.safeRetryWindow + 1)
                return try await publicClient.send(AuthAPI.refresh(token))
            },
            now: clock.now, pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        let service = RemoteAuthService(publicClient: publicClient, client: client, session: session, configuration: qaConfig())
        guard case .failed = await service.deleteAccount() else { Issue.record("expected failure"); return }
        #expect(store.read() != nil)
    }

    @Test("A session this device gave up renewing (lost reply) is not proof of deletion")
    func lostReplyIsNotDeletion() async {
        var stale = StoredSession(tokens: TokenPair(accessToken: "access-del", refreshToken: "doubtful"), identity: "tester@qa.eticketsgo.test", user: nil)
        stale.refreshPendingSince = Date().addingTimeInterval(-60)
        let store = InMemoryTokenStore(stale)
        let transport = RoutingTransport { _ in (401, #"{"code":"UNAUTHORIZED"}"#) }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        guard case .failed = await service.deleteAccount() else { Issue.record("expected failure"); return }
        #expect(transport.count(path: "/auth/refresh") == 0)
    }

    @Test("Server or network failure is reported and nothing is cleared")
    func failure() async {
        let store = signedIn()
        let transport = RoutingTransport { _ in (503, "{}") }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        guard case .failed = await service.deleteAccount() else { Issue.record("expected failure"); return }
        #expect(store.read() != nil)
    }

    @Test("The store signs out and removes offline tickets and the pending checkout")
    @MainActor
    func storeScrubs() async throws {
        let container = AppContainer.mock(latency: .zero)
        try await container.auth.login(email: MockAuthService.demoEmail, password: MockAuthService.demoPassword)
        let pending = PendingCheckoutStore(defaults: UserDefaults(suiteName: "etg.delete.\(UUID().uuidString)")!)
        pending.record(PendingCheckout(bookingId: "bk1", userId: container.auth.user!.id, title: "Show"))
        #expect(await container.auth.deleteAccount(pendingCheckout: pending) == .deleted)
        #expect(container.auth.state == .signedOut)
        #expect(pending.current == nil)
    }
}

// MARK: - Phone-only accounts (no email)

@Suite("Phone-only accounts")
struct PhoneOnlyAccountTests {
    private static let phoneMe = #"{"id":"u2","email":null,"fullName":"Phone Customer","roles":["CUSTOMER"],"organizationId":null,"permissions":[]}"#

    @Test("A phone sign-in whose /auth/me has email null signs in (it used to fail decoding and end the session)")
    func phoneSignIn() async throws {
        let config = AppConfiguration(environment: .qa, apiBaseURL: URL(string: "https://api-qa.eticketsgo.com/api")!,
                                      allowsMutations: true, qaTestAccounts: ["+15550100"])
        let transport = RoutingTransport { request in
            request.url?.path().hasSuffix("/auth/phone/verify") == true
                ? (201, #"{"accessToken":"a","refreshToken":"r","isNewAccount":false}"#) : (200, Self.phoneMe)
        }
        let (service, _, _) = remote(config, transport: transport)
        let user = try await service.verifyPhoneCode(phone: "+15550100", code: "123456", fullName: nil)
        #expect(user.email == nil && user.fullName == "Phone Customer")
    }

    @Test("A booking carries the account's details; a phone-only account sends no email and is asked for none")
    func bookingBuyer() {
        let withEmail = AuthenticatedUser(id: "u", email: " a@b.co ", fullName: "Asha Rao", roles: [], organizationId: nil)
        #expect(TicketSelectionViewModel.buyer(withEmail) == ("Asha Rao", "a@b.co"))
        let phoneOnly = AuthenticatedUser(id: "u", email: nil, fullName: "A", roles: [], organizationId: nil)
        let details = TicketSelectionViewModel.buyer(phoneOnly)
        #expect(details.name == nil && details.email == nil)
        // Left out of the body altogether, so the server fills them from the account.
        let body = CreateBookingBody(eventSessionId: "s", items: [], buyerName: nil, buyerEmail: nil, paymentMethod: .online, couponCode: nil)
        let json = String(decoding: try! JSONEncoder().encode(body), as: UTF8.self)
        #expect(!json.contains("buyerEmail") && !json.contains("buyerName"))
    }
}

// MARK: - Edit profile (GET / PATCH /users/me)

@Suite("Edit profile")
struct EditProfileTests {
    private func signedIn() -> InMemoryTokenStore {
        InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "tester@qa.eticketsgo.test",
            user: AuthenticatedUser(id: "u1", email: "tester@qa.eticketsgo.test", fullName: "Old Name", roles: ["CUSTOMER"], organizationId: nil)))
    }

    @Test("PATCH /users/me sends the name and an explicit null to clear the country; the session takes the new name")
    func patchContract() async throws {
        let store = signedIn()
        let transport = RoutingTransport { _ in (200, #"{"id":"u1","email":null,"fullName":"New Name","roles":["CUSTOMER"],"countryOfResidence":null}"#) }
        let (service, _, _) = remote(qaConfig(), store: store, transport: transport)
        let user = try await service.updateProfile(fullName: "New Name", countryOfResidence: nil)
        let request = try #require(transport.requests.first)
        #expect(request.httpMethod == "PATCH" && request.url?.path() == "/api/users/me")
        let json = try #require(request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])
        #expect(json["fullName"] as? String == "New Name")
        #expect(json.keys.contains("countryOfResidence") && json["countryOfResidence"] is NSNull)
        #expect(user.fullName == "New Name" && user.id == "u1")
        #expect(store.read()?.user?.fullName == "New Name")
    }

    @Test("GET /users/me decodes a phone-only profile")
    func profileDecodes() async throws {
        let transport = RoutingTransport { _ in (200, #"{"id":"u1","email":null,"fullName":"P","roles":["CUSTOMER"],"status":"ACTIVE","createdAt":"2026-11-01T00:00:00.000Z","countryOfResidence":"IN","memberships":[]}"#) }
        let (service, _, _) = remote(qaConfig(), store: signedIn(), transport: transport)
        #expect(try await service.profile() == UserProfile(fullName: "P", email: nil, countryOfResidence: "IN"))
    }

    @Test("Names are trimmed and must be 2 to 120 characters")
    func nameRule() {
        #expect(validFullName("  Ada Lovelace ") == "Ada Lovelace")
        #expect(validFullName("A") == nil)
        #expect(validFullName(String(repeating: "x", count: 121)) == nil)
    }

    @Test("Saving updates the signed-in name the app shows; the country round-trips")
    @MainActor
    func storeUpdates() async throws {
        let container = AppContainer.mock(latency: .zero)
        try await container.auth.login(email: MockAuthService.demoEmail, password: MockAuthService.demoPassword)
        try await container.auth.updateProfile(fullName: "Renamed Customer", countryOfResidence: "US")
        #expect(container.auth.user?.fullName == "Renamed Customer")
        #expect(try await container.auth.profile().countryOfResidence == "US")
    }
}

// MARK: - Renewal edge cases found in the December 2026 release review

@Suite("Auth renewal edge cases")
struct AuthRenewalEdgeCaseTests {
    private func store(user: AuthenticatedUser? = nil) -> InMemoryTokenStore {
        InMemoryTokenStore(StoredSession(
            tokens: TokenPair(accessToken: "old", refreshToken: "r"), identity: "t@qa.eticketsgo.test", user: user))
    }

    @Test("At launch, a renewal that can't be settled keeps the customer signed in")
    func restoreKeepsSessionWhenRenewalUnresolved() async throws {
        let user = try FixtureStore().load("me", as: AuthenticatedUser.self)
        let store = store(user: user)
        let transport = RoutingTransport { request in
            request.url?.path().hasSuffix("/auth/refresh") == true ? (502, "{}") : (401, "{}")
        }
        let clock = TestClock()
        let publicClient = APIClient(configuration: qaConfig(), transport: transport)
        let session = AuthSession(
            store: store, configuration: qaConfig(),
            refresher: { token in
                clock.advance(by: 2)
                return try await publicClient.send(AuthAPI.refresh(token))
            },
            now: clock.now, pause: { _ in })
        let client = APIClient(configuration: qaConfig(), transport: transport, tokens: session)
        let service = RemoteAuthService(publicClient: publicClient, client: client, session: session, configuration: qaConfig())
        let restored = await service.restore()
        #expect(restored == user)
        #expect(store.read() != nil)
    }

    @Test("A renewal reply that arrives after sign-out is not saved")
    func replyAfterSignOutIsDropped() async {
        let store = store()
        let session = AuthSession(store: store, configuration: qaConfig(), refresher: { _ in
            store.clear()  // the customer signed out while the request was on its way
            return TokenPair(accessToken: "new", refreshToken: "r2")
        }, pause: { _ in })
        #expect(await session.refreshOutcome(rejected: "old") == .ended)
        #expect(store.read() == nil)
    }

    @Test("A throttle after an unanswered attempt keeps the renewal marked as pending")
    func throttleAfterLostAttemptKeepsDoubt() async {
        let store = store()
        let attempts = Counter()
        let session = AuthSession(store: store, configuration: qaConfig(), refresher: { _ in
            if await attempts.increment() == 1 { throw APIError.transport(.timedOut) }
            throw APIError.server(status: 429, code: "RATE_LIMITED", message: nil)
        }, pause: { _ in })
        #expect(await session.refreshOutcome(rejected: "old") == .unresolved)
        #expect(store.read()?.tokens.refreshToken == "r")
        #expect(store.read()?.refreshPendingSince != nil)
    }

    @Test("Each renewal attempt is limited to the time left in the safe window")
    func attemptCarriesDeadline() async {
        let store = store()
        let seen = Box<TimeInterval?>(nil)
        let session = AuthSession(store: store, configuration: qaConfig(), refresher: { _ in
            seen.value = RequestTimeout.current
            return TokenPair(accessToken: "new", refreshToken: "r2")
        })
        #expect(await session.refreshOutcome(rejected: "old") == .refreshed)
        let limit = try? #require(seen.value)
        #expect((limit ?? 99) <= AuthSession.safeRetryWindow)
    }
}

private final class Box<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: T
    init(_ value: T) { stored = value }
    var value: T {
        get { lock.withLock { stored } }
        set { lock.withLock { stored = newValue } }
    }
}

/// Saving the pending mark works; saving the renewed pair fails (a Keychain error).
private final class SaveFailsAfterFirstRead: TokenStore, @unchecked Sendable {
    private let inner: InMemoryTokenStore
    private var saves = 0
    init(_ session: StoredSession) { inner = InMemoryTokenStore(session) }
    func read() -> StoredSession? { inner.read() }
    func save(_ session: StoredSession) throws {
        saves += 1
        if saves > 1 { throw URLError(.cannotCreateFile) }
        try inner.save(session)
    }
    func clear() { inner.clear() }
}
