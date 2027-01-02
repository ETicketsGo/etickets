import Foundation

/// Loads the JSON fixtures in Resources/MockData. They are written in the API's wire format
/// and decoded with the same decoder as live responses, so a fixture that drifts from the
/// contract fails here exactly as a real response would.
struct FixtureStore: Sendable {
    let bundle: Bundle
    /// Whole days added to every timestamp in a fixture. See `defaultDayShift`.
    let dayShift: Int

    init(bundle: Bundle = .main, dayShift: Int = FixtureStore.defaultDayShift) {
        self.bundle = bundle
        self.dayShift = dayShift
    }

    /// The day the fixtures were written for.
    static let authoredOn = Date(timeIntervalSince1970: 1_792_627_200)  // 2026-10-22T00:00:00Z

    /// The running MOCK app moves every fixture date forward by the days since `authoredOn`,
    /// so its catalog never runs out of upcoming dates; the UI tests drive that app. Unit tests
    /// pin their own clock to the authored day and read the fixtures as written. Whole days in
    /// UTC keep showtimes at the same local time.
    static let defaultDayShift: Int = {
        if NSClassFromString("XCTestCase") != nil { return 0 }
        return max(0, Int(Date.now.timeIntervalSince(authoredOn) / 86_400))
    }()

    func load<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
        guard let url = bundle.url(forResource: name, withExtension: "json") else {
            throw MockError.missingFixture(name)
        }
        let data = try Data(contentsOf: url)
        return try JSONDecoder.etg.decode(T.self, from: dayShift > 0 ? Self.shifting(data, days: dayShift) : data)
    }

    /// Every ISO-8601 UTC timestamp in the JSON text, moved by `days`.
    static func shifting(_ data: Data, days: Int) -> Data {
        guard let text = String(data: data, encoding: .utf8),
              let pattern = try? NSRegularExpression(pattern: #"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z"#)
        else { return data }
        let plain = ISO8601DateFormatter()
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let result = NSMutableString(string: text)
        for match in pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)).reversed() {
            let stamp = (text as NSString).substring(with: match.range)
            let formatter = match.range(at: 1).location == NSNotFound ? plain : fractional
            guard let date = formatter.date(from: stamp) else { continue }
            result.replaceCharacters(in: match.range, with: formatter.string(from: date.addingTimeInterval(TimeInterval(days) * 86_400)))
        }
        return Data((result as String).utf8)
    }
}

enum MockError: Error, Equatable {
    case missingFixture(String)
    case notFound(String)
}

/// A short, fixed delay so loading states are visible and exercised in MOCK.
private func simulatedLatency(_ duration: Duration) async throws {
    if duration > .zero { try await Task.sleep(for: duration) }
}

/// After `allowed` successful calls, every call fails as if offline — for exercising the saved
/// ticket path in MOCK.
final class GoesOffline: @unchecked Sendable {
    private let lock = NSLock()
    private var remaining: Int?
    init(after allowed: Int?) { remaining = allowed }
    func check() throws {
        let offline = lock.withLock { () -> Bool in
            guard let left = remaining else { return false }
            if left > 0 { remaining = left - 1; return false }
            return true
        }
        if offline { throw APIError.transport(.notConnectedToInternet) }
    }
}

/// Fails its first call, then succeeds — for exercising error and retry screens in MOCK.
final class FailOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var armed: Bool
    init(armed: Bool) { self.armed = armed }
    func check() throws {
        let fail = lock.withLock { () -> Bool in defer { armed = false }; return armed }
        if fail { throw APIError.transport(.timedOut) }
    }
}

struct MockCatalogRepository: CatalogRepository {
    var fixtures = FixtureStore()
    var latency: Duration = .milliseconds(350)
    var failOnce = FailOnce(armed: false)

