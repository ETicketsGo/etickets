import Foundation

/// The customer endpoints Phase 1 reads, each verified against apps/api (see README,
/// "API contract inventory"). Paths are relative to the `/api` base in the configuration.
enum CustomerAPI {
    /// GET /public/discovery — discovery/discovery.controller.ts
    static func discovery(_ scope: MarketScope = .unscoped) -> Endpoint<DiscoveryFeed> {
        Endpoint(path: "/public/discovery", query: scope.cityOrCountryItems)
    }

    /// GET /public/events — events/events.controller.ts; paginated { data, meta }.
    static func events(_ query: EventQuery) -> Endpoint<Page<EventSummary>> {
        Endpoint(path: "/public/events", query: items([
            "q": query.text,
            // Specific events by id (events.controller.ts `ids`, at most 50): only those still
            // published with a date to come come back.
            "ids": query.ids.map { $0.joined(separator: ",") },
            "category": query.category,
            "page": String(query.page),
            "pageSize": String(query.pageSize),
        ]) + (query.ids == nil ? MarketScope(city: query.city, market: query.market).eventQueryItems : []))
    }

    /// GET /public/events/:slug
    static func event(slug: String) -> Endpoint<EventDetail> {
        Endpoint(path: "/public/events/\(escaped(slug))")
    }

    /// GET /public/movies/:slug/shows — movies/movies.controller.ts
    /// Scoped like the storefront: a film's screenings in the customer's city or country only,
    /// so a US customer is not shown rupee-priced screenings in Hyderabad.
    static func movieShows(slug: String, scope: MarketScope = .unscoped) -> Endpoint<MovieShows> {
        Endpoint(path: "/public/movies/\(escaped(slug))/shows", query: scope.cityOrCountryItems)
    }

    /// GET /tickets — the signed-in customer's wallet (bearer).
    static func tickets() -> Endpoint<[Ticket]> {
        Endpoint(path: "/tickets", requiresAuth: true)
    }

    /// GET /tickets/:id — one ticket with a freshly signed code (bearer).
    static func ticket(id: String) -> Endpoint<Ticket> {
        Endpoint(path: "/tickets/\(escaped(id))", requiresAuth: true)
    }

    /// GET /bookings — the customer's bookings, newest first (bearer, paginated).
    static func bookings(page: Int = 1, pageSize: Int = 50) -> Endpoint<Page<Booking>> {
        Endpoint(path: "/bookings", query: items(["page": String(page), "pageSize": String(pageSize)]), requiresAuth: true)
    }

    /// GET /bookings/:id (bearer)
    static func booking(id: String) -> Endpoint<Booking> {
        Endpoint(path: "/bookings/\(escaped(id))", requiresAuth: true)
    }

    /// GET /refunds/booking/:id (refunds.controller.ts) - the buyer's refunds on one booking.
    static func refunds(bookingId: String) -> Endpoint<[Refund]> {
        Endpoint(path: "/refunds/booking/\(escaped(bookingId))", requiresAuth: true)
    }

    /// POST /refunds (`refundRequestSchema`): the whole booking; the server works out which
    /// tickets, how much, and whether at all.
    static func requestRefund(bookingId: String, reason: String) -> Endpoint<IgnoredResponse> {
        Endpoint(method: .post, path: "/refunds",
                 body: try? JSONEncoder.etg.encode(RefundRequestBody(bookingId: bookingId, reason: reason)), requiresAuth: true)
    }

    /// GET /receipts/booking/:bookingId (receipts.controller.ts) - the documents issued for one of
    /// the buyer's bookings: receipts, tax invoices and credit notes, oldest first.
    static func receipts(bookingId: String) -> Endpoint<[ReceiptSummary]> {
        Endpoint(path: "/receipts/booking/\(escaped(bookingId))", requiresAuth: true)
    }

    /// GET /receipts/:id/html - one document as the printable page the website opens.
    static func receiptHTML(id: String) -> Endpoint<HTMLDocument> {
        Endpoint(path: "/receipts/\(escaped(id))/html", requiresAuth: true)
    }

    /// GET /public/organizers/:id (events.controller.ts PublicOrganizersController).
    static func organizer(id: String) -> Endpoint<OrganizerProfile> {
        Endpoint(path: "/public/organizers/\(escaped(id))")
    }

    /// GET /me/following (engagement.controller.ts MeFollowingController; pageSize 1-50).
    static func following(pageSize: Int = 50) -> Endpoint<FollowingList> {
        Endpoint(path: "/me/following", query: items(["page": "1", "pageSize": String(pageSize)]), requiresAuth: true)
    }

    /// GET /me/following/:organizationId
    static func followStatus(organizationId: String) -> Endpoint<FollowStatus> {
        Endpoint(path: "/me/following/\(escaped(organizationId))", requiresAuth: true)
    }

    /// PUT /me/following/:organizationId - idempotent; grants no marketing consent.
    static func follow(organizationId: String, source: FollowSource) -> Endpoint<FollowStatus> {
        Endpoint(method: .put, path: "/me/following/\(escaped(organizationId))",
                 body: try? JSONEncoder.etg.encode(FollowBody(source: source)), requiresAuth: true)
    }

    /// DELETE /me/following/:organizationId - idempotent; withdraws email from this organizer.
    static func unfollow(organizationId: String) -> Endpoint<FollowStatus> {
        Endpoint(method: .delete, path: "/me/following/\(escaped(organizationId))", requiresAuth: true)
    }

    /// GET /capabilities (public) - the feature switches.
    static func capabilities() -> Endpoint<FeatureCapabilities> {
        Endpoint(path: "/capabilities")
    }

    /// GET /users/me/saved-events (bearer): the account's saved events, newest first, ids only.
    static func savedEvents() -> Endpoint<SavedEventsPage> {
        Endpoint(path: "/users/me/saved-events", requiresAuth: true)
    }

    /// PUT /users/me/saved-events/:eventId (bearer). Idempotent; at most 200 per person.
    static func saveEvent(_ eventId: String) -> Endpoint<SavedEventRow> {
        Endpoint(method: .put, path: "/users/me/saved-events/\(escaped(eventId))", requiresAuth: true)
    }

    /// DELETE /users/me/saved-events/:eventId (bearer). Idempotent, 204.
    static func unsaveEvent(_ eventId: String) -> Endpoint<NoContent> {
        Endpoint(method: .delete, path: "/users/me/saved-events/\(escaped(eventId))", requiresAuth: true)
    }

    /// GET /public/app-config?platform=ios: minimum and latest version, store link, kill switch.
    static func appConfig() -> Endpoint<AppVersionConfig> {
        Endpoint(path: "/public/app-config", query: [URLQueryItem(name: "platform", value: "ios")])
    }

    /// GET /auth/me (bearer)
    static func me() -> Endpoint<AuthenticatedUser> {
        Endpoint(path: "/auth/me", requiresAuth: true)
    }

    private static func items(_ pairs: KeyValuePairs<String, String?>) -> [URLQueryItem] {
        pairs.compactMap { key, value in
            guard let value, !value.isEmpty else { return nil }
            return URLQueryItem(name: key, value: value)
        }
    }

    static func escaped(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? segment
    }
}

struct EventQuery: Sendable, Equatable {
    var text: String?
    var category: String?
    var city: String?
    /// The market browsed: with a city it is that city's country, otherwise the whole country.
    var market: Market? = nil
    /// Specific events by id (saved events); nil for an ordinary search.
    var ids: [String]? = nil
    var page = 1
    var pageSize = 20
}
