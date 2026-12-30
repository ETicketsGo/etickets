import SwiftUI
import Observation

/// The storefront's phone tabs (DESIGN-SYSTEM.md §5): Home, Explore, Tickets, Account. Films
/// are reached from Home ("Now showing") and Explore, as on the website.
enum AppTab: String, Hashable {
    case home, explore, tickets, profile
}

/// Pushed destinations, shared by every tab's NavigationStack.
enum Route: Hashable {
    case event(slug: String)
    case movie(MovieSummary)
    /// A shared movie link: only the slug is known until the movie loads.
    case movieLink(slug: String)
    /// Every film showing ("Now showing" → See all).
    case movies
    case ticket(Ticket)
    case bookings
    case booking(Booking)
    /// Profile > Notifications: push (when this build has it) and texts about bookings.
    case notifications
    case selectTickets(EventDetail, sessionId: String?)
    /// An organizer's public profile (GET /public/organizers/:id).
    case organizer(id: String)
    /// Account > Saved events (kept on this device, as on the website).
    case savedEvents
    /// Account > Following (the account's follows, GET /me/following).
    case following
}

/// Cross-tab navigation: switching tabs, and opening Explore with a category chosen on Home.
@MainActor
@Observable
final class AppRouter {
    var selectedTab: AppTab = .home
    /// Each tab's navigation stack, so links (and later, deep links) can push onto it.
    var paths: [AppTab: [Route]] = [:]
    /// Set by Home; consumed once by Explore.
    var pendingExploreCategory: String?
    /// A payment-return link the app was opened with. Only ever triggers a status check.
    var paymentReturn: PaymentReturn?
    /// A ticket someone sent (an /invite/ or /share/ link the app was opened with).
    var pendingClaim: ClaimLink?
    /// Bumped when the wallet changed elsewhere (a claimed ticket), so My Tickets reloads.
    var walletRevision = 0

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        #if DEBUG
        // Debug builds only: `-ETGTab movies` and `-ETGEvent <slug>` open a screen at launch,
        // for screenshots and UI checks without tapping.
        if let tab = Self.value(after: "-ETGTab", in: arguments).flatMap(AppTab.init(rawValue:)) {
            selectedTab = tab
        }
        if let slug = Self.value(after: "-ETGEvent", in: arguments) {
            paths[selectedTab] = [.event(slug: slug)]
        }
        // `-ETGBookings` opens booking history; `-ETGTicket <id>` opens a MOCK fixture ticket.
        if arguments.contains("-ETGBookings") { paths[selectedTab] = [.bookings] }
        // `-ETGOrganizer <id>` opens an organizer's profile.
        if let id = Self.value(after: "-ETGOrganizer", in: arguments) { paths[selectedTab] = [.organizer(id: id)] }
        if let id = Self.value(after: "-ETGTicket", in: arguments),
           let ticket = (try? FixtureStore().load("tickets", as: [Ticket].self))?.first(where: { $0.id == id }) {
            paths[selectedTab] = [.ticket(ticket)]
        }
        #endif
    }

    /// Opens a shared website link on top of the current tab. A booking link opens booking
    /// history, where the server decides what the signed-in customer may see.
    func open(_ link: SharedLink) {
        switch link {
        case let .event(slug):
            selectedTab = .home
            paths[.home] = [.event(slug: slug)]
        case let .movie(slug):
            selectedTab = .home
            paths[.home] = [.movieLink(slug: slug)]
        case .booking:
            selectedTab = .profile
            paths[.profile] = [.bookings]
        }
    }

    private static func value(after flag: String, in arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
        return arguments[index + 1]
    }

    func explore(category: String? = nil) {
        pendingExploreCategory = category
        selectedTab = .explore
    }
}