    /// Like the server, a chosen city narrows the shelves to that city's events, and a market
    /// to that country's. The fixtures are all Indian, so another market has nothing on.
    func discovery(_ scope: MarketScope) async throws -> DiscoveryFeed {
        try await simulatedLatency(latency)
        try failOnce.check()
        let feed: DiscoveryFeed = try fixtures.load("discovery")
        if scope.city == nil && scope.market == nil { return feed }
        let inScope = { (e: EventSummary) in Self.matches(e.venue, scope) }
        let filmsHere = scope.market == nil || scope.market == .india
        let trending = feed.trendingEvents.filter(inScope)
        let weekend = feed.thisWeekend.filter(inScope)
        // Like the server: only categories with something on here, so an empty market shows
        // no chips that lead nowhere.
        let categories = trending.isEmpty && weekend.isEmpty && !filmsHere ? [] : feed.categories
        return DiscoveryFeed(nowShowing: filmsHere ? feed.nowShowing : [], trendingEvents: trending,
                             thisWeekend: weekend, categories: categories)
    }

    /// The server's rule: a city (in its own country) when one is chosen, otherwise the country.
    static func matches(_ venue: Venue, _ scope: MarketScope) -> Bool {
        if let city = scope.city {
            return venue.city.caseInsensitiveCompare(city) == .orderedSame
                && (scope.market == nil || Market(venue.country) == scope.market)
        }
        return scope.market == nil || Market(venue.country) == scope.market
    }

    /// Filters locally so search and categories behave believably. The real filtering
    /// (`q`, `category`, city scoping) is the server's; this is not a model of it.
    func events(_ query: EventQuery) async throws -> Page<EventSummary> {
        try await simulatedLatency(latency)
        let all: [EventSummary] = try fixtures.load("events")
        let text = query.text?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        let matches = all.filter { event in
            (query.ids == nil || query.ids!.contains(event.id))
                && (query.category == nil || event.category == query.category)
                && (query.ids != nil || Self.matches(event.venue, MarketScope(city: query.city, market: query.market)))
                && (text.isEmpty
                    || event.title.lowercased().contains(text)
                    || event.venue.name.lowercased().contains(text)
                    || event.venue.city.lowercased().contains(text))
        }
        let start = (query.page - 1) * query.pageSize
        let slice = start < matches.count ? Array(matches[start..<min(start + query.pageSize, matches.count)]) : []
        let pages = max(1, Int((Double(matches.count) / Double(query.pageSize)).rounded(.up)))
        return Page(data: slice, meta: PageMeta(
            page: query.page, pageSize: query.pageSize, total: matches.count, totalPages: pages))
    }

    func event(slug: String) async throws -> EventDetail {
        try await simulatedLatency(latency)
        let all: [EventDetail] = try fixtures.load("event-details")
        guard let match = all.first(where: { $0.slug == slug }) else { throw MockError.notFound(slug) }
        return match
    }

    func movieShows(slug: String, scope: MarketScope) async throws -> MovieShows {
        try await simulatedLatency(latency)
        let all: [MovieShows] = try fixtures.load("movie-shows")
        guard let match = all.first(where: { $0.movie.slug == slug }) else { throw MockError.notFound(slug) }
        // The fixture screenings are all in India.
        guard scope.market == nil || scope.market == .india else { return MovieShows(movie: match.movie, shows: []) }
        return match
    }
}

/// Like GET /tickets, answers only for a signed-in session. Includes whatever the MOCK
/// commerce server issued during this run.
struct MockTicketsRepository: TicketsRepository {
    let session: AuthSession
    var fixtures = FixtureStore()
    var latency: Duration = .milliseconds(350)
    var server: MockCommerceServer?
    var network = GoesOffline(after: nil)
    var refundStore = MockRefundStore()
    /// This run's assignments, invitations and accepted transfers, laid over the fixtures.
    var transfers: MockTransferStore?

    func tickets() async throws -> [Ticket] {
        try await signedIn()
        try network.check()
        return try await wallet()
    }

