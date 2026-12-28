import Foundation

// Booking and checkout wire models. Every money value here is the SERVER's answer, in minor
// units; the app displays these and never computes a price, fee, tax or discount itself.
// Sources (apps/api on main): pricing/fee-calculator.ts `FeeCalcResult`,
// pricing/tax-calculator.ts `TaxLine`, bookings.service.ts create/quote responses,
// shows.service.ts seat map, payments/provider `CreatePaymentResult`.

struct TaxLine: Codable, Hashable, Sendable {
    let label: String
    let rateBasisPoints: Int
    let baseMinor: Int
    let amountMinor: Int
    let basis: String?
    let inclusive: Bool?
}

/// `FeeCalcResult`: the server's breakdown for a selection or a booking.
struct FeeBreakdown: Codable, Hashable, Sendable {
    let currency: String
    let subtotalMinor: Int
    let discountMinor: Int
    let netSubtotalMinor: Int
    let bookingFeeMinor: Int
    let paymentFeeMinor: Int
    /// What the customer pays in fees (depends on the event's fee mode).
    let customerFeeMinor: Int
    let taxLines: [TaxLine]
    let taxMinor: Int
    let maintenanceMinor: Int?
    let totalMinor: Int
    /// False when only some of the server's figures are known — a booking record carries no
    /// tax lines — so the screen shows the server's total alone rather than lines that don't
    /// add up. Never sent by the API.
    var isItemised = true
    /// The customer's fees with their tax, when the API sends it (FeeCalcResult).
    var customerFeeInclusiveMinor: Int? = nil
    var feeTaxRateBasisPoints: Int? = nil
    /// ADDED_TO_TICKET_PRICE or included; decides whether a maintenance charge is a row.
    var maintenanceTreatment: String? = nil
    /// How the platform fee was worked out, for the "x% + y per ticket" hint.
    var platformFeeBreakdown: PlatformFeeTerms? = nil

    private enum CodingKeys: String, CodingKey {
        case currency, subtotalMinor, discountMinor, netSubtotalMinor, bookingFeeMinor, paymentFeeMinor
        case customerFeeMinor, taxLines, taxMinor, maintenanceMinor, totalMinor
        case customerFeeInclusiveMinor, feeTaxRateBasisPoints, maintenanceTreatment, platformFeeBreakdown
    }
}

/// `PlatformFeeBreakdown` (web-kit price-breakdown.ts).
struct PlatformFeeTerms: Codable, Hashable, Sendable {
    let type: String
    let percentBps: Int
    let fixedPerTicketMinor: Int
    let ticketCount: Int
    let percentPartMinor: Int
    let fixedPartMinor: Int
    var limitApplied: String? = nil
}

/// POST /bookings/quote → `{ fees, coupon }`. Public and side-effect free: holds nothing and
/// does not check availability, so it is an estimate; POST /bookings is the source of truth.
struct Quote: Codable, Hashable, Sendable {
    struct Coupon: Codable, Hashable, Sendable {
        let code: String?
        let applied: Bool
    }

    let fees: FeeBreakdown
    let coupon: Coupon
}

/// One line of a selection (packages/validation/src/booking.ts). For reserved seating,
/// `seatIds.count == quantity`.
struct BookingItem: Codable, Hashable, Sendable {
    let ticketTypeId: String
    let quantity: Int
    var seatIds: [String]?
}

struct QuoteBody: Encodable, Sendable {
    let eventSessionId: String
    let items: [BookingItem]
    let couponCode: String?
    /// Add-ons and bundles chosen with the tickets; left out when there are none.
    var addOns: [AddOnLine]? = nil
    var bundles: [BundleLine]? = nil
}

enum PaymentMethod: String, Codable, Sendable, CaseIterable {
    /// Card / UPI / wallet through the provider's checkout, chosen by the server per currency.
    case online = "ONLINE"
    /// Reserve now, pay at the venue — only where the event accepts cash.
    case cash = "CASH"
}

/// `createBookingSchema`.
struct CreateBookingBody: Encodable, Sendable {
    let eventSessionId: String
    let items: [BookingItem]
    /// Left out when the account has none: signed in, the server fills both from the account.
    let buyerName: String?
    let buyerEmail: String?
    let paymentMethod: PaymentMethod
    let couponCode: String?
    /// Add-ons and bundles chosen with the tickets; left out when there are none.
    var addOns: [AddOnLine]? = nil
    var bundles: [BundleLine]? = nil
}

