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
    private var inFlight: Task<Bool, Never>?
    private let now: @Sendable () -> Date
    private let pause: Pause
    /// Why the session last ended, when it was not the ordinary expiry. Read once by AuthStore.
    private var endNotice: String?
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

    // MARK: AccessTokenProviding

    func accessToken() -> String? { store.read()?.tokens.accessToken }

    func mayWriteInQA() -> Bool {
        guard let identity = store.read()?.identity else { return false }
        return configuration.isApprovedTestAccount(identity)
    }

    func refreshAfterUnauthorized(rejected: String) async -> Bool {
        // Another request already refreshed while this one was in flight.
        if let current = store.read()?.tokens.accessToken, current != rejected { return true }
        if let inFlight { return await inFlight.value }

        let task = Task { await self.performRefresh() }
        inFlight = task
        let refreshed = await task.value
        inFlight = nil
        return refreshed
    }

    private func performRefresh() async -> Bool {
        guard var session = store.read() else { return false }
        let presented = session.tokens.refreshToken
        if let since = session.refreshPendingSince, now().timeIntervalSince(since) > Self.safeRetryWindow {
            // Sent earlier, no answer recorded, too long ago to present again safely.
            return endPresented(presented, notice: Self.lostReplyNotice)
        }
        let started = session.refreshPendingSince ?? now()
        if session.refreshPendingSince == nil {
            session.refreshPendingSince = started
            try? store.save(session)
        }
        while now().timeIntervalSince(started) < Self.safeRetryWindow {
            do {
                let tokens = try await refresher(presented)
                let latest = store.read()
                // A new pair has never been sent anywhere: the pending time goes with the old one.
                try store.save(StoredSession(tokens: tokens, identity: session.identity, user: latest?.user ?? session.user))
                return true
            } catch let APIError.server(status, _, _, _) where status == 429 {
                // Throttled before the token was looked at: it is exactly as good as before.
                if var latest = store.read(), latest.tokens.refreshToken == presented {
                    latest.refreshPendingSince = nil
                    try? store.save(latest)
                }
                return false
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
            } catch {
                // Same: unknown.
            }
            if Task.isCancelled { return false }
            await pause(.milliseconds(750))
        }
        // Unresolved inside the window: keep the session for now; the next attempt applies the rule.
        return false
    }

    /// End the session this request presented, and only that one.
    private func endPresented(_ presented: String, notice: String?) -> Bool {
        guard let current = store.read() else { return false }
        if current.tokens.refreshToken != presented { return true }
        store.clear()
        endNotice = notice
        continuation.yield(.expired)
        return false
    }
}
