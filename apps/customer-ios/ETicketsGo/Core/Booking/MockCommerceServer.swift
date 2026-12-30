import CoreImage.CIFilterBuiltins
import Foundation
import UIKit

/// MOCK ONLY. An in-memory stand-in for the ETicketsGo backend's booking, pricing, inventory,
/// payment-provider and ticket-issuance services, so the whole purchase journey can be
/// demonstrated with no network and no money.
///
/// Everything in here plays the SERVER's part. The fee arithmetic below exists only so the
/// simulation returns realistic `FeeCalcResult`s; app code never prices anything and never
/// calls into this type except through `BookingRepository`/`TicketsRepository`, exactly as it
/// calls the real API. Nothing here ships in a QA or PROD code path.
actor MockCommerceServer {
    struct HeldBooking: Codable {
        var booking: Booking
        let sessionId: String
        let items: [BookingItem]
        let fees: FeeBreakdown
        var paymentStarted = false
        /// The simulated Razorpay order, created once per booking and reused on every retry —
        /// as `RazorpayOrderService.createOrder` returns the pending order rather than a second one.
        var razorpayOrderId: String?
    }

    /// The simulated Razorpay account's PUBLIC test key id. Not a real key, and not in the App
    /// Store build at all.
    #if ETG_PROD
    static let razorpayTestKeyId = ""
    #else
    static let razorpayTestKeyId = "rzp_test_mockETicketsGo"
    #endif
    /// Stands in for Razorpay's HMAC: what the simulated Checkout signs and the simulated server
    /// checks. Not a real signature scheme.
    static func mockSignature(orderId: String, paymentId: String) -> String {
        "mock_sig_" + Data("\(orderId)|\(paymentId)".utf8).base64EncodedString()
    }

    private let fixtures: FixtureStore
    private let holdDuration: TimeInterval
    private let confirmationDelay: Duration
    private var events: [EventDetail] = []
    private var heldSeats: [String: String] = [:]          // seatId → bookingId
    private var soldSeats: Set<String> = []
    private var soldByType: [String: Int] = [:]            // ticketTypeId → quantity
    private var bookings: [String: HeldBooking] = [:]
    private var byIdempotencyKey: [String: CreatedBooking] = [:]
    private(set) var issuedTickets: [Ticket] = []
    private var sequence = 0
    private let persists: Bool
    /// Like the real API with `RAZORPAY_KEY_ID` set: INR bookings are paid through Razorpay
    /// Checkout. Off (the API without Razorpay keys), every booking gets the hosted mock page.
    private let razorpayConfigured: Bool
    /// Razorpay orders created, for tests: retries must reuse the booking's order.
    private(set) var razorpayOrdersCreated = 0
    /// Signatures the simulated server accepted, by booking id, for tests.
    private(set) var razorpayVerified: [String] = []

    /// What survives an app relaunch (MOCK only, in Caches; never in QA or PROD).
    private struct SavedState: Codable {
        var heldSeats: [String: String]
        var soldSeats: Set<String>
        var soldByType: [String: Int]
        var bookings: [String: HeldBooking]
        var issuedTickets: [Ticket]
        var sequence: Int
    }

    private static var stateURL: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("mock-commerce-state.json")
    }

    nonisolated static func discardSavedState() {
        try? FileManager.default.removeItem(at: stateURL)
    }

    init(fixtures: FixtureStore = FixtureStore(), holdDuration: TimeInterval = 600, confirmationDelay: Duration = .seconds(3),
         persists: Bool = false, razorpayConfigured: Bool = false) {
        self.fixtures = fixtures
        self.holdDuration = holdDuration
        self.confirmationDelay = confirmationDelay
        self.persists = persists
        self.razorpayConfigured = razorpayConfigured
        if persists, let data = try? Data(contentsOf: Self.stateURL),
           let saved = try? JSONDecoder().decode(SavedState.self, from: data) {
            heldSeats = saved.heldSeats
            soldSeats = saved.soldSeats
            soldByType = saved.soldByType
            bookings = saved.bookings
            issuedTickets = saved.issuedTickets
            sequence = saved.sequence
        }
    }

    private func save() {
        guard persists else { return }
        let state = SavedState(heldSeats: heldSeats, soldSeats: soldSeats, soldByType: soldByType,
                               bookings: bookings, issuedTickets: issuedTickets, sequence: sequence)
        try? JSONEncoder().encode(state).write(to: Self.stateURL, options: .atomic)
    }

    // MARK: Catalogue lookups

    private func allEvents() throws -> [EventDetail] {
        if events.isEmpty { events = try fixtures.load("event-details") }
        return events
    }

    private func session(_ id: String) throws -> (EventDetail, EventSession) {
        for event in try allEvents() {
            if let session = event.sessions.first(where: { $0.id == id }) { return (event, session) }
        }
        throw APIError.server(status: 404, code: "NOT_FOUND", message: "That show is no longer available.")
    }

    // MARK: Seat map

    /// A deterministic theatre for any seat-based session: rows A–H × 12 seats. The last two rows
    /// are the session's second ticket type (if any); a fixed pattern is already sold.
    func seatMap(sessionId: String) throws -> SeatMap {
        let (_, session) = try session(sessionId)
        guard session.seatBased == true, let first = session.ticketTypes.first else {
            throw APIError.server(status: 404, code: "NO_SEAT_MAP", message: "This show has no reserved seating.")
        }
        let premium = session.ticketTypes.count > 1 ? session.ticketTypes[1] : first
        let categories = [
            SeatMap.Category(id: "cat-\(first.id)", ticketTypeId: first.id, name: first.name, colorHex: nil, priceMinor: first.priceMinor),
            SeatMap.Category(id: "cat-\(premium.id)", ticketTypeId: premium.id, name: premium.name, colorHex: "#B8955A", priceMinor: premium.priceMinor),
        ]
        let rows = ["A", "B", "C", "D", "E", "F", "G", "H"].enumerated().map { index, label in
            let category = index >= 6 ? categories[1] : categories[0]
            let seats = (1...12).map { col -> SeatMap.Seat in
                let id = "\(sessionId)-\(label)\(col)"
                let presold = (index * 7 + col * 3) % 11 == 0
                let status = presold || soldSeats.contains(id) ? "SOLD" : heldSeats[id] != nil ? "HELD" : "AVAILABLE"
                return SeatMap.Seat(id: id, label: "\(col)", colIndex: col, categoryId: category.id, kind: "SEAT", status: status)
            }
            return SeatMap.Row(label: label, seats: seats)
        }
        return SeatMap(view: "seats", sessionId: sessionId,
                       sections: [SeatMap.Section(id: "main", name: "Auditorium", rows: rows, availableCount: nil, totalCount: nil)],
                       categories: categories)
    }

    // MARK: Pricing (server stand-in)

    /// The one code the simulated server honours: 10% off the tickets.
    static let demoCoupon = "DEMO10"

    /// MOCK extras, on the comedy show only: one add-on and one bundle, as an organizer sets them up.
    static let mockAddOns: [String: [EventAddOn]] = [
        "evt-comedy": [EventAddOn(id: "addon-comedy-parking", type: "PARKING", name: "Parking pass",
                                  description: "One car, the venue's own lot.", priceMinor: 15000, currency: "INR",
                                  maxPerOrder: 4, remaining: 20, soldOut: false)],
    ]
    static let mockBundles: [String: [EventBundle]] = [
        "evt-comedy": [EventBundle(id: "bundle-comedy-pair", name: "Date night for two",
                                   description: "Two seats and a drink each.", currency: "INR", priceFromMinor: 89900,
                                   savingsMinor: 9900, maxPerOrder: 3,
                                   components: [.init(label: "General admission", quantity: 2)])],
    ]

    private func extrasSubtotal(eventId: String, addOns: [AddOnLine]?, bundles: [BundleLine]?) throws -> Int {
        var sum = 0
        for line in addOns ?? [] {
            guard let a = Self.mockAddOns[eventId]?.first(where: { $0.id == line.addOnId }), line.quantity <= a.maxChoosable else {
                throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "That add-on isn't available for this event.")
            }
            sum += a.priceMinor * line.quantity
        }
        for line in bundles ?? [] {
            guard let b = Self.mockBundles[eventId]?.first(where: { $0.id == line.bundleId }), line.quantity <= b.maxChoosable else {
                throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "That bundle isn't available for this event.")
            }
            sum += b.priceFromMinor * line.quantity
        }
        return sum
    }

    func quote(_ body: QuoteBody) throws -> Quote {
        let applies = body.couponCode == Self.demoCoupon
        return Quote(fees: try price(sessionId: body.eventSessionId, items: body.items, coupon: applies ? body.couponCode : nil,
                                     addOns: body.addOns, bundles: body.bundles),
                     coupon: .init(code: body.couponCode, applied: applies))
    }

    private func price(sessionId: String, items: [BookingItem], coupon: String? = nil,
                       addOns: [AddOnLine]? = nil, bundles: [BundleLine]? = nil) throws -> FeeBreakdown {
        let (event, session) = try session(sessionId)
        guard !items.isEmpty || !(addOns ?? []).isEmpty || !(bundles ?? []).isEmpty else {
            throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "Add at least one item to your cart.")
        }
        var subtotal = try extrasSubtotal(eventId: event.id, addOns: addOns, bundles: bundles), tickets = 0
        var currency = "INR"
        for item in items {
            guard let type = session.ticketTypes.first(where: { $0.id == item.ticketTypeId }) else {
                throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "That ticket type isn't on sale for this show.")
            }
            subtotal += type.priceMinor * item.quantity
            tickets += item.quantity
            currency = type.currency
        }
        guard subtotal > 0 else {
            return FeeBreakdown(currency: currency, subtotalMinor: 0, discountMinor: 0, netSubtotalMinor: 0, bookingFeeMinor: 0,
                                paymentFeeMinor: 0, customerFeeMinor: 0, taxLines: [], taxMinor: 0, maintenanceMinor: 0, totalMinor: 0)
        }
        let discount = coupon == Self.demoCoupon ? subtotal / 10 : 0
        let net = subtotal - discount
        let bookingFee = 1000 * tickets
        let paymentFee = Int((Double(net + bookingFee) * 0.02).rounded())
        let fees = bookingFee + paymentFee
        let gst = Int((Double(fees) * 0.18).rounded())
        let taxLines = currency == "INR"
            ? [TaxLine(label: "IGST", rateBasisPoints: 1800, baseMinor: fees, amountMinor: gst, basis: "FEES", inclusive: false)]
            : []
        let tax = taxLines.reduce(0) { $0 + $1.amountMinor }
        return FeeBreakdown(currency: currency, subtotalMinor: subtotal, discountMinor: discount, netSubtotalMinor: net,
                            bookingFeeMinor: bookingFee, paymentFeeMinor: paymentFee, customerFeeMinor: fees,
                            taxLines: taxLines, taxMinor: tax, maintenanceMinor: 0, totalMinor: net + fees + tax)
    }

    // MARK: Bookings

    func createBooking(_ body: CreateBookingBody, idempotencyKey: String, now: Date = .now) throws -> CreatedBooking {
        if let replay = byIdempotencyKey[idempotencyKey] { return replay }
        expireHolds(now: now)
        let (event, session) = try session(body.eventSessionId)

        for item in body.items {
            guard let type = session.ticketTypes.first(where: { $0.id == item.ticketTypeId }) else {
                throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "That ticket type isn't on sale for this show.")
            }
            if let seats = item.seatIds {
                guard seats.count == item.quantity else {
                    throw APIError.server(status: 400, code: "VALIDATION_FAILED", message: "Choose one seat per ticket.")
                }
                let map = try seatMap(sessionId: body.eventSessionId)
                let status = Dictionary(uniqueKeysWithValues: map.sections.flatMap { $0.rows ?? [] }.flatMap(\.seats).map { ($0.id, $0.status) })
                guard seats.allSatisfy({ status[$0] == "AVAILABLE" }) else {
                    throw APIError.server(status: 409, code: "BOOKING_INVENTORY_UNAVAILABLE",
                                          message: "Some of those seats were just taken. Please choose again.")
                }
            } else {
                let remaining = type.available - (soldByType[type.id] ?? 0) - held(typeId: type.id)
                guard item.quantity <= remaining else {
                    throw APIError.server(status: 409, code: "BOOKING_INVENTORY_UNAVAILABLE",
                                          message: remaining > 0 ? "Only \(remaining) left for \(type.name)." : "\(type.name) just sold out.")
                }
            }
        }

        let fees = try price(sessionId: body.eventSessionId, items: body.items,
                             coupon: body.couponCode == Self.demoCoupon ? body.couponCode : nil,
                             addOns: body.addOns, bundles: body.bundles)
        sequence += 1
        let id = "bkg-mock-\(sequence)"
        let free = fees.totalMinor == 0
        let holdExpiresAt = free ? nil : now.addingTimeInterval(holdDuration)
        var booking = Booking(
            id: id, eventId: event.id, eventSessionId: session.id, reference: free ? reference() : nil,
            buyerName: body.buyerName ?? "Customer", buyerEmail: body.buyerEmail ?? "", status: free ? "CONFIRMED" : "PENDING_PAYMENT",
            currency: fees.currency, subtotalMinor: fees.subtotalMinor, bookingFeeMinor: fees.bookingFeeMinor,
            paymentFeeMinor: fees.paymentFeeMinor, discountMinor: fees.discountMinor, customerFeeMinor: fees.customerFeeMinor,
            totalMinor: fees.totalMinor, holdExpiresAt: holdExpiresAt, confirmedAt: free ? now : nil, cancelledAt: nil,
            createdAt: now, event: .init(title: event.title, slug: event.slug, attendanceMode: event.attendanceMode ?? "IN_PERSON"), eventSession: .init(startsAt: session.startsAt),
            counts: .init(tickets: body.items.reduce(0) { $0 + $1.quantity }))
        booking.items = body.items.map { OrderLine(kind: "TICKET", quantity: $0.quantity) }
            + (body.addOns ?? []).map { line in
                OrderLine(kind: "ADDON", quantity: line.quantity,
                          addOn: Self.mockAddOns[event.id]?.first { $0.id == line.addOnId }.map { .init(name: $0.name) })
            }
            + (body.bundles ?? []).map { line in
                OrderLine(kind: "BUNDLE", quantity: line.quantity,
                          bundle: Self.mockBundles[event.id]?.first { $0.id == line.bundleId }.map { .init(name: $0.name) })
            }
        bookings[id] = HeldBooking(booking: booking, sessionId: session.id, items: body.items, fees: fees)
        for seat in body.items.flatMap({ $0.seatIds ?? [] }) { heldSeats[seat] = id }
        if free { try issue(bookingId: id, now: now) }

        let created = CreatedBooking(id: id, status: booking.status, currency: fees.currency, holdExpiresAt: holdExpiresAt,
                                     fees: fees, paymentMethod: body.paymentMethod,
                                     payment: free ? nil : .init(id: "pay-\(id)", status: "REQUIRES_PAYMENT"))
        byIdempotencyKey[idempotencyKey] = created
        save()
        return created
    }

    func booking(id: String, now: Date = .now) throws -> Booking {
        expireHolds(now: now)
        guard let held = bookings[id] else {
            throw APIError.server(status: 404, code: "NOT_FOUND", message: "Booking not found.")
        }
        return held.booking
    }

    func allBookings() -> [Booking] {
        bookings.values.map(\.booking).sorted { $0.createdAt > $1.createdAt }
    }

    func startPayment(bookingId: String, now: Date = .now) throws -> PaymentStart {
        let booking = try booking(id: bookingId, now: now)
        guard booking.status == "PENDING_PAYMENT" else {
            throw APIError.server(status: 409, code: "BOOKING_NOT_PAYABLE",
                                  message: booking.status == "EXPIRED" ? "Your hold has ended." : "This booking can't be paid.")
        }
        // The provider follows the booking's currency (`routeProviderForBooking`), never the device.
        if razorpayConfigured, booking.currency.uppercased() == "INR" {
            return try startRazorpay(booking, now: now)
        }
        bookings[bookingId]?.paymentStarted = true
        save()
        return PaymentStart(providerRef: "mock_\(bookingId)", clientActionUrl: "mock://checkout/\(bookingId)",
                            status: "REQUIRES_PAYMENT", provider: "mock", razorpay: nil)
    }

    /// `RazorpayOrderService.createOrder`: refuse when too little hold is left to pay
    /// (checkout-window.ts), reuse the booking's pending order, and send Checkout's timeout.
    private func startRazorpay(_ booking: Booking, now: Date) throws -> PaymentStart {
        var timeout: Int?
        if let expiry = booking.holdExpiresAt {
            let left = Int((expiry.timeIntervalSince(now)).rounded(.down)) - 30
            guard left >= 60 else {
                throw APIError.server(status: 409, code: "BOOKING_EXPIRED",
                                      message: "Your seats are held for less than 60 more seconds, which is not enough time to pay. Please start again to hold them afresh.")
            }
            timeout = left
        }
        let orderId: String
        if let existing = bookings[booking.id]?.razorpayOrderId {
            orderId = existing
        } else {
            razorpayOrdersCreated += 1
            orderId = "order_mock\(razorpayOrdersCreated)_\(booking.id)"
            bookings[booking.id]?.razorpayOrderId = orderId
        }
        bookings[booking.id]?.paymentStarted = true
        save()
        let order = PaymentStart.Razorpay(
            keyId: Self.razorpayTestKeyId, orderId: orderId, amountMinor: booking.totalMinor, currency: booking.currency,
            name: "ETicketsGo", description: booking.event.title,
            prefill: .init(name: booking.buyerName, email: booking.buyerEmail, contact: nil), timeoutSeconds: timeout)
        return PaymentStart(providerRef: orderId, clientActionUrl: orderId, status: "REQUIRES_PAYMENT", provider: "razorpay", razorpay: order)
    }

    /// The simulated Razorpay webhook (`payment.captured`), a moment after the buyer approves in
    /// the simulated Checkout. Confirms a booking still awaiting payment; a capture for a booking
    /// that already ended is recorded as a late payment, as LateCaptureService does.
    func razorpayCaptured(orderId: String, paymentId: String) {
        guard let bookingId = bookings.first(where: { $0.value.razorpayOrderId == orderId })?.key else { return }
        let delay = confirmationDelay
        Task {
            try? await Task.sleep(for: delay)
            try? await self.confirm(bookingId: bookingId, lateCaptureIfEnded: true)
        }
    }

    /// POST /bookings/:id/payments/razorpay/verify: the order must be this booking's, and the
    /// signature must check out. Records the attempt; never confirms or issues tickets.
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof, now: Date = .now) throws -> RazorpayVerification {
        let booking = try booking(id: bookingId, now: now)
        if booking.status == "CONFIRMED" { return RazorpayVerification(status: "confirmed", bookingId: bookingId) }
        guard let order = bookings[bookingId]?.razorpayOrderId, order == proof.orderId else {
            throw APIError.server(status: 400, code: "PAYMENT_WEBHOOK_INVALID", message: "Razorpay order id does not match the stored order.")
        }
        guard proof.signature == Self.mockSignature(orderId: proof.orderId, paymentId: proof.paymentId) else {
            throw APIError.server(status: 400, code: "PAYMENT_WEBHOOK_INVALID", message: "Invalid Razorpay payment signature.")
        }
        razorpayVerified.append(bookingId)
        return RazorpayVerification(status: "processing", bookingId: bookingId)
    }

    /// The simulated provider's "payment approved". Like a real provider, the result reaches the
    /// booking later, through the (simulated) webhook — the app learns of it only by polling.
    func providerApproved(bookingId: String) {
        let delay = confirmationDelay
        Task {
            try? await Task.sleep(for: delay)
            try? await self.confirm(bookingId: bookingId)
        }
    }

    /// The hold lapses now, as the expiry worker would at `holdExpiresAt` (tests and demos).
    func simulateHoldLapse(bookingId: String) {
        guard bookings[bookingId]?.booking.status == "PENDING_PAYMENT" else { return }
        setStatus(bookingId, "EXPIRED", cancelledAt: nil)
        release(bookingId)
        save()
    }

    func cancel(bookingId: String, now: Date = .now) throws {
        let booking = try booking(id: bookingId, now: now)
        guard booking.status == "PENDING_PAYMENT" else {
            throw APIError.server(status: 409, code: "BOOKING_NOT_CANCELLABLE", message: "Paid bookings are refunded, not cancelled.")
        }
        setStatus(bookingId, "CANCELLED", cancelledAt: now)
        release(bookingId)
        save()
    }

    // MARK: Server-side transitions

    private func confirm(bookingId: String, lateCaptureIfEnded: Bool = false, now: Date = .now) throws {
        expireHolds(now: now)
        guard let held = bookings[bookingId] else { return }
        if lateCaptureIfEnded, ["EXPIRED", "CANCELLED"].contains(held.booking.status), held.booking.latePayment == nil {
            // Money arrived for seats already released: no tickets, and the buyer is told it is safe.
            bookings[bookingId]?.booking.latePayment = LatePayment(
                stage: .received, amountMinor: held.booking.totalMinor, currency: held.booking.currency)
            save()
            return
        }
        guard held.booking.status == "PENDING_PAYMENT" else { return }
        for item in held.items {
            soldByType[item.ticketTypeId, default: 0] += item.quantity
            for seat in item.seatIds ?? [] { soldSeats.insert(seat); heldSeats[seat] = nil }
        }
        var booking = held.booking
        booking = Booking(id: booking.id, eventId: booking.eventId, eventSessionId: booking.eventSessionId, reference: reference(),
                          buyerName: booking.buyerName, buyerEmail: booking.buyerEmail, status: "CONFIRMED",
                          currency: booking.currency, subtotalMinor: booking.subtotalMinor, bookingFeeMinor: booking.bookingFeeMinor,
                          paymentFeeMinor: booking.paymentFeeMinor, discountMinor: booking.discountMinor,
                          customerFeeMinor: booking.customerFeeMinor, totalMinor: booking.totalMinor, holdExpiresAt: nil,
                          confirmedAt: now, cancelledAt: nil, createdAt: booking.createdAt, event: booking.event,
                          eventSession: booking.eventSession, counts: booking.counts)
        bookings[bookingId]?.booking = booking
        try issue(bookingId: bookingId, now: now)
        save()
    }

    private func issue(bookingId: String, now: Date) throws {
        guard let held = bookings[bookingId] else { return }
        let (event, session) = try session(held.sessionId)
        for item in held.items {
            let typeName = session.ticketTypes.first { $0.id == item.ticketTypeId }?.name ?? "Ticket"
            for index in 0..<item.quantity {
                sequence += 1
                let serial = "ETG-MOCK-\(String(format: "%04d", sequence))"
                let seat = item.seatIds.map { $0[index].split(separator: "-").last.map(String.init) } ?? nil
                issuedTickets.append(Ticket(
                    id: "tkt-mock-\(sequence)", serial: serial, status: "ACTIVE", holderName: held.booking.buyerName,
                    ticketType: typeName, event: .init(title: event.title, slug: event.slug), startsAt: session.startsAt,
                    qrToken: "MOCK.\(serial)", qrDataUrl: Self.qrDataURL("MOCK.\(serial)"), bookingId: bookingId,
                    bookingRef: bookings[bookingId]?.booking.reference, experienceType: event.experienceType,
                    seatLabel: seat, venueName: event.venue.name, screenName: nil, cinemaName: nil,
                    assignmentStatus: "UNASSIGNED", attendeeName: nil, ownedByViewer: true, assignedToViewer: false,
                    timezone: session.timeZone ?? event.timeZone, vendorBarcode: nil, vendorBarcodeFormat: nil, cachedPresentable: nil))
            }
        }
    }

    private func expireHolds(now: Date) {
        for (id, held) in bookings where held.booking.status == "PENDING_PAYMENT" {
            if let expiry = held.booking.holdExpiresAt, expiry <= now {
                setStatus(id, "EXPIRED", cancelledAt: nil)
                release(id)
                save()
            }
        }
    }

    private func release(_ bookingId: String) {
        for (seat, owner) in heldSeats where owner == bookingId { heldSeats[seat] = nil }
    }

    private func held(typeId: String) -> Int {
        bookings.values.filter { $0.booking.status == "PENDING_PAYMENT" }
            .flatMap(\.items).filter { $0.ticketTypeId == typeId && $0.seatIds == nil }.reduce(0) { $0 + $1.quantity }
    }

    private func setStatus(_ id: String, _ status: String, cancelledAt: Date?) {
        guard let b = bookings[id]?.booking else { return }
        bookings[id]?.booking = Booking(
            id: b.id, eventId: b.eventId, eventSessionId: b.eventSessionId, reference: b.reference, buyerName: b.buyerName,
            buyerEmail: b.buyerEmail, status: status, currency: b.currency, subtotalMinor: b.subtotalMinor,
            bookingFeeMinor: b.bookingFeeMinor, paymentFeeMinor: b.paymentFeeMinor, discountMinor: b.discountMinor,
            customerFeeMinor: b.customerFeeMinor, totalMinor: b.totalMinor, holdExpiresAt: b.holdExpiresAt,
            confirmedAt: b.confirmedAt, cancelledAt: cancelledAt, createdAt: b.createdAt, event: b.event,
            eventSession: b.eventSession, counts: b.counts, latePayment: b.latePayment)
    }

    private func reference() -> String {
        "ETG-MOCK-" + String(UUID().uuidString.prefix(6))
    }

    /// The simulated server renders the QR image, as tickets.service.ts does with `qrcode`.
    static func qrDataURL(_ payload: String) -> String? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(payload.utf8)
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
              let cg = CIContext().createCGImage(output, from: output.extent),
              let png = UIImage(cgImage: cg).pngData() else { return nil }
        return "data:image/png;base64," + png.base64EncodedString()
    }
}