    func ticket(id: String) async throws -> Ticket {
        try await signedIn()
        let all = try await wallet()
        guard let match = all.first(where: { $0.id == id }) else { throw APIError.server(status: 404, code: "NOT_FOUND", message: "Ticket not found.") }
        return match
    }

    func bookings() async throws -> [Booking] {
        try await signedIn()
        return (await server?.allBookings() ?? []) + (try fixtures.load("bookings") as [Booking])
    }

    func booking(id: String) async throws -> Booking {
        try await signedIn()
        if let live = try? await server?.booking(id: id) { return live }
        let all: [Booking] = try fixtures.load("bookings")
        guard let match = all.first(where: { $0.id == id }) else { throw APIError.server(status: 404, code: "NOT_FOUND", message: "Booking not found.") }
        return match
    }

    func refunds(bookingId: String) async throws -> [Refund] {
        try await signedIn()
        return await refundStore.refunds(for: bookingId)
    }

    /// Simulated: records a request and refunds nothing. Refuses a second request while one is
    /// open, with the server's own words, and a booking whose window is not open.
    func requestRefund(bookingId: String, reason: String) async throws {
        let booking = try await booking(id: bookingId)
        guard case .open = RefundWindow.of(booking) else {
            throw APIError.server(status: 409, code: "REFUND_NOT_ELIGIBLE", message: "This booking is not eligible for a refund.")
        }
        try await refundStore.request(bookingId: bookingId, reason: reason)
    }

    /// One sample receipt for a confirmed paid booking, as the server issues on confirmation.
    func receipts(bookingId: String) async throws -> [ReceiptSummary] {
        let booking = try await booking(id: bookingId)
        guard booking.status.uppercased() == "CONFIRMED", booking.totalMinor > 0 else { return [] }
        return [ReceiptSummary(id: "rcp-\(booking.id)", number: "SAMPLE-\(booking.reference ?? booking.id)",
                               kind: booking.currency == "INR" ? "TAX_INVOICE" : "RECEIPT",
                               issuedAt: booking.confirmedAt ?? booking.createdAt, currency: booking.currency,
                               totalMinor: booking.totalMinor, taxMinor: booking.taxMinor)]
    }

    /// A plain page that says it is a sample, so it can't be mistaken for a real document.
    func receiptHTML(id: String) async throws -> String {
        try await signedIn()
        let bookingId = String(id.dropFirst("rcp-".count))
        let booking = try await booking(id: bookingId)
        let total = Formatters.money(minor: booking.totalMinor, currency: booking.currency)
        return """
        <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
        <title>Sample receipt</title></head><body style="font-family:-apple-system;padding:24px">
        <p><strong>SAMPLE - not a real document</strong></p><h1>\(booking.event.title)</h1>
        <p>Booking \(booking.reference ?? booking.id)</p><p>Total \(total)</p></body></html>
        """
    }

    private func wallet() async throws -> [Ticket] {
        let all: [Ticket] = (await server?.issuedTickets ?? []) + (try fixtures.load("tickets") as [Ticket])
        guard let transfers else { return all }
        return await transfers.apply(to: all)
    }

    private func signedIn() async throws {
        try await simulatedLatency(latency)
        guard await session.accessToken() != nil else { throw APIError.unauthorized }
    }
}

/// MOCK refunds, in memory for the life of the app.
actor MockRefundStore {
    private var byBooking: [String: [Refund]] = [:]

    func refunds(for bookingId: String) -> [Refund] { byBooking[bookingId] ?? [] }

    func request(bookingId: String, reason: String) throws {
        if refunds(for: bookingId).contains(where: \.isOpen) {
            throw APIError.server(status: 409, code: "REFUND_NOT_ELIGIBLE", message: "No refundable tickets in this booking.")
        }
        let refund = Refund(id: "rfd-\(UUID().uuidString.prefix(8))", status: "REQUESTED", amountMinor: nil, currency: nil,
                            reason: reason, createdAt: .now)
        byBooking[bookingId, default: []].append(refund)
    }
}
