import Foundation

// Feature code depends on these protocols only. MOCK builds get the fixture-backed
// implementations; QA/PROD get the remote ones. Swapping one for the other is the
// whole of the "replace mocks with NestJS" step — no view or view model changes.

protocol CatalogRepository: Sendable {
    func discovery(_ scope: MarketScope) async throws -> DiscoveryFeed
    func events(_ query: EventQuery) async throws -> Page<EventSummary>
    func event(slug: String) async throws -> EventDetail
    func movieShows(slug: String, scope: MarketScope) async throws -> MovieShows
}

protocol TicketsRepository: Sendable {
    func tickets() async throws -> [Ticket]
    func ticket(id: String) async throws -> Ticket
    func bookings() async throws -> [Booking]
    func booking(id: String) async throws -> Booking
    func refunds(bookingId: String) async throws -> [Refund]
    func requestRefund(bookingId: String, reason: String) async throws
    func receipts(bookingId: String) async throws -> [ReceiptSummary]
    func receiptHTML(id: String) async throws -> String
}

extension TicketsRepository {
    /// Defaults for repositories that issue no documents (test doubles).
    func receipts(bookingId: String) async throws -> [ReceiptSummary] { [] }
    func receiptHTML(id: String) async throws -> String { throw APIError.notConfigured }
}

// MARK: - Remote (QA / PROD)

struct RemoteCatalogRepository: CatalogRepository {
    let client: APIClient

    func discovery(_ scope: MarketScope) async throws -> DiscoveryFeed { try await client.send(CustomerAPI.discovery(scope)) }
    func events(_ query: EventQuery) async throws -> Page<EventSummary> {
        try await client.send(CustomerAPI.events(query))
    }
    func event(slug: String) async throws -> EventDetail { try await client.send(CustomerAPI.event(slug: slug)) }
    func movieShows(slug: String, scope: MarketScope) async throws -> MovieShows {
        try await client.send(CustomerAPI.movieShows(slug: slug, scope: scope))
    }
}

struct RemoteTicketsRepository: TicketsRepository {
    let client: APIClient

    func tickets() async throws -> [Ticket] { try await client.send(CustomerAPI.tickets()) }
    func ticket(id: String) async throws -> Ticket { try await client.send(CustomerAPI.ticket(id: id)) }
    /// Every page, newest first (the API caps a page at 100). Bounded so a runaway total can't loop.
    func bookings() async throws -> [Booking] {
        var all: [Booking] = []
        var page = 1
        while page <= 20 {
            let result = try await client.send(CustomerAPI.bookings(page: page, pageSize: 100))
            all += result.data
            if result.data.isEmpty || page >= result.meta.totalPages { break }
            page += 1
        }
        return all
    }
    func booking(id: String) async throws -> Booking { try await client.send(CustomerAPI.booking(id: id)) }
    func refunds(bookingId: String) async throws -> [Refund] { try await client.send(CustomerAPI.refunds(bookingId: bookingId)) }
    /// Changes booking data, so it follows the booking-writes switch like holds and cancels.
    func requestRefund(bookingId: String, reason: String) async throws {
        guard client.configuration.bookingWritesPermitted else { throw BookingError.writesDisabled }
        _ = try await client.send(CustomerAPI.requestRefund(bookingId: bookingId, reason: reason))
    }
    func receipts(bookingId: String) async throws -> [ReceiptSummary] {
        try await client.send(CustomerAPI.receipts(bookingId: bookingId))
    }
    func receiptHTML(id: String) async throws -> String { try await client.send(CustomerAPI.receiptHTML(id: id)).html }
}

extension CatalogRepository {
    /// Discovery with no city or market scope.
    func discovery() async throws -> DiscoveryFeed { try await discovery(.unscoped) }
    func discovery(city: String?) async throws -> DiscoveryFeed { try await discovery(MarketScope(city: city, market: nil)) }
    /// A film's screenings everywhere (tests, and callers with no market).
    func movieShows(slug: String) async throws -> MovieShows { try await movieShows(slug: slug, scope: .unscoped) }
}