/// MOCK booking repository: the in-memory server above, with a small delay so loading states
/// are real. Writes need a signed-in session, like POST /bookings.
struct MockBookingRepository: BookingRepository {
    let server: MockCommerceServer
    let session: AuthSession
    var fixtures = FixtureStore()
    var latency: Duration = .milliseconds(400)

    func cities() async throws -> [City] {
        try await pause()
        return try fixtures.load("cities")
    }

    /// The demo catalogue is Indian, so the demo "server" starts every device in India, the
    /// way QA's would for a customer there. The customer can still switch market.
    func resolveMarket(region: String?) async throws -> Market? { .india }

    func seatMap(sessionId: String, section: String?) async throws -> SeatMap {
        try await pause()
        return try await server.seatMap(sessionId: sessionId)
    }

    func quote(_ body: QuoteBody) async throws -> Quote {
        try await pause()
        return try await server.quote(body)
    }

    /// Where add-ons come from; tests swap it to change stock between loads.
    var addOnsSource: @Sendable (String) async throws -> [EventAddOn] = { MockCommerceServer.mockAddOns[$0] ?? [] }

    func addOns(eventId: String) async throws -> [EventAddOn] {
        try await pause()
        return try await addOnsSource(eventId)
    }

    func bundles(eventId: String) async throws -> [EventBundle] {
        try await pause()
        return MockCommerceServer.mockBundles[eventId] ?? []
    }

    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking {
        try await signedIn()
        return try await server.createBooking(body, idempotencyKey: idempotencyKey)
    }

    func startPayment(bookingId: String) async throws -> PaymentStart {
        try await signedIn()
        return try await server.startPayment(bookingId: bookingId)
    }

    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification {
        try await signedIn()
        return try await server.verifyRazorpay(bookingId: bookingId, proof: proof)
    }

    func booking(id: String) async throws -> Booking {
        try await signedIn()
        return try await server.booking(id: id)
    }

    func cancel(bookingId: String) async throws {
        try await signedIn()
        try await server.cancel(bookingId: bookingId)
    }

    private func pause() async throws {
        if latency > .zero { try await Task.sleep(for: latency) }
    }

    private func signedIn() async throws {
        try await pause()
        guard await session.accessToken() != nil else { throw APIError.unauthorized }
    }
}