struct RootTabView: View {
    @Environment(AppRouter.self) private var router
    @Environment(AppContainer.self) private var container
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    var body: some View {
        @Bindable var router = router
        @Bindable var auth = container.auth
        VStack(spacing: 0) {
            // Above the tabs, so it pushes content down instead of covering a screen's title.
            CheckoutRecoveryBanner()
            TabView(selection: $router.selectedTab) {
                tab(.home, "Home", "house") { HomeView() }
                tab(.explore, "Explore", "safari") { ExploreView() }
                tab(.tickets, "Tickets", "ticket") { MyTicketsView() }
                tab(.profile, "Account", "person") { ProfileView() }
            }
        }
        .background(ETGColor.canvas.ignoresSafeArea())
        .tint(ETGColor.ink)
        // The storefront is light only, as on the website and Android (DESIGN-SYSTEM.md §1).
        .preferredColorScheme(.light)
        // Inter by default, so list and form rows without their own font match the website.
        .font(ETGFont.body)
        .sheet(isPresented: $auth.isPresentingSignIn) { SignInView().font(ETGFont.body) }
        .alert("Signed in", isPresented: Binding(
            get: { container.auth.signInNotice != nil && !container.auth.isPresentingSignIn },
            set: { if !$0 { container.auth.signInNotice = nil } }
        )) {
            Button("OK", role: .cancel) { container.auth.signInNotice = nil }
        } message: {
            Text(container.auth.signInNotice ?? "")
        }
        .alert(container.saved.lastError ?? "", isPresented: Binding(
            get: { container.saved.lastError != nil },
            set: { if !$0 { container.saved.lastError = nil } }
        )) {
            Button("OK", role: .cancel) { container.saved.lastError = nil }
        }
        .sheet(isPresented: Bindable(container.city).isPresentingPicker) { CityPickerView().font(ETGFont.body) }
        .sheet(item: $router.pendingClaim) { link in ClaimTicketView(link: link).font(ETGFont.body) }
        .onChange(of: container.auth.state) { old, state in
            // Saved events move to the account at sign-in (and when a stored session is restored).
            if case let .signedIn(user) = state {
                if case let .signedIn(before) = old, before.id == user.id {} else {
                    Task { await container.saved.signedIn() }
                }
            }
            // A signed-out phone keeps no record of anyone's checkout.
            if state == .signedOut {
                container.pendingCheckout.clear()
                // Follows are the account's: a signed-out phone knows none.
                container.follows.reset()
                container.saved.signedOut()
            }
        }
        .task { await container.features.load(from: container.engagement) }
        // The market to browse in, unless the customer already chose one.
        .task {
            let booking = container.booking
            await container.city.resolveIfNeeded(using: { try await booking.resolveMarket(region: $0) })
        }
        .task { await container.updates.check(force: true) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await container.updates.check() } }
        }
        // Kill switch: below the minimum version, nothing past this screen.
        .fullScreenCover(isPresented: .constant(container.updates.isBlocked)) {
            UpdateRequiredView(decision: container.updates.decision).font(ETGFont.body)
        }
        .alert("A new version is available", isPresented: Binding(
            get: { if case .optional = container.updates.decision { true } else { false } },
            set: { _ in }
        )) {
            Button("Update") {
                if case let .optional(_, url, _) = container.updates.decision { openURL(url) }
                container.updates.dismissOptional()
            }
            Button("Not now", role: .cancel) { container.updates.dismissOptional() }
        } message: {
            if case let .optional(_, _, message) = container.updates.decision {
                Text(message ?? "Update for the latest fixes and improvements.")
            }
        }
        .task {
            await container.auth.start()
            if container.auth.user != nil { await container.push.resume() }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-ETGSignIn") { container.auth.isPresentingSignIn = true }
            #endif
        }
    }

    private func tab<Content: View>(
        _ tab: AppTab, _ title: String, _ symbol: String, @ViewBuilder content: () -> Content
    ) -> some View {
        NavigationStack(path: Binding(
            get: { router.paths[tab, default: []] },
            set: { router.paths[tab] = $0 }
        )) {
            content()
                .navigationDestination(for: Route.self) { RouteDestination(route: $0) }
        }
        .tabItem { Label(title, systemImage: symbol) }
        .tag(tab)
    }
}

struct RouteDestination: View {
    let route: Route

    var body: some View {
        switch route {
        case let .event(slug): EventDetailView(slug: slug)
        case let .movie(movie): MovieDetailView(movie: movie)
        case let .movieLink(slug): MovieLinkView(slug: slug)
        case .movies: MoviesView()
        case let .ticket(ticket): TicketDetailView(ticket: ticket)
        case .bookings: BookingsView()
        case let .booking(booking): BookingDetailView(booking: booking)
        case .notifications: NotificationSettingsView()
        case let .selectTickets(event, sessionId): TicketSelectionView(event: event, preselectedSessionId: sessionId)
        case let .organizer(id): OrganizerView(organizationId: id)
        case .savedEvents: SavedEventsView()
        case .following: FollowingView()
        }
    }
}

extension View {
    /// The ivory canvas behind a whole screen, including under the bars.
    func etgScreenBackground() -> some View {
        background(ETGColor.canvas.ignoresSafeArea())
    }
}

/// "Please update the app": shown when this version is below the minimum and the kill switch is
/// on. One action, no way to dismiss (Android's update gate, the same words).
struct UpdateRequiredView: View {
    let decision: UpdateDecision
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(spacing: ETGSpace.lg) {
            Spacer()
            Image(systemName: "arrow.down.app")
                .font(.system(size: 56, weight: .regular))
                .foregroundStyle(ETGColor.goldText)
                .accessibilityHidden(true)
            Text("Please update the app")
                .font(ETGFont.title)
                .foregroundStyle(ETGColor.ink)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text(message)
                .font(ETGFont.body)
                .foregroundStyle(ETGColor.inkSecondary)
                .multilineTextAlignment(.center)
            Spacer()
            if case let .blocked(url, _) = decision {
                Button { openURL(url) } label: {
                    Text("Update").frame(maxWidth: .infinity)
                }
                .buttonStyle(GoldButtonStyle())
                .accessibilityIdentifier("update.required")
            }
        }
        .padding(ETGSpace.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ETGColor.canvas.ignoresSafeArea())
        .interactiveDismissDisabled()
    }

    private var message: String {
        if case let .blocked(_, message) = decision, let message { return message }
        return "This version of the app is too old to keep working. Update to carry on."
    }
}
