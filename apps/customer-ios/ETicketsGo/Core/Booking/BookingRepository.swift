import Foundation

extension CustomerAPI {
    /// GET /public/location/cities
    static func cities(limit: Int = 30) -> Endpoint<[City]> {
        Endpoint(path: "/public/location/cities", query: [URLQueryItem(name: "limit", value: String(limit))])
    }

    /// GET /public/location/cities?country= — one market's cities only (the server filters).
    static func cities(in market: Market, limit: Int = 50) -> Endpoint<[City]> {
        Endpoint(path: "/public/location/cities", query: [
            URLQueryItem(name: "country", value: market.code), URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// GET /public/location/resolve?region= — the market to start in. `region` is the device's
    /// region setting; no location permission is asked for.
    static func resolveLocation(region: String?) -> Endpoint<LocationResolution> {
        Endpoint(path: "/public/location/resolve",
                 query: region.map { [URLQueryItem(name: "region", value: $0)] } ?? [])
    }

    /// GET /public/shows/:sessionId/seats
    static func seats(sessionId: String, section: String? = nil) -> Endpoint<SeatMap> {
        Endpoint(path: "/public/shows/\(sessionId)/seats",
                 query: section.map { [URLQueryItem(name: "section", value: $0)] } ?? [])
    }

    /// GET /public/events/:eventId/addons (public).
    static func addOns(eventId: String) -> Endpoint<[EventAddOn]> {
        Endpoint(path: "/public/events/\(escaped(eventId))/addons")
    }

    /// GET /public/events/:eventId/bundles (public).
    static func bundles(eventId: String) -> Endpoint<[EventBundle]> {
        Endpoint(path: "/public/events/\(escaped(eventId))/bundles")
    }

    /// POST /bookings/quote — public and side-effect free.
    static func quote(_ body: QuoteBody) -> Endpoint<Quote> {
        Endpoint(method: .post, path: "/bookings/quote", body: try? JSONEncoder.etg.encode(body), isSideEffectFree: true)
    }

    /// POST /bookings. One idempotency key per attempt, reused on retry, so a resent request
    /// replays the stored response instead of creating a second booking.
    static func createBooking(_ body: CreateBookingBody, idempotencyKey: String) -> Endpoint<CreatedBooking> {
        Endpoint(method: .post, path: "/bookings", body: try? JSONEncoder.etg.encode(body), requiresAuth: true,
                 headers: ["idempotency-key": idempotencyKey])
    }

    /// POST /bookings/:id/pay
    /// `returnTo: "app"` asks the server to send the buyer back to the app after the hosted
    /// page (PR #471). A fixed value, not a URL; servers that predate it ignore the body, and
    /// the return is still never treated as payment - the booking is polled.
    static func pay(bookingId: String) -> Endpoint<PaymentStart> {
        Endpoint(method: .post, path: "/bookings/\(bookingId)/pay", body: Data(#"{"returnTo":"app"}"#.utf8), requiresAuth: true)
    }

    /// POST /bookings/:id/payments/razorpay/verify — the server checks Razorpay's signature
    /// against the order it created and records the attempt. Never confirms the booking.
    static func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) -> Endpoint<RazorpayVerification> {
        Endpoint(method: .post, path: "/bookings/\(bookingId)/payments/razorpay/verify",
                 body: try? JSONEncoder().encode(proof), requiresAuth: true)
    }

    /// POST /bookings/:id/cancel — only while PENDING_PAYMENT.
    static func cancelBooking(id: String) -> Endpoint<IgnoredResponse> {
        Endpoint(method: .post, path: "/bookings/\(id)/cancel", requiresAuth: true)
    }
}

/// Booking and checkout. The repository moves the customer's choices to the server and the
/// server's answers back; it holds no pricing or availability logic of its own.
extension BookingRepository {
    /// A repository that offers no extras (test doubles, older stand-ins).
    func addOns(eventId: String) async throws -> [EventAddOn] { [] }
    func bundles(eventId: String) async throws -> [EventBundle] { [] }
    /// One market's cities, filtered here for repositories that can't ask the server to.
    func cities(in market: Market) async throws -> [City] { try await cities().filter { $0.market == market } }
    /// Repositories with no location service know nothing about where the customer is.
    func resolveMarket(region: String?) async throws -> Market? { nil }
}

protocol BookingRepository: Sendable {
    func cities() async throws -> [City]
    func cities(in market: Market) async throws -> [City]
    /// The market the server suggests starting in, or nil when it can't tell or doesn't sell there.
    func resolveMarket(region: String?) async throws -> Market?
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap
    func quote(_ body: QuoteBody) async throws -> Quote
    /// The add-ons and bundles on offer for an event (empty when none, or on an older server).
    func addOns(eventId: String) async throws -> [EventAddOn]
    func bundles(eventId: String) async throws -> [EventBundle]
    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking
    func startPayment(bookingId: String) async throws -> PaymentStart
    /// Hands Razorpay's success response to the server. Its answer is an integrity check only:
    /// the caller still polls `booking(id:)` for the confirmation.
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification
    func booking(id: String) async throws -> Booking
    func cancel(bookingId: String) async throws
}

enum BookingError: Error, Equatable, Sendable {
    /// QA/PROD builds: holds, payments and cancellations are switched off.
    case writesDisabled

    var userMessage: String {
        "Booking isn't available in the app yet. Prices and seats you see are live; nothing is reserved."
    }
}

struct RemoteBookingRepository: BookingRepository {
    let client: APIClient

    func cities() async throws -> [City] { try await client.send(CustomerAPI.cities()) }
    func cities(in market: Market) async throws -> [City] { try await client.send(CustomerAPI.cities(in: market)) }
    func resolveMarket(region: String?) async throws -> Market? {
        Market(try await client.send(CustomerAPI.resolveLocation(region: region)).scopeCountry)
    }
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap {
        try await client.send(CustomerAPI.seats(sessionId: sessionId, section: section))
    }
    func quote(_ body: QuoteBody) async throws -> Quote { try await client.send(CustomerAPI.quote(body)) }
    func addOns(eventId: String) async throws -> [EventAddOn] { try await client.send(CustomerAPI.addOns(eventId: eventId)) }
    func bundles(eventId: String) async throws -> [EventBundle] { try await client.send(CustomerAPI.bundles(eventId: eventId)) }

    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking {
        try requireWrites()
        return try await client.send(CustomerAPI.createBooking(body, idempotencyKey: idempotencyKey))
    }

    func startPayment(bookingId: String) async throws -> PaymentStart {
        try requireWrites()
        return try await client.send(CustomerAPI.pay(bookingId: bookingId))
    }

    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification {
        try requireWrites()
        return try await client.send(CustomerAPI.verifyRazorpay(bookingId: bookingId, proof: proof))
    }

    func booking(id: String) async throws -> Booking { try await client.send(CustomerAPI.booking(id: id)) }

    func cancel(bookingId: String) async throws {
        try requireWrites()
        _ = try await client.send(CustomerAPI.cancelBooking(id: bookingId))
    }

    private func requireWrites() throws {
        guard client.configuration.bookingWritesPermitted else { throw BookingError.writesDisabled }
    }
}
