import Foundation
import Observation

/// Composition root: picks the data sources for this build's environment once, at launch.
@MainActor
@Observable
final class AppContainer {
    let configuration: AppConfiguration
    let catalog: any CatalogRepository
    let tickets: any TicketsRepository
    let offlineTickets: any OfflineTicketStore
    let auth: AuthStore
    let booking: any BookingRepository
    /// Assigning, inviting, transferring and claiming tickets.
    let transfers: any TicketTransferRepository
    let city = CityStore()
    let pendingCheckout = PendingCheckoutStore()
    /// MOCK only: the in-memory commerce server, so the simulated provider page can approve.
    let mockCommerce: MockCommerceServer?
    /// Texts about bookings: the consent switch (Profile > Notifications).
    let notificationSettings: any NotificationSettingsService
    /// Push groundwork; inert while PUSH_ENABLED = NO.
    let push: PushRegistration
    /// Opens Razorpay Checkout for an INR order: the official SDK in QA and PROD, a simulation in
    /// MOCK. Used only when the server sends a Razorpay order and native checkout is switched on.
    let razorpayCheckout: (any RazorpayCheckoutPresenting)?
    /// Organizer profiles and follows (GET /public/organizers/:id, /me/following).
    let engagement: any EngagementRepository
    let follows: FollowStore
    /// Saved events, kept on this device as the website keeps them.
    let saved: SavedEventsStore
    /// GET /capabilities: `savedEvents` and `organizerProfiles`.
    let features = FeatureFlags()
    /// GET /public/app-config: "please update" (kill switch) and "new version" prompts.
    let updates: AppUpdateChecker
    /// Apple Wallet passes, signed by the server.
    let wallet: any WalletService

    init(
        configuration: AppConfiguration,
        catalog: any CatalogRepository,
        tickets: any TicketsRepository,
        offlineTickets: any OfflineTicketStore,
        auth: AuthStore,
        booking: any BookingRepository,
        transfers: (any TicketTransferRepository)? = nil,
        mockCommerce: MockCommerceServer? = nil,
        notificationSettings: any NotificationSettingsService = MockNotificationSettingsService(),
        push: PushRegistration? = nil,
        razorpayCheckout: (any RazorpayCheckoutPresenting)? = nil,
        engagement: any EngagementRepository,
        saved: SavedEventsStore? = nil,
        updates: AppUpdateChecker? = nil,
        wallet: any WalletService = UnavailableWalletService()
    ) {
        self.configuration = configuration
        self.catalog = catalog
        self.tickets = tickets
        self.offlineTickets = offlineTickets
        self.auth = auth
        self.booking = booking
        self.transfers = transfers ?? UnavailableTicketTransferRepository()
        self.mockCommerce = mockCommerce
        self.notificationSettings = notificationSettings
        let push = push ?? PushRegistration(
            enabledInBuild: configuration.pushEnabled, permission: SystemNotificationPermission(),
            registrar: SystemRemoteNotificationRegistrar(), api: MockPushDeviceAPI(), store: InMemoryPushDeviceStore())
        self.push = push
        PushTokenRelay.registration = push
        // Deregister while the session still works; forget this phone's device whenever the
        // session ends, however it ends.
        auth.willSignOut = { [weak push] in await push?.deregister() }
        auth.didEndSession = { [weak push] in push?.forgetLocally() }
        self.razorpayCheckout = razorpayCheckout
        self.engagement = engagement
        follows = FollowStore(repository: engagement)
        self.saved = saved ?? SavedEventsStore(environment: configuration.environment)
        self.updates = updates ?? AppUpdateChecker(fetch: nil)
        self.wallet = wallet
    }

