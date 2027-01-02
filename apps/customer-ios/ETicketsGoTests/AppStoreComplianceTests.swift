import Foundation
import Testing
@testable import ETicketsGo

// App Store payment rules (docs/app-store-payments.md), the event-page fields brought level with
// web and Android (docs/feature-parity.md), receipts, and the compliance wording.

private func events() throws -> [EventDetail] {
    try FixtureStore().load("event-details", as: [EventDetail].self)
}

/// A fixture event with its attendance mode (and anything else) changed.
private func fixtureEvent(_ slug: String, _ patch: (inout [String: Any]) -> Void = { _ in }) throws -> EventDetail {
    let found = try #require(try events().first { $0.slug == slug })
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    var json = try JSONSerialization.jsonObject(with: encoder.encode(found)) as! [String: Any]
    patch(&json)
    return try JSONDecoder.etg.decode(EventDetail.self, from: JSONSerialization.data(withJSONObject: json))
}

private let onlineSlug = "songwriting-masterclass-online"
private let jazzSlug = "monsoon-jazz-nights-hyderabad"
private let freeSlug = "deccan-street-food-festival-hyderabad"

private final class NoBookings: BookingRepository, @unchecked Sendable {
    var created = 0
    func cities() async throws -> [City] { [] }
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap { throw APIError.transport(.timedOut) }
    func quote(_ body: QuoteBody) async throws -> Quote { throw APIError.transport(.timedOut) }
    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking {
        created += 1
        throw APIError.transport(.timedOut)
    }
    func startPayment(bookingId: String) async throws -> PaymentStart { throw APIError.transport(.timedOut) }
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification { throw APIError.transport(.timedOut) }
    func booking(id: String) async throws -> Booking { throw APIError.transport(.timedOut) }
    func cancel(bookingId: String) async throws {}
}

@Suite("App Store: online events are not sold in the app")
@MainActor
struct OnlineEventPurchaseTests {
    @Test("Paid tickets: in person and hybrid are sellable; online is not; unknown counts as in person")
    func paidByMode() {
        #expect(InAppPurchasePolicy.paidTicketsSellable(attendanceMode: "IN_PERSON"))
        #expect(InAppPurchasePolicy.paidTicketsSellable(attendanceMode: "HYBRID"))
        #expect(InAppPurchasePolicy.paidTicketsSellable(attendanceMode: nil))
        #expect(!InAppPurchasePolicy.paidTicketsSellable(attendanceMode: "ONLINE"))
        #expect(!InAppPurchasePolicy.paidTicketsSellable(attendanceMode: "online"))
    }

    @Test("An online event's free tier can be booked; its paid tier can't, and shows no price")
    func onlineTiers() throws {
        let event = try fixtureEvent(onlineSlug)
        #expect(event.isOnline)
        let types = event.sessions.flatMap(\.ticketTypes)
        let free = try #require(types.first { $0.priceMinor == 0 })
        let paid = try #require(types.first { $0.priceMinor > 0 })
        #expect(EventDetailView.buyable(free, event))
        #expect(!EventDetailView.buyable(paid, event))
        #expect(EventDetailView.unavailableReason(paid, event, timeZone: nil) == "Not available in the app")
        #expect(EventDetailView.unavailableReason(free, event, timeZone: nil) == nil)
        #expect(InAppPurchasePolicy.withholdsTiers(event))
        #expect(!InAppPurchasePolicy.nothingSellable(event))
        // The summary price is the free tier's, never the paid one.
        #expect(EventDetailViewModel.lowestPrice(event)?.minor == 0)
    }

    @Test("An online event with only paid tiers offers nothing, and says so in neutral words")
    func onlinePaidOnly() throws {
        let event = try fixtureEvent(jazzSlug) { $0["attendanceMode"] = "ONLINE" }
        #expect(InAppPurchasePolicy.nothingSellable(event))
        #expect(event.sessions.flatMap(\.ticketTypes).allSatisfy { !EventDetailView.buyable($0, event) })
        #expect(EventDetailViewModel.lowestPrice(event) == nil)
        let sessions = EventDetailViewModel.upcomingSessions(event, now: FixtureStore.authoredOn)
        #expect(EventDetailView.unavailableTitle(event, sessions: sessions) == "Not available in the app")
        // No steering: nothing mentions another way or place to pay.
        for text in [InAppPurchasePolicy.onlineUnavailableMessage, InAppPurchasePolicy.onlineFreeOnlyMessage,
                     InAppPurchasePolicy.onlinePaymentUnavailable, InAppPurchasePolicy.tierUnavailable] {
            for word in ["website", "web", "eticketsgo.com", "browser", "elsewhere", "online at", "http"] {
                #expect(!text.lowercased().contains(word), "\"\(text)\" mentions \(word)")
            }
        }
    }

