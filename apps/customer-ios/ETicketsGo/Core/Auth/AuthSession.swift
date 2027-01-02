import Foundation

/// Owns the signed-in session: the stored tokens, their renewal, and ending them.
///
/// Refresh rules (matching the Expo client, apps/customer-mobile/src/services/api-client.ts):
/// - Single-flight: however many requests hit 401 together, one POST /auth/refresh runs and
///   they all wait for it. The API rotates refresh tokens and treats a replayed one as theft
///   (auth.service.ts burns the whole token family), so two parallel refreshes would sign the
///   customer out.
/// - Tokens are cleared only when the server rejects the refresh. A network failure keeps
///   them: being offline is not a reason to lose a session.
/// - The lost reply (production, 2026-11-26, on the website): the server rotated the token, the
///   answer never arrived (app backgrounded, network switched), and the old token was presented
///   again much later - which the server reads as theft and ends every session. So the time a
///   renewal was sent is stored beside the token. Inside `safeRetryWindow` (well under the
///   server's 10 s sibling allowance) a prompt retry settles it: a new pair, or SUPERSEDED (the
///   earlier request spent it). After that window the token is NOT presented again: this device
///   signs out with a plain notice instead. Same rules as the Expo app and the website
///   (docs/security/AUTH-SESSION-RENEWAL-2026-11.md).
actor AuthSession: AccessTokenProviding {
    static let safeRetryWindow: TimeInterval = 6
    static let lostReplyNotice =
        "We could not confirm your session after a connection problem, so we signed you out on this device. Please sign in again."
    static let reuseNotice = "For your security we signed you out on all your devices. Please sign in again."

    enum Event: Sendable, Equatable {
        /// The server rejected the session (expired, revoked or replayed refresh token).
        case expired
    }

    typealias Refresher = @Sendable (_ refreshToken: String) async throws -> TokenPair
    typealias Pause = @Sendable (_ duration: Duration) async -> Void

    private let store: any TokenStore
    private let configuration: AppConfiguration
    private let refresher: Refresher
    private var inFlight: Task<RefreshOutcome, Never>?
    private let now: @Sendable () -> Date
    private let pause: Pause
    /// Why the session last ended, when it was not the ordinary expiry. Read once by AuthStore.
    private var endNotice: String?
    /// Whether the session last ended because the server plainly refused it (expired, revoked,
    /// or an account that can no longer sign in), rather than this device giving up on a renewal
    /// it could not confirm or a theft alarm. Account deletion reads it.
    private(set) var lastEndWasPlainRefusal = false
    private let continuation: AsyncStream<Event>.Continuation
    nonisolated let events: AsyncStream<Event>

    /// `refresher` calls POST /auth/refresh through a client that carries no bearer token.
    /// `now` and `pause` exist for the tests; the app uses the real clock.
    init(
        store: any TokenStore, configuration: AppConfiguration, refresher: @escaping Refresher,
        now: @escaping @Sendable () -> Date = { Date() },
        pause: @escaping Pause = { duration in try? await Task.sleep(for: duration) }
    ) {
        self.store = store
        self.configuration = configuration
        self.refresher = refresher
        self.now = now
        self.pause = pause
        (events, continuation) = AsyncStream.makeStream(of: Event.self)
    }

    var current: StoredSession? { store.read() }

    func begin(tokens: TokenPair, identity: String, user: AuthenticatedUser?) throws {
        lastEndWasPlainRefusal = false
        try store.save(StoredSession(tokens: tokens, identity: identity, user: user))
    }

    func updateUser(_ user: AuthenticatedUser) {
        guard var session = store.read() else { return }
        session.user = user
        try? store.save(session)
    }

    /// Read and forget why the session last ended.
    func takeEndNotice() -> String? {
        defer { endNotice = nil }
        return endNotice
    }

    func end() {
        inFlight?.cancel()
        inFlight = nil
        store.clear()
    }

    /// The refresh token to revoke at logout, once any renewal in flight has finished: logging
    /// out with the token a renewal is spending would leave its replacement live on the server.
    func refreshTokenForLogout() async -> String? {
        if let inFlight { _ = await inFlight.value }
        return store.read()?.tokens.refreshToken
    }

    // MARK: AccessTokenProviding

    func accessToken() -> String? { store.read()?.tokens.accessToken }

    func mayWriteInQA() -> Bool {
        guard let identity = store.read()?.identity else { return false }
        return configuration.isApprovedTestAccount(identity)
    }

    func refreshAfterUnauthorized(rejected: String) async -> Bool {
        await refreshOutcome(rejected: rejected) == .refreshed
    }

    func refreshOutcome(rejected: String) async -> RefreshOutcome {
        // Another request already refreshed while this one was in flight.
        if let current = store.read()?.tokens.accessToken, current != rejected { return .refreshed }
        if let inFlight { return await inFlight.value }

        let task = Task { await self.performRefresh() }
        inFlight = task
        let outcome = await task.value
        inFlight = nil
        return outcome
    }

    private func performRefresh() async -> RefreshOutcome {
        guard var session = store.read() else { return .ended }
        let presented = session.tokens.refreshToken
        if let since = session.refreshPendingSince, now().timeIntervalSince(since) > Self.safeRetryWindow {
            // Sent earlier, no answer recorded, too long ago to present again safely.
            return endPresented(presented, notice: Self.lostReplyNotice)
        }
        let started = session.refreshPendingSince ?? now()
        // Whether an earlier request (this run or a previous one) may already have spent the token.
        var mayBeSpent = session.refreshPendingSince != nil
        if session.refreshPendingSince == nil {
            session.refreshPendingSince = started
            try? store.save(session)
        }
        while true {
            let remaining = Self.safeRetryWindow - now().timeIntervalSince(started)
            guard remaining > 0 else { break }
            do {
                // Each attempt must finish inside the window, or a late one could arrive after the
                // server's grace for the rotated token and be read as theft.
                let tokens = try await RequestTimeout.$current.withValue(max(1, remaining)) {
                    try await refresher(presented)
                }
                // Signed out (or replaced) while the reply was on its way: never bring it back.
                guard let latest = store.read(), latest.tokens.refreshToken == presented else {
                    return store.read() == nil ? .ended : .refreshed
                }
                // A new pair has never been sent anywhere: the pending time goes with the old one.
                do {
                    try store.save(StoredSession(tokens: tokens, identity: session.identity, user: latest.user ?? session.user))
                } catch {
                    // The old token is spent and the new pair can't be kept. Presenting the old one
                    // again would read as theft and end every session, so end only this one.
                    return endPresented(presented, notice: Self.lostReplyNotice)
                }
                return .refreshed
            } catch let APIError.server(status, _, _, _) where status == 429 {
                // Throttled before the token was looked at. Only when no earlier attempt could
                // have spent it is it exactly as good as before.
                if !mayBeSpent, var latest = store.read(), latest.tokens.refreshToken == presented {
                    latest.refreshPendingSince = nil
                    try? store.save(latest)
                }
                return .unresolved
            } catch let error as APIError {
                if case let .server(status, _, message, _) = error, status == 401 || status == 400 {
                    switch error.refusalReason ?? "" {
                    case "SUPERSEDED":
                        // Spent a moment ago, by this app's own earlier request whose reply was lost.
                        await pause(.milliseconds(1500))
                        return endPresented(presented, notice: Self.lostReplyNotice)
                    case "REUSE_DETECTED":
                        return endPresented(presented, notice: message ?? Self.reuseNotice)
                    default:
                        return endPresented(presented, notice: nil)
                    }
                }
                // No answer, or a 5xx: unknown whether the token was spent. Ask again in the window.
                if case let .transport(code) = error, Self.neverLeftDevice.contains(code) {
                    // Offline, no route, no DNS: the request never reached the server, so the
                    // token is exactly as good as before. Don't let this count as "maybe spent".
                    if Task.isCancelled { return clearPendingIfUnspent(presented, mayBeSpent) }
                    await pause(.milliseconds(750))
                    continue
                }
            } catch {
                // Same: unknown.
            }
            mayBeSpent = true
            if Task.isCancelled { return store.read() == nil ? .ended : .unresolved }
            await pause(.milliseconds(750))
        }
        // Unresolved inside the window: keep the session for now; the next attempt applies the rule.
        return clearPendingIfUnspent(presented, mayBeSpent)
    }

    /// Errors after which the refresh request certainly never reached the server.
    static let neverLeftDevice: Set<URLError.Code> = [
        .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
        .internationalRoamingOff, .dataNotAllowed,
    ]

    /// No attempt could have spent the token: forget the pending mark, so being offline never
    /// turns into a sign-out later.
    private func clearPendingIfUnspent(_ presented: String, _ mayBeSpent: Bool) -> RefreshOutcome {
        if !mayBeSpent, var latest = store.read(), latest.tokens.refreshToken == presented {
            latest.refreshPendingSince = nil
            try? store.save(latest)
        }
        return store.read() == nil ? .ended : .unresolved
    }

    /// End the session this request presented, and only that one.
    private func endPresented(_ presented: String, notice: String?) -> RefreshOutcome {
        guard let current = store.read() else { return .ended }
        if current.tokens.refreshToken != presented { return .refreshed }
        store.clear()
        endNotice = notice
        lastEndWasPlainRefusal = notice == nil
        continuation.yield(.expired)
        return .ended
    }
}