    static func make(for configuration: AppConfiguration) -> AppContainer {
        let store = KeychainTokenStore(environment: configuration.environment)
        let offline = FileOfflineTicketStore(environment: configuration.environment)
        FreshInstallGuard.clearSessionIfNewInstall(store)
        switch configuration.environment {
        case .mock:
            #if DEBUG
            // Debug MOCK builds only: `-ETGResetSession` starts signed out with nothing saved, so
            // each UI test is independent; `-ETGMockSignedIn` starts with the demo customer signed in.
            if ProcessInfo.processInfo.arguments.contains("-ETGResetSession") {
                store.clear(); offline.clear()
                SavedEventsStore(environment: configuration.environment).clear()
                PendingCheckoutStore().clear()
                MockCommerceServer.discardSavedState()
                CityStore.clearSaved()
            }
            if ProcessInfo.processInfo.arguments.contains("-ETGMockSignedIn"),
               let user = try? FixtureStore().load("me", as: AuthenticatedUser.self) {
                try? store.save(StoredSession(
                    tokens: TokenPair(accessToken: "mock-access-debug", refreshToken: "mock-refresh-debug"),
                    identity: user.email ?? user.id, user: user))
            }
            #endif
            return .mock(configuration: configuration, store: store, offline: offline)
        case .qa, .prod:
            // Two clients: auth-flow calls (and the refresh itself) go out with no bearer token;
            // everything else carries the session's token and refreshes it on a 401.
            let publicClient = APIClient(configuration: configuration)
            let session = AuthSession(store: store, configuration: configuration) { refreshToken in
                try await publicClient.send(AuthAPI.refresh(refreshToken))
            }
            let client = APIClient(configuration: configuration, tokens: session)
            let service = RemoteAuthService(
                publicClient: publicClient, client: client, session: session, configuration: configuration)
            return AppContainer(
                configuration: configuration,
                catalog: RemoteCatalogRepository(client: client),
                tickets: RemoteTicketsRepository(client: client),
                offlineTickets: offline,
                auth: AuthStore(service: service, session: session, offlineTickets: offline),
                booking: RemoteBookingRepository(client: client),
                transfers: RemoteTicketTransferRepository(client: client),
                notificationSettings: RemoteNotificationSettingsService(client: client),
                push: PushRegistration(
                    enabledInBuild: configuration.pushEnabled, permission: SystemNotificationPermission(),
                    registrar: SystemRemoteNotificationRegistrar(), api: RemotePushDeviceAPI(client: client),
                    store: UserDefaultsPushDeviceStore(environment: configuration.environment)),
                razorpayCheckout: sdkRazorpayCheckout(),
                engagement: RemoteEngagementRepository(client: client),
                // On the account only where this build may write; otherwise on this phone, as before.
                saved: SavedEventsStore(environment: configuration.environment,
                                        account: configuration.permits(.put) ? .remote(client) : nil),
                updates: AppUpdateChecker(fetch: { [publicClient] in try await publicClient.send(CustomerAPI.appConfig()) }),
                wallet: RemoteWalletService(client: client))
        }
    }

    static func mock(
        configuration: AppConfiguration = .mock,
        store: any TokenStore = InMemoryTokenStore(),
        offline: any OfflineTicketStore = InMemoryOfflineTicketStore(),
        latency: Duration = .milliseconds(350)
    ) -> AppContainer {
        let session = AuthSession(store: store, configuration: configuration) { _ in
            TokenPair(accessToken: "mock-access-\(UUID().uuidString)", refreshToken: "mock-refresh-\(UUID().uuidString)")
        }
        let arguments = ProcessInfo.processInfo.arguments
        #if DEBUG
        // Debug MOCK only: `-ETGMockHoldSeconds 20` shortens holds to demonstrate expiry;
        // `-ETGMockFailFirst` makes the first catalog call fail, to exercise error and retry.
        let holdSeconds = arguments.firstIndex(of: "-ETGMockHoldSeconds").flatMap { i in
            arguments.indices.contains(i + 1) ? TimeInterval(arguments[i + 1]) : nil } ?? 600
        let failFirst = arguments.contains("-ETGMockFailFirst")
        // `-ETGMockRazorpayOff`: an API without Razorpay keys, which answers every booking with
        // the hosted (mock) page instead of a Razorpay order.
        let razorpayOff = arguments.contains("-ETGMockRazorpayOff")
        // `-ETGMockOfflineAfterFirstLoad`: the wallet loads once, then the "network" drops.
        let offlineAfter: Int? = arguments.contains("-ETGMockOfflineAfterFirstLoad") ? 1 : nil
        #else
        let offlineAfter: Int? = nil
        let holdSeconds: TimeInterval = 600
        let failFirst = false
        let razorpayOff = false
        #endif
        // The running app keeps its simulated bookings across launches, so an interrupted
        // checkout can be resumed after the app is terminated; tests and previews don't.
        let commerce = MockCommerceServer(holdDuration: holdSeconds, confirmationDelay: latency == .zero ? .milliseconds(10) : .seconds(3),
                                          persists: latency != .zero, razorpayConfigured: !razorpayOff)
        let transferStore = MockTransferStore()
        let tickets = MockTicketsRepository(session: session, latency: latency, server: commerce,
                                            network: GoesOffline(after: offlineAfter), transfers: transferStore)
        return AppContainer(
            configuration: configuration,
            catalog: MockCatalogRepository(latency: latency, failOnce: FailOnce(armed: failFirst)),
            tickets: tickets,
            offlineTickets: offline,
            auth: AuthStore(service: MockAuthService(session: session, latency: latency), session: session, offlineTickets: offline),
            booking: MockBookingRepository(server: commerce, session: session, latency: latency),
            transfers: MockTicketTransferRepository(tickets: tickets, store: transferStore, session: session, latency: latency),
            mockCommerce: commerce,
            notificationSettings: MockNotificationSettingsService(latency: latency),
            razorpayCheckout: SimulatedRazorpayPresenter(server: commerce),
            engagement: MockEngagementRepository(session: session, latency: latency),
            // Previews and tests (no latency) keep their saved events in memory only.
            saved: latency == .zero ? SavedEventsStore(defaults: UserDefaults(suiteName: "etg.preview.\(UUID().uuidString)")!,
                                                       environment: configuration.environment) : nil)
    }

    private static func sdkRazorpayCheckout() -> (any RazorpayCheckoutPresenting)? {
        #if canImport(Razorpay)
        RazorpaySDKPresenter()
        #else
        nil
        #endif
    }

    /// For SwiftUI previews: fixtures, no delay, signed out.
    static var preview: AppContainer { .mock(latency: .zero) }
}