    @Test("Hybrid and in-person events stay purchasable; a free online event is free to book")
    func otherModes() throws {
        for mode in ["HYBRID", "IN_PERSON"] {
            let event = try fixtureEvent(jazzSlug) { $0["attendanceMode"] = mode }
            #expect(!InAppPurchasePolicy.withholdsTiers(event))
            #expect(event.sessions.flatMap(\.ticketTypes).contains { $0.priceMinor > 0 && EventDetailView.buyable($0, event) })
        }
        let free = try fixtureEvent(freeSlug) { $0["attendanceMode"] = "ONLINE" }
        #expect(!InAppPurchasePolicy.withholdsTiers(free))
        #expect(free.sessions.flatMap(\.ticketTypes).contains { EventDetailView.buyable($0, free) })
    }

    @Test("Steppers stop at zero for a paid online tier; the free tier can be chosen")
    func steppers() throws {
        let event = try fixtureEvent(onlineSlug)
        let model = TicketSelectionViewModel(event: event, repository: NoBookings(), configuration: .mock)
        let types = try #require(model.session?.ticketTypes)
        let paid = try #require(types.first { $0.priceMinor > 0 })
        let free = try #require(types.first { $0.priceMinor == 0 })
        #expect(model.cap(paid) == 0)
        model.setQuantity(paid, 1)
        #expect(model.quantity(paid) == 0)
        model.setQuantity(free, 1)
        #expect(model.quantity(free) == 1)
        #expect(model.selectionSellable)
    }

    @Test("Seats of a paid tier at an online event are refused before anything is sent")
    func seatsRefused() async throws {
        let event = try fixtureEvent(onlineSlug) { json in
            var sessions = json["sessions"] as! [[String: Any]]
            sessions[0]["seatBased"] = true
            json["sessions"] = sessions
        }
        // Pretend the seat map loaded with a seat in the paid tier's category.
        let seat = SeatMap.Seat(id: "a1", label: "1", colIndex: 0, categoryId: "c-full", kind: "SEAT", status: "AVAILABLE")
        let map = SeatMap(view: "seats", sessionId: "ses-online-1",
                          sections: [SeatMap.Section(id: "s", name: "S", rows: [SeatMap.Row(label: "A", seats: [seat])], availableCount: 1, totalCount: 1)],
                          categories: [SeatMap.Category(id: "c-full", ticketTypeId: "tt-online-full", name: "Full", colorHex: nil, priceMinor: 99900)])
        let stub = SeatStub(map: map)
        let seated = TicketSelectionViewModel(event: event, repository: stub, configuration: .mock)
        await seated.loadSeatMap()
        seated.toggle(seat)
        #expect(seated.items.first?.ticketTypeId == "tt-online-full")
        #expect(!seated.selectionSellable)
        await seated.reserve(buyer: AuthenticatedUser(id: "u", email: "a@b.co", fullName: "A", roles: [], organizationId: nil))
        #expect(seated.reserveError == InAppPurchasePolicy.onlineUnavailableMessage)
        #expect(stub.created == 0)
    }

