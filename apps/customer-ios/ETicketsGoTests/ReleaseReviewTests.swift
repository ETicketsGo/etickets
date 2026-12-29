import Foundation
import Testing
@testable import ETicketsGo

// Behaviour added in the December 2026 release review: the app catching up with API, web and
// Android changes made since November (sell during the event, online events, payments not yet
// set up, boxes sold whole, sectioned venues, honest payment wording, idempotency rules).

/// A booking repository whose answers each test sets.
private final class StubBookingRepository: BookingRepository, @unchecked Sendable {
    var seatMaps: [String?: SeatMap] = [:]
    var requestedSections: [String?] = []
    var createResult: Result<CreatedBooking, Error> = .failure(APIError.transport(.timedOut))
    var cancelError: Error?
    var bookingStatus = "PENDING_PAYMENT"
    var keys: [String] = []
    var bodies: [Data] = []

    func cities() async throws -> [City] { [] }
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap {
        requestedSections.append(section)
        guard let map = seatMaps[section] else { throw APIError.server(status: 404, code: nil, message: nil) }
        return map
    }
    func quote(_ body: QuoteBody) async throws -> Quote { throw APIError.transport(.timedOut) }
    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking {
        keys.append(idempotencyKey)
        bodies.append((try? { let e = JSONEncoder(); e.outputFormatting = .sortedKeys; return try e.encode(body) }()) ?? Data())
        return try createResult.get()
    }
    func startPayment(bookingId: String) async throws -> PaymentStart { throw APIError.transport(.timedOut) }
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification {
        throw APIError.transport(.timedOut)
    }
    func booking(id: String) async throws -> Booking {
        var json = try JSONSerialization.jsonObject(with: Data(bookingJSON.utf8)) as! [String: Any]
        json["status"] = bookingStatus
        return try JSONDecoder.etg.decode(Booking.self, from: JSONSerialization.data(withJSONObject: json))
    }
    func cancel(bookingId: String) async throws { if let cancelError { throw cancelError } }
}

private let bookingJSON = #"""
{"id":"bk-1","eventId":"e","eventSessionId":"s","reference":"ETG-1","buyerName":"A","buyerEmail":"a@b.co",
 "status":"PENDING_PAYMENT","currency":"INR","subtotalMinor":1000,"bookingFeeMinor":0,"paymentFeeMinor":0,
 "discountMinor":0,"customerFeeMinor":0,"totalMinor":1000,"holdExpiresAt":"2030-01-01T00:00:00Z",
 "confirmedAt":null,"cancelledAt":null,"createdAt":"2026-12-01T00:00:00Z",
 "event":{"title":"T","slug":"t"},"eventSession":{"startsAt":"2030-01-02T00:00:00Z"}}