/// POST /bookings response.
struct CreatedBooking: Codable, Hashable, Sendable {
    struct PaymentRef: Codable, Hashable, Sendable {
        let id: String?
        let status: String?
    }

    let id: String
    let status: String
    let currency: String
    let holdExpiresAt: Date?
    let fees: FeeBreakdown
    let paymentMethod: PaymentMethod
    let payment: PaymentRef?
}

/// POST /bookings/:id/pay. `clientActionUrl` is a hosted checkout URL (Stripe, PayPal, Square),
/// a relative mock path, or — for Razorpay — the order id, with the details in `razorpay`.
struct PaymentStart: Codable, Hashable, Sendable {
    /// `RazorpayCheckoutPayload.razorpay` (apps/api payments/razorpay/razorpay-order.service.ts).
    /// The server has already created the ORDER — amount, currency, who is paid — so nothing the
    /// app passes to Checkout can change what is charged. `keyId` is Razorpay's PUBLIC key id;
    /// the secret never leaves the server.
    struct Razorpay: Codable, Hashable, Sendable, CustomDebugStringConvertible {
        struct Prefill: Codable, Hashable, Sendable {
            var name: String?
            var email: String?
            var contact: String?
        }

        let keyId: String
        let orderId: String
        let amountMinor: Int
        let currency: String
        var name: String?
        var description: String?
        var prefill: Prefill?
        /// Seconds Checkout may stay open: the hold time left less a 30 s margin
        /// (payments/razorpay/checkout-window.ts). An older API sends none.
        var timeoutSeconds: Int?

        /// Never the key id or the buyer's details, wherever this value ends up printed.
        var debugDescription: String { "Razorpay(order: \(orderId), \(amountMinor) \(currency))" }
    }

    let providerRef: String?
    let clientActionUrl: String?
    let status: String
    let provider: String?
    let razorpay: Razorpay?
}

/// What the app can do with a PaymentStart. Decided from the server's response alone: the server
/// picks the provider from the booking's currency (INR → Razorpay, USD/CAD → Stripe), and the app
/// never looks at the device's locale or location.
enum PaymentHandoff: Equatable, Sendable {
    /// A provider-hosted page, opened in an authentication session.
    case hostedPage(URL)
    /// MOCK only: the in-app simulated provider page.
    case simulated(bookingId: String)
    /// Razorpay Standard Checkout through the official iOS SDK (docs/phase-3-checkout-design.md
    /// §10-A, option 1), fed only from the server's order.
    case razorpay(RazorpayCheckoutRequest)
    case unsupported(reason: String)

    static let switchedOffReason = "Checkout in the app isn't switched on yet. Your tickets are held — you can complete payment on eticketsgo.com."

    static func from(_ start: PaymentStart, bookingId: String, environment: AppEnvironment, nativeCheckout: Bool = true) -> PaymentHandoff {
        // Checked before the URL: in a Razorpay response `clientActionUrl` is the order id, which
        // the checks below would refuse.
        if let order = start.razorpay {
            guard nativeCheckout else { return .unsupported(reason: switchedOffReason) }
            guard let request = RazorpayCheckoutRequest(order) else {
                return .unsupported(reason: "The payment provider sent an order the app can't open.")
            }
            return .razorpay(request)
        }
        if start.provider == "razorpay" {
            return .unsupported(reason: "The payment provider didn't return checkout details.")
        }
        guard let action = start.clientActionUrl else {
            return .unsupported(reason: "The payment provider didn't return a checkout page.")
        }
        if environment == .mock, action.hasPrefix("mock://") { return .simulated(bookingId: bookingId) }
        if let url = URL(string: action), url.scheme == "https" {
            guard nativeCheckout else { return .unsupported(reason: switchedOffReason) }
            return .hostedPage(url)
        }
        return .unsupported(reason: "This payment method isn't available in the app yet.")
    }
}

/// POST /bookings/:id/payments/razorpay/verify → `{ status, bookingId }`. `processing` means the
/// signature checked out and the attempt was recorded. It does NOT confirm the booking or issue
/// tickets — only the signed webhook does, and the app learns of that from GET /bookings/:id.
struct RazorpayVerification: Codable, Hashable, Sendable {
    let status: String
    let bookingId: String
}

/// `latePayment` on the booking views (apps/api payments/recovery/late-capture-record.ts): a
/// payment that reached the server after this booking ended, and what became of it.
struct LatePayment: Codable, Hashable, Sendable {
    enum Stage: String, Codable, Sendable {
        case received = "RECEIVED"
        case confirmed = "CONFIRMED"
        case refundInitiated = "REFUND_INITIATED"
        case refundCompleted = "REFUND_COMPLETED"
        case refundDelayed = "REFUND_DELAYED"
    }