    @Test("A pending booking for an online event can't be resumed for payment in the app")
    func noResume() throws {
        let json = #"""
        {"id":"bk","eventId":"e","eventSessionId":"s","reference":"R","buyerName":"A","buyerEmail":"a@b.co",
         "status":"PENDING_PAYMENT","currency":"INR","subtotalMinor":1000,"bookingFeeMinor":0,"paymentFeeMinor":0,
         "discountMinor":0,"customerFeeMinor":0,"totalMinor":1000,"holdExpiresAt":"2030-01-01T00:00:00Z",
         "confirmedAt":null,"cancelledAt":null,"createdAt":"2026-12-01T00:00:00Z",
         "event":{"title":"T","slug":"t","attendanceMode":"MODE"},"eventSession":{"startsAt":"2030-01-02T00:00:00Z"}}
        """#
        func booking(_ mode: String) throws -> Booking {
            try JSONDecoder.etg.decode(Booking.self, from: Data(json.replacingOccurrences(of: "MODE", with: mode).utf8))
        }
        let now = FixtureStore.authoredOn
        #expect(!BookingDetailView.canResume(try booking("ONLINE"), now: now))
        #expect(BookingDetailView.paymentWithheld(try booking("ONLINE"), now: now))
        #expect(BookingDetailView.canResume(try booking("HYBRID"), now: now))
        #expect(BookingDetailView.canResume(try booking("IN_PERSON"), now: now))
        #expect(!BookingDetailView.paymentWithheld(try booking("IN_PERSON"), now: now))
    }

    @Test("Cards show no price for a paid online event, and still say Free for a free one")
    func cardPrices() throws {
        let cards = try FixtureStore().load("events", as: [EventSummary].self)
        var paidOnline = try #require(cards.first { $0.slug == jazzSlug })
        paidOnline.attendanceMode = "ONLINE"
        #expect(!InAppPurchasePolicy.showsPrice(paidOnline))
        #expect(InAppPurchasePolicy.showsPrice(try #require(cards.first { $0.slug == onlineSlug })))
        #expect(InAppPurchasePolicy.showsPrice(try #require(cards.first { $0.slug == jazzSlug })))
    }
}

private final class SeatStub: BookingRepository, @unchecked Sendable {
    let map: SeatMap
    var created = 0
    init(map: SeatMap) { self.map = map }
    func cities() async throws -> [City] { [] }
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap { map }
    func quote(_ body: QuoteBody) async throws -> Quote { throw APIError.transport(.timedOut) }
    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking {
        created += 1
        throw APIError.transport(.timedOut)
    }
    func startPayment(bookingId: String) async throws -> PaymentStart { throw APIError.transport(.timedOut) }
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification { throw APIError.transport(.timedOut) }
    func booking(id: String) async throws -> Booking { throw APIError.transport(.timedOut) }
    func cancel(bookingId: String) async throws {}
}

@Suite("Event page parity: age limit, terms, artists, verified organizer, content label")
struct EventParityTests {
    @Test("The new fields decode from the fixture and from a recorded QA response")
    func decodes() throws {
        let event = try fixtureEvent(jazzSlug)
        #expect(event.ageLimit == 16)
        #expect(EventDetailView.ageLimitText(16) == "Age limit: 16+")
        #expect(event.organizer.verified == true)
        #expect(event.artists?.map(\.name) == ["Meera Quartet", "Arjun Rao"])
        #expect(event.artists?.first?.role == "Headliner")
        #expect(event.terms.count == 3)

        let url = try #require(Bundle(for: BundleToken.self).url(forResource: "qa-event-detail", withExtension: "json"))
        let recorded = try JSONDecoder.etg.decode(EventDetail.self, from: Data(contentsOf: url))
        #expect(recorded.contentLabel == "DEMO")
        #expect(recorded.organizer.verified == false)
        #expect(recorded.ageLimit == nil)
    }

    @Test("Terms become numbered points: blank lines and the organizer's own numbering dropped")
    func termsList() throws {
        let event = try fixtureEvent(jazzSlug) { $0["termsAndConditions"] = "1. No re-entry\n\n- Bags are searched\n  • Be on time  \n" }
        #expect(event.terms == ["No re-entry", "Bags are searched", "Be on time"])
        #expect(try fixtureEvent(freeSlug).terms.isEmpty)
    }

    @Test("Sharing an event shares its page on the configured website")
    func shareLink() throws {
        let event = try fixtureEvent(jazzSlug)
        #expect(EventDetailView.shareURL(event, webHost: "qa.eticketsgo.com")?.absoluteString
            == "https://qa.eticketsgo.com/events/monsoon-jazz-nights-hyderabad")
        #expect(EventDetailView.shareURL(event, webHost: nil)?.host() == "eticketsgo.com")
    }

    @Test("Content labels read as on web and Android; production sends none")
    func contentLabels() {
        #expect(ContentLabelBadge.text(for: "DEMO") == "Sample event")
        #expect(ContentLabelBadge.text(for: "test") == "Test event")
        #expect(ContentLabelBadge.text(for: nil) == nil)
        #expect(ContentLabelBadge.text(for: "OTHER") == nil)
    }
}

private final class BundleToken {}

@Suite("Receipts")
struct ReceiptTests {
    let qa = AppConfiguration(environment: .qa, apiBaseURL: URL(string: "https://api-qa.eticketsgo.com/api")!, allowsMutations: true)

    @Test("A booking's documents come from GET /receipts/booking/:id, with the bearer token")
    func listsForBooking() async throws {
        let transport = StubTransport(json: #"""
        [{"id":"r1","number":"INV-2026-0001","kind":"TAX_INVOICE","issuedAt":"2026-11-02T10:00:00.000Z","currency":"INR","totalMinor":170380,"taxMinor":25990}]
        """#)
        let repo = RemoteTicketsRepository(client: APIClient(configuration: qa, transport: transport, tokens: FixedToken()))
        let receipts = try await repo.receipts(bookingId: "bk 1")
        #expect(receipts.first?.kindLabel == "Tax invoice")
        #expect(receipts.first?.totalMinor == 170380)
        let request = try #require(transport.requests.first)
        #expect(request.url?.path() == "/api/receipts/booking/bk%201")
        #expect(request.httpMethod == "GET")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
    }

    @Test("The printable document is the server's HTML, handed over as text")
    func html() async throws {
        let transport = StubTransport(json: "<!doctype html><h1>Receipt</h1>")
        let repo = RemoteTicketsRepository(client: APIClient(configuration: qa, transport: transport, tokens: FixedToken()))
        #expect(try await repo.receiptHTML(id: "r1") == "<!doctype html><h1>Receipt</h1>")
        #expect(transport.requests.first?.url?.path() == "/api/receipts/r1/html")
    }

    @Test("Kinds read in words; an unknown kind is shown readably")
    func kinds() {
        func kind(_ value: String) -> String {
            ReceiptSummary(id: "r", number: "N", kind: value, issuedAt: .now, currency: "INR", totalMinor: 1).kindLabel
        }
        #expect(kind("RECEIPT") == "Receipt")
        #expect(kind("CREDIT_NOTE") == "Credit note")
        #expect(kind("TAX_INVOICE") == "Tax invoice")
    }

    @Test("MOCK issues a clearly marked sample for a confirmed booking, written to a private file")
    func mockSample() async throws {
        let repo = MockTicketsRepository(session: await signedInSession(), latency: .zero)
        let receipts = try await repo.receipts(bookingId: "bkg-3")
        let receipt = try #require(receipts.first)
        let html = try await repo.receiptHTML(id: receipt.id)
        #expect(html.contains("SAMPLE - not a real document"))
        let file = try ReceiptFile.write(html: html, number: "INV/2026 01")
        #expect(file.url.lastPathComponent == "INV-2026-01.html")
        #expect(FileManager.default.fileExists(atPath: file.url.path()))
        file.remove()
        #expect(!FileManager.default.fileExists(atPath: file.url.path()))
    }
}

@Suite("App Store compliance wording")
@MainActor
struct ComplianceWordingTests {
    @Test("Account deletion explains what happens, including for tickets and kept records")
    func deletionConsequences() {
        let text = DeleteAccountView.consequences.map { $0.title + " " + $0.detail }.joined(separator: " ")
        #expect(text.contains("signed out everywhere"))
        #expect(text.contains("stay valid"))
        #expect(text.contains("tax"))
    }

    @Test("Sign-in links the terms and privacy policy on the configured web host")
    func legalLinks() {
        let notice = SignInView.legalNotice(webHost: "qa.eticketsgo.com")
        let links = notice.runs.compactMap(\.link).map(\.absoluteString)
        #expect(links == ["https://qa.eticketsgo.com/terms", "https://qa.eticketsgo.com/privacy"])
        #expect(SignInView.legalNotice(webHost: nil).runs.compactMap(\.link).first?.host() == "eticketsgo.com")
    }

    @Test("Customer-facing booking messages don't talk about builds")
    func noBuildWording() {
        #expect(!BookingError.writesDisabled.userMessage.lowercased().contains("build"))
    }
}