"""#

private func decodeBooking(_ patch: [String: Any]) throws -> Booking {
    var json = try JSONSerialization.jsonObject(with: Data(bookingJSON.utf8)) as! [String: Any]
    for (key, value) in patch { json[key] = value }
    return try JSONDecoder.etg.decode(Booking.self, from: JSONSerialization.data(withJSONObject: json))
}

private func jazz(_ patch: (inout [String: Any]) -> Void = { _ in }) throws -> EventDetail {
    let events = try FixtureStore().load("event-details", as: [EventDetail].self)
    let first = try #require(events.first)
    let data = try JSONEncoder.etgTest.encode(first)
    var json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
    patch(&json)
    return try JSONDecoder.etg.decode(EventDetail.self, from: JSONSerialization.data(withJSONObject: json))
}

extension JSONEncoder {
    static var etgTest: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }
}

private let buyer = AuthenticatedUser(id: "u1", email: "a@b.co", fullName: "A", roles: ["CUSTOMER"], organizationId: nil)

private func mockTickets() async throws -> [Ticket] {
    try await MockTicketsRepository(session: await signedInSession(), latency: .zero).tickets()
}

@Suite("Release review: bookings")
@MainActor
struct ReleaseBookingTests {
    @Test("'Paid' only once money has moved; pay-at-venue and pending say what they are")
    func amountLabel() throws {
        #expect(try decodeBooking(["status": "PENDING_PAYMENT"]).amountLabel == "Total")
        #expect(try decodeBooking(["status": "CANCELLED"]).amountLabel == "Total")
        #expect(try decodeBooking(["status": "CONFIRMED"]).amountLabel == "Total paid")
        #expect(try decodeBooking(["status": "CONFIRMED", "payment": ["status": "PENDING"]]).amountLabel == "Total")
        #expect(try decodeBooking(["status": "CONFIRMED", "payment": ["status": "SUCCEEDED"]]).amountLabel == "Total paid")
        #expect(try decodeBooking(["status": "PENDING_PAYMENT", "paymentMethod": "CASH"]).amountLabel == "To pay at the venue")
        #expect(try decodeBooking(["status": "CONFIRMED", "totalMinor": 0]).amountLabel == "Total")
    }

    @Test("A pay-at-venue reservation is never offered as an unfinished online checkout")
    func cashNotResumable() throws {
        let inPerson: [String: Any] = ["title": "T", "slug": "t", "attendanceMode": "IN_PERSON"]
        let online = try decodeBooking(["event": inPerson])
        let cash = try decodeBooking(["paymentMethod": "CASH", "event": inPerson])
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(BookingDetailView.canResume(online, now: now))
        #expect(!BookingDetailView.canResume(cash, now: now))
        #expect(BookingDetailView.resumable(cash).paymentMethod == .cash)
    }

    @Test("The website's cancel return is read as a cancel, its success return as a success")
    func returnKinds() throws {
        let cancel = try #require(URL(string: "etgnative://checkout/cancel?booking=bk-1"))
        let success = try #require(URL(string: "etgnative://checkout/return?booking=bk-1"))
        #expect(PaymentReturn.parse(cancel, appScheme: "etgnative", webHost: nil)?.kind == .cancel)
        #expect(PaymentReturn.parse(success, appScheme: "etgnative", webHost: nil)?.kind == .success)
    }

    @MainActor
    @Test("Releasing tickets the customer has in fact paid for follows the booking to confirmation")
    func cancelAfterPayment() async throws {
        let repo = StubBookingRepository()
        repo.cancelError = APIError.server(status: 409, code: "BOOKING_PAYMENT_RECEIVED", message: "Your payment has been received.")
        repo.bookingStatus = "CONFIRMED"
        let created = BookingDetailView.resumable(try decodeBooking(["event": ["title": "T", "slug": "t", "attendanceMode": "IN_PERSON"]]))
        let model = CheckoutViewModel(created: created, repository: repo, environment: .mock)
        await model.cancel()
        #expect(model.phase == .confirmed(reference: "ETG-1"))
        #expect(model.error == nil)
    }
}

@Suite("Release review: events")
@MainActor
struct ReleaseEventTests {
    @Test("New event fields decode: online, payments not ready, ended, seller, running sessions, tier windows")
    func decodesNewFields() throws {
        let event = try jazz { json in
            json["attendanceMode"] = "ONLINE"
            json["paidSalesReady"] = false
            json["ended"] = false
            var organizer = json["organizer"] as! [String: Any]
            organizer["seller"] = ["legalName": "Riverside Arts LLP", "city": "Hyderabad", "region": "Telangana", "country": "IN"]
            json["organizer"] = organizer
            var sessions = json["sessions"] as! [[String: Any]]
            sessions[0]["salesCloseAt"] = "2030-01-01T00:00:00Z"
            sessions[0]["started"] = true
            var types = sessions[0]["ticketTypes"] as! [[String: Any]]
            types[0]["saleState"] = "NOT_YET"
            types[0]["salesStartAt"] = "2030-01-01T00:00:00Z"
            sessions[0]["ticketTypes"] = types
            json["sessions"] = sessions
        }
        #expect(event.isOnline)
        #expect(event.paidSalesBlocked)
        #expect(event.organizer.seller?.line == "Riverside Arts LLP, Hyderabad, Telangana, IN")
        #expect(event.sessions[0].started == true)
        #expect(event.sessions[0].ticketTypes[0].isOnSale == false)
    }

    @Test("A running session is on sale until sales close, then it's gone")
    func runningSession() throws {
        let event = try jazz()
        let base = try #require(event.sessions.first)
        let now = base.startsAt.addingTimeInterval(3600)
        let data = try JSONEncoder.etgTest.encode(base)
        var json = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        json["salesCloseAt"] = ISO8601DateFormatter().string(from: base.startsAt.addingTimeInterval(2 * 3600))
        json["endsAt"] = ISO8601DateFormatter().string(from: base.startsAt.addingTimeInterval(4 * 3600))
        let running = try JSONDecoder.etg.decode(EventSession.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(running.isRunningOnSale(now: now))
        #expect(running.salesOpen(now: now))
        #expect(!running.salesOpen(now: base.startsAt.addingTimeInterval(3 * 3600)))
        // Without a sales window (the default), a started session is no longer sold.
        #expect(!base.salesOpen(now: base.startsAt.addingTimeInterval(60)))
    }

    @Test("Tiers that can't be bought get a reason and no stepper")
    func tierReasons() throws {
        let blocked = try jazz { json in json["paidSalesReady"] = false }
        let open = try jazz()
        let paid = try #require(open.sessions.flatMap(\.ticketTypes).first { $0.priceMinor > 0 && $0.available > 0 })
        #expect(EventDetailView.buyable(paid, open))
        #expect(!EventDetailView.buyable(paid, blocked))
        #expect(EventDetailView.unavailableReason(paid, blocked, timeZone: nil) == "Not on sale yet")

        var closed = paid
        closed.saleState = "CLOSED"
        #expect(EventDetailView.unavailableReason(closed, open, timeZone: nil) == "Sales closed")
        #expect(!EventDetailView.buyable(closed, open))
    }

    @Test("An online ticket says so instead of a placeholder venue")
    func onlineTicketPlace() async throws {
        var ticket = try #require(try await mockTickets().first)
        ticket.attendanceMode = "ONLINE"
        #expect(TicketDetailView.place(ticket) == "Online event")
    }
}

@Suite("Release review: seats and reservations")
@MainActor
struct ReleaseSeatTests {
    private func seat(_ id: String, _ status: String = "AVAILABLE", kind: String = "SEAT") -> SeatMap.Seat {
        SeatMap.Seat(id: id, label: id, colIndex: 0, categoryId: "c", kind: kind, status: status)
    }

    private func seatedEvent() throws -> EventDetail {
        try jazz { json in
            var sessions = json["sessions"] as! [[String: Any]]
            sessions[0]["seatBased"] = true
            json["sessions"] = sessions
        }
    }

    @Test("A box is chosen and released whole; a part-sold box can't be chosen")
    func wholeRows() async throws {
        let box = SeatMap.Row(label: "B1", seats: [seat("b1"), seat("gap", kind: "GAP"), seat("b2"), seat("b3", "BLOCKED")])
        #expect(SeatMap.wholeUnit(box).map(\.id) == ["b1", "b2"])
        let partSold = SeatMap.Row(label: "B2", seats: [seat("c1", "SOLD"), seat("c2", "BLOCKED")])
        #expect(SeatMap.wholeUnit(partSold).isEmpty)

        let section = SeatMap.Section(id: "boxes", name: "Boxes", rows: [box, partSold], availableCount: 2, totalCount: 4, soldWhole: true)
        let repo = StubBookingRepository()
        repo.seatMaps[nil] = SeatMap(view: "seats", sessionId: "s", sections: [section], categories: [])
        let model = TicketSelectionViewModel(event: try seatedEvent(), repository: repo, configuration: .mock)
        await model.loadSeatMap()
        model.toggle(box.seats[2], row: box, section: section)
        #expect(Set(model.seats.map(\.id)) == ["b1", "b2"])
        model.toggle(box.seats[0], row: box, section: section)
        #expect(model.seats.isEmpty)
        model.toggle(partSold.seats[1], row: partSold, section: section)
        #expect(model.seats.isEmpty)
    }

    @Test("A sectioned venue opens the overview, then the chosen block's seats")
    func sections() async throws {
        let repo = StubBookingRepository()
        repo.seatMaps[nil] = SeatMap(view: "overview", sessionId: "s", sections: [
            SeatMap.Section(id: "north", name: "North Stand", rows: nil, availableCount: 40, totalCount: 100, kind: "SECTION"),
        ], categories: [])
        repo.seatMaps["north"] = SeatMap(view: "seats", sessionId: "s", sections: [
            SeatMap.Section(id: "north", name: "North Stand", rows: [SeatMap.Row(label: "A", seats: [seat("n1")])], availableCount: 1, totalCount: 1),
        ], categories: [])
        let model = TicketSelectionViewModel(event: try seatedEvent(), repository: repo, configuration: .mock)
        await model.loadSeatMap()
        #expect(model.seatMap.value?.isOverview == true)
        await model.chooseSection("north")
        #expect(model.seatMap.value?.isOverview == false)
        #expect(repo.requestedSections == [nil, "north"])
        await model.chooseSection(nil)
        #expect(model.seatMap.value?.isOverview == true)
    }

    @Test("'Still being created' keeps the idempotency key; changing the payment method starts a new one")
    func idempotency() async throws {
        let repo = StubBookingRepository()
        let event = try jazz()
        let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
        let type = try #require(model.session?.ticketTypes.first { model.cap($0) > 0 })
        model.setQuantity(type, 1)

        repo.createResult = .failure(APIError.server(status: 409, code: "CONFLICT",
            message: "This booking is still being created. Wait a moment, then check your bookings before trying again."))
        await model.reserve(buyer: buyer)
        await model.reserve(buyer: buyer)
        #expect(repo.keys.count == 2 && repo.keys[0] == repo.keys[1])

        model.paymentMethod = .cash
        await model.reserve(buyer: buyer)
        #expect(repo.keys[2] != repo.keys[1])
    }

    @Test("A discount code is quoted, and sent with the booking only when the server accepted it")
    func coupon() async throws {
        let server = MockCommerceServer(confirmationDelay: .milliseconds(20))
        let repo = MockBookingRepository(server: server, session: await signedInSession(), latency: .zero)
        let event = try await MockCatalogRepository(latency: .zero).event(slug: "monsoon-jazz-nights-hyderabad")
        let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
        let type = try #require(model.session?.ticketTypes.first { model.cap($0) > 0 && $0.priceMinor > 0 })
        model.setQuantity(type, 2)

        model.couponInput = "nope"
        model.applyCoupon()
        await model.refreshQuote()
        #expect(model.couponRejected && model.appliedCoupon == nil)

        model.couponInput = " demo10 "
        model.applyCoupon()
        await model.refreshQuote()
        #expect(model.appliedCoupon == MockCommerceServer.demoCoupon)
        #expect((model.quote.value?.fees.discountMinor ?? 0) > 0)

        await model.reserve(buyer: buyer)
        #expect((model.reserved?.fees.discountMinor ?? 0) > 0)
    }

    @Test("A retry after a lost reply resends the identical request, even if the quote changed meanwhile")
    func pinnedRetry() async throws {
        let repo = StubBookingRepository()
        let event = try jazz()
        let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
        let type = try #require(model.session?.ticketTypes.first { model.cap($0) > 0 })
        model.setQuantity(type, 1)
        repo.createResult = .failure(APIError.transport(.timedOut))
        await model.reserve(buyer: buyer)
        model.couponInput = "DEMO10"      // changes what a fresh request would carry
        await model.reserve(buyer: buyer)
        #expect(repo.keys.count == 2 && repo.keys[0] == repo.keys[1])
        #expect(repo.bodies[0] == repo.bodies[1])
    }

    @Test("A reused-key refusal never mints a new key (no second hold)")
    func reusedKey() async throws {
        let repo = StubBookingRepository()
        let model = TicketSelectionViewModel(event: try jazz(), repository: repo, configuration: .mock)
        let type = try #require(model.session?.ticketTypes.first { model.cap($0) > 0 })
        model.setQuantity(type, 1)
        repo.createResult = .failure(APIError.server(status: 409, code: "CONFLICT",
            message: "This request key was already used for a different booking. Start the checkout again."))
        await model.reserve(buyer: buyer)
        #expect(model.reserveError?.contains("Booking history") == true)
    }
}

@Suite("Release review: payment safety")
@MainActor
struct ReleasePaymentSafetyTests {
    @Test("Razorpay success without a signature, or a network error, waits for the server and never offers to pay again")
    func uncertainRazorpay() async throws {
        let repo = StubBookingRepository()
        let created = BookingDetailView.resumable(try decodeBooking(["event": ["title": "T", "slug": "t", "attendanceMode": "IN_PERSON"]]))
        let model = CheckoutViewModel(created: created, repository: repo, environment: .mock)
        model.successPollSchedule = [0, 0]
        await model.razorpayFinished(.uncertain)
        #expect(model.phase == .stillPending)
        #expect(model.providerReportedPayment)
    }

    @Test("A paid booking whose attendance mode is unknown is not offered for payment (fails closed)")
    func onlineGateFailsClosed() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let unknown = try decodeBooking([:])
        let inPerson = try decodeBooking(["event": ["title": "T", "slug": "t", "attendanceMode": "IN_PERSON"]])
        let online = try decodeBooking(["event": ["title": "T", "slug": "t", "attendanceMode": "ONLINE"]])
        #expect(!BookingDetailView.canResume(unknown, now: now))
        #expect(BookingDetailView.canResume(inPerson, now: now))
        #expect(!BookingDetailView.canResume(online, now: now))
        #expect(BookingDetailView.paymentWithheld(online, now: now))
        #expect(!BookingDetailView.paymentWithheld(unknown, now: now))
    }
}


@Suite("Phone sign-in country")
@MainActor
struct PhoneCountryTests {
    @Test("The chosen country's code is added to the local number; a typed +number is kept")
    func e164() {
        #expect(PhoneCountry.us.e164("201 555 0123") == "+12015550123")
        #expect(PhoneCountry.india.e164("98765 43210") == "+919876543210")
        #expect(PhoneCountry.canada.e164("(416) 555-0199") == "+14165550199")
        #expect(PhoneCountry.us.e164("+919876543210") == "+919876543210")
        #expect(PhoneCountry.us.e164("") == "")
    }

    @Test("The default follows the iPhone's region: US, India and Canada phones start on their own code")
    func defaults() {
        #expect(PhoneCountry.defaultForDevice("US") == .us)
        #expect(PhoneCountry.defaultForDevice("IN") == .india)
        #expect(PhoneCountry.defaultForDevice("CA") == .canada)
        #expect(PhoneCountry.defaultForDevice(nil) == .us)
    }
}

/// The website's own reference cases (packages/web-kit/src/price-breakdown.spec.ts), so the app
/// shows exactly the lines the storefront shows for the same order.
@Suite("Price breakdown matches the website")
struct PriceBreakdownParityTests {
    private func fee(_ label: String, _ bps: Int, _ amount: Int) -> TaxLine {
        TaxLine(label: label, rateBasisPoints: bps, baseMinor: 0, amountMinor: amount, basis: "FEES", inclusive: false)
    }

    private func cart(_ feeTax: [TaxLine]) -> FeeBreakdown {
        var f = FeeBreakdown(currency: "INR", subtotalMinor: 49_900, discountMinor: 0, netSubtotalMinor: 49_900,
                             bookingFeeMinor: 1_000, paymentFeeMinor: 1_018, customerFeeMinor: 2_018, taxLines: feeTax,
                             taxMinor: 364, maintenanceMinor: nil, totalMinor: 52_282)
        f.customerFeeInclusiveMinor = 2_382
        f.feeTaxRateBasisPoints = 1_800
        return f
    }

    @Test("The reported cart: ₹12.02 of payment processing and ₹11.80 of convenience fees, each with its own CGST and SGST")
    func reportedCart() {
        let b = PriceBreakdown(cart([fee("CGST", 900, 182), fee("SGST", 900, 182)]))
        #expect(b.feeGroups == [
            .init(kind: .paymentFee, baseMinor: 1_018,
                  taxLines: [.init(label: "CGST", rateBasisPoints: 900, amountMinor: 92), .init(label: "SGST", rateBasisPoints: 900, amountMinor: 92)],
                  totalMinor: 1_202),
            .init(kind: .platformFee, baseMinor: 1_000,
                  taxLines: [.init(label: "CGST", rateBasisPoints: 900, amountMinor: 90), .init(label: "SGST", rateBasisPoints: 900, amountMinor: 90)],
                  totalMinor: 1_180),
        ])
        // The lines foot to the total.
        #expect(b.rows.reduce(0) { $0 + $1.amountMinor } + b.feesTotalMinor == 52_282)
        #expect(PriceBreakdown.feeTaxLabel(.init(label: "CGST", rateBasisPoints: 900, amountMinor: 92)) == "Central GST (CGST) @ 9%")
    }

    @Test("IGST is divided the same way for a buyer in another state")
    func igst() {
        let b = PriceBreakdown(cart([fee("IGST", 1_800, 364)]))
        #expect(b.feeGroups.map { [$0.baseMinor, $0.totalMinor] } == [[1_018, 1_202], [1_000, 1_180]])
    }

    @Test("A US order with no tax: tickets, payment processing and convenience fees, each on its own line")
    func usNoTax() {
        let f = FeeBreakdown(currency: "USD", subtotalMinor: 7_500, discountMinor: 0, netSubtotalMinor: 7_500,
                             bookingFeeMinor: 125, paymentFeeMinor: 228, customerFeeMinor: 353, taxLines: [],
                             taxMinor: 0, maintenanceMinor: nil, totalMinor: 7_853)
        let b = PriceBreakdown(f)
        #expect(b.feeGroups.map(\.kind) == [.paymentFee, .platformFee])
        #expect(b.feeGroups.map(\.totalMinor) == [228, 125])
        #expect(b.feeGroups.allSatisfy { $0.taxLines.isEmpty })
        #expect(b.rows.reduce(0) { $0 + $1.amountMinor } + b.feesTotalMinor == 7_853)
    }

    @Test("Tax already inside the ticket price is disclosed, never added")
    func inclusiveTicketTax() {
        let f = FeeBreakdown(currency: "INR", subtotalMinor: 11_800, discountMinor: 0, netSubtotalMinor: 11_800,
                             bookingFeeMinor: 0, paymentFeeMinor: 0, customerFeeMinor: 0,
                             taxLines: [TaxLine(label: "GST", rateBasisPoints: 1_800, baseMinor: 10_000, amountMinor: 1_800, basis: "TICKETS", inclusive: true)],
                             taxMinor: 1_800, maintenanceMinor: nil, totalMinor: 11_800)
        let b = PriceBreakdown(f)
        #expect(b.rows == [.init(kind: .tickets, amountMinor: 11_800)])
        #expect(b.includedTax.map(\.amountMinor) == [1_800])
    }
}

@MainActor
@Suite("Fluid type")
struct FluidTypeTests {
    @Test("Sizes follow the phone's width between the narrowest and widest iPhone, and never outside")
    func scale() {
        #expect(FluidType.size(30, 38, width: 375) == 30)    // iPhone SE, mini
        #expect(FluidType.size(30, 38, width: 440) == 38)    // Pro Max
        #expect(FluidType.size(30, 38, width: 402) == 33.5)  // iPhone 17: in proportion, to half a point
        #expect(FluidType.size(30, 38, width: 320) == 30)    // narrower: no smaller than the minimum
        #expect(FluidType.size(30, 38, width: 1024) == 38)   // wider: no larger than the maximum
        let widths: [CGFloat] = [375, 390, 393, 402, 420, 430, 440]
        let sizes = widths.map { FluidType.size(15.5, 17, width: $0) }
        #expect(sizes == sizes.sorted(), "text must never shrink on a wider phone")
    }
}
