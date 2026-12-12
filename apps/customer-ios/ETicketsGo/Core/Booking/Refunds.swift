import Foundation

// Refund requests, as the customer sees them (apps/api/src/refunds). The SERVER decides every
// case: whether a booking may be refunded, which tickets, how much, and when. The app shows the
// window the event declares, sends the request, and shows what the server answered. It never
// computes an amount and never marks anything refunded itself. Mirrors the Android app
// (customer-mobile src/features/bookings/refunds.ts).

/// One refund on a booking. `amountMinor` is the server's figure once it has one.
struct Refund: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let status: String
    let amountMinor: Int?
    let currency: String?
    let reason: String?
    let createdAt: Date

    /// Still being worked on: a further request would be refused by the server.
    var isOpen: Bool { ["REQUESTED", "APPROVED", "PROCESSING"].contains(status.uppercased()) }

    /// Words for the state, so the screen never shows a raw enum.
    var statusLabel: String {
        switch status.uppercased() {
        case "REQUESTED": "Requested, waiting for the organizer"
        case "APPROVED": "Approved, being sent back"
        case "PROCESSING": "On its way to you"
        case "COMPLETED": "Refunded"
        case "REJECTED": "Not approved"
        case "FAILED": "Could not be sent. We are looking into it"
        default: status
        }
    }
}

struct RefundRequestBody: Encodable, Sendable {
    let bookingId: String
    let reason: String
}

/// Whether to OFFER a refund request, from the event's own terms: refunds enabled, and more
/// than `refundCutoffHours` before the start. The server checks again and may still refuse
/// (a transferred ticket, a refund already open). Absent terms take the server's defaults
/// (schema.prisma: refundsEnabled true, refundCutoffHours 48): the booking list doesn't send
/// them, and a list row must not claim "no refunds" before the detail arrives.
enum RefundWindow: Equatable, Sendable {
    case open(closesAt: Date)
    case closed(closedAt: Date)
    case notOffered
    case notApplicable
    /// Paid in cash at the venue: refunds go back across the same counter (refunds.service.ts).
    case payAtVenue

    static let defaultCutoffHours = 48

    var isOpen: Bool { if case .open = self { true } else { false } }

    static func of(_ booking: Booking, now: Date = .now) -> RefundWindow {
        let status = booking.status.uppercased()
        guard status == "CONFIRMED" || status == "PARTIALLY_REFUNDED" else { return .notApplicable }
        if booking.isPayAtVenue { return .payAtVenue }
        guard booking.event.refundsEnabled ?? true else { return .notOffered }
        let hours = max(0, booking.event.refundCutoffHours ?? defaultCutoffHours)
        let closes = booking.eventSession.startsAt.addingTimeInterval(-Double(hours) * 3600)
        return now < closes ? .open(closesAt: closes) : .closed(closedAt: closes)
    }
}

extension Booking {
    /// Nothing was paid, so a "refund" cancels the tickets at once (refunds.service.ts), as the
    /// website and Android offer it: "Cancel tickets", reason optional.
    var isFree: Bool { totalMinor <= 0 && payment == nil }
}

/// What the API records for a free cancellation when the buyer gives no reason (as web/Android).
let freeCancelReason = "Free tickets cancelled by the buyer"

/// The server's `reason` rule: 3 to 500 characters once trimmed.
func validRefundReason(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return (3...500).contains(trimmed.count) ? trimmed : nil
}