    let stage: Stage
    let amountMinor: Int
    let currency: String
    var refundId: String?

    /// The storefront's wording (packages/i18n storefront.latePayment), so web and app agree.
    var title: String {
        switch stage {
        case .received: "We received your payment"
        case .confirmed: "Your booking is confirmed"
        case .refundInitiated: "Your refund has started"
        case .refundCompleted: "Your refund is complete"
        case .refundDelayed: "Your refund needs our attention"
        }
    }

    var message: String {
        let amount = Formatters.money(minor: amountMinor, currency: currency)
        let body = switch stage {
        case .received:
            "Your payment of \(amount) reached us after your booking had ended, so no tickets were issued. Your money is safe. We are refunding the full amount, including all fees, and will email you when the refund is on its way. You do not need to do anything."
        case .confirmed:
            "Your payment of \(amount) arrived after your hold ended, and your tickets were still available, so your booking has been confirmed."
        case .refundInitiated:
            "Your payment of \(amount) reached us after your booking had ended, so no tickets were issued. We have refunded the full amount, including all fees. Refunds to UPI usually arrive within 5 to 7 working days, and to cards within 5 to 10."
        case .refundCompleted:
            "Your refund of \(amount) has been processed. If you do not see it within a few working days, your bank can trace it with the reference below."
        case .refundDelayed:
            "Your refund of \(amount) is taking longer than it should. Our team has been told and is sorting it out. Contact support if you have any questions, quoting the reference below."
        }
        return refundId.map { "\(body) Refund reference: \($0)" } ?? body
    }
}

// MARK: - Seat map (GET /public/shows/:sessionId/seats)

struct SeatMap: Codable, Hashable, Sendable {
    struct Category: Codable, Hashable, Sendable, Identifiable {
        let id: String
        let ticketTypeId: String
        let name: String
        let colorHex: String?
        let priceMinor: Int
    }

    struct Seat: Codable, Hashable, Sendable, Identifiable {
        let id: String
        let label: String
        let colIndex: Int
        let categoryId: String?
        let kind: String
        /// AVAILABLE, HELD, SOLD or BLOCKED. Only AVAILABLE may be chosen.
        let status: String

        var isSelectable: Bool { status == "AVAILABLE" && kind == "SEAT" }
    }

    struct Row: Codable, Hashable, Sendable {
        let label: String
        let seats: [Seat]
    }

    struct Section: Codable, Hashable, Sendable, Identifiable {
        let id: String
        let name: String
        /// Present in `view: "seats"`; absent in `view: "overview"`, where the customer picks a
        /// section first.
        let rows: [Row]?
        let availableCount: Int?
        let totalCount: Int?
        /// SECTION (seated block) or ZONE (standing area, sold by ticket type, not picked here).
        var kind: String? = nil
        /// A box or table: each row is bought whole (inventory/whole-rows.ts).
        var soldWhole: Bool? = nil
        var priceMinorFrom: Int? = nil
        var priceMinorTo: Int? = nil

        var isStandingZone: Bool { kind?.uppercased() == "ZONE" }
    }

    /// What the seats face: SCREEN, STAGE, PITCH… (`focal.label`).
    struct Focal: Codable, Hashable, Sendable {
        let label: String?
    }

    let view: String
    let sessionId: String
    let sections: [Section]
    let categories: [Category]?
    var focal: Focal? = nil

    var isOverview: Bool { view == "overview" }

    /// The seats of a whole-sold row that make up the unit: every seat except gaps and seats kept
    /// off sale; none at all once any of its seats is sold (web-kit seat-selection.ts).
    static func wholeUnit(_ row: Row) -> [Seat] {
        if row.seats.contains(where: { $0.kind != "GAP" && $0.status == "SOLD" }) { return [] }
        return row.seats.filter { $0.kind != "GAP" && $0.status != "BLOCKED" }
    }

    /// All-in price display (#785): the table maps a face priceMinor (as a string) to its all-in price.
    var priceDisplayMode: String? = nil
    var allInPriceMinorByPrice: [String: Int]? = nil
}

/// GET /public/location/cities
struct City: Codable, Hashable, Sendable, Identifiable {
    let city: String
    let country: String
    let countryCode: String?
    let eventCount: Int?

    var id: String { "\(city)|\(country)" }
}
