import Foundation

/// What this iOS app may sell under the App Store Review Guidelines (docs/app-store-payments.md).
///
/// - A ticket to an IN_PERSON event is a service used outside the app (guideline 3.1.3(e)), so it
///   is paid through Stripe or Razorpay, never through in-app purchase.
/// - A ticket to an ONLINE event is a one-to-many real-time service delivered over the internet.
///   Guideline 3.1.3(d) says "One-to-few and one-to-many real-time services must use in-app
///   purchase". The app has no in-app purchase, so paid ONLINE tickets are not sold here at all.
/// - HYBRID events have a real venue, so they stay on sale. That is an owner/legal decision,
///   recorded in the doc; change `paidTicketsSellable` if the decision changes.
/// - Free tickets involve no payment, so free registration is allowed for every event.
///
/// The app gives no link, button or wording that points to another way to pay for these
/// tickets, in any storefront. The US storefront allows such links, but the app doesn't detect
/// the storefront, so the rule that is safe everywhere (India included) applies.
enum InAppPurchasePolicy {
    static let onlineUnavailableTitle = "Not available in the app"
    static let onlineUnavailableMessage = "Tickets for this online event aren't available in the app."
    static let onlineFreeOnlyMessage =
        "Paid tickets for this online event aren't available in the app. Free tickets can be booked here."
    static let onlinePaymentUnavailable = "Payment for online events isn't available in the app."
    /// Said in place of a price on a tier that can't be sold here.
    static let tierUnavailable = "Not available in the app"

    /// Whether paid tickets for an event of this attendance mode may be sold in the app.
    /// Unknown or missing modes count as in person, which is the API's default.
    static func paidTicketsSellable(attendanceMode: String?) -> Bool {
        attendanceMode?.uppercased() != "ONLINE"
    }

    /// Whether this ticket tier may be sold in the app. This rule only: sale state, stock and
    /// payment readiness are checked separately (`EventDetailView.buyable`).
    static func sellable(_ type: TicketTypeOption, in event: EventDetail) -> Bool {
        type.priceMinor <= 0 || paidTicketsSellable(attendanceMode: event.attendanceMode)
    }

    /// The event has tiers the app holds back (paid tiers of an online event).
    static func withholdsTiers(_ event: EventDetail) -> Bool {
        event.sessions.contains { $0.ticketTypes.contains { !sellable($0, in: event) } }
    }

    /// The event has tiers the app holds back, and no free tier it may offer instead.
    static func nothingSellable(_ event: EventDetail) -> Bool {
        let types = event.sessions.flatMap(\.ticketTypes)
        return !types.isEmpty && !types.contains { sellable($0, in: event) }
    }

    /// An existing booking may be paid for in the app: not for an online event. Fails closed: a
    /// paid booking whose mode isn't known (an older list row, a detail that failed to load) is
    /// not offered for payment, so no path can sell an online ticket in the app.
    static func mayPayInApp(_ booking: Booking) -> Bool {
        guard booking.totalMinor > 0 else { return true }
        guard let mode = booking.event.attendanceMode else { return false }
        return paidTicketsSellable(attendanceMode: mode)
    }

    /// Known to be an online event (so the app says it can't be paid here).
    static func knownOnline(_ booking: Booking) -> Bool {
        booking.event.attendanceMode?.uppercased() == "ONLINE"
    }

    /// A card's "from" price is hidden for an online event, so no price for something that can't
    /// be bought here is advertised.
    static func showsPrice(_ event: EventSummary) -> Bool {
        paidTicketsSellable(attendanceMode: event.attendanceMode) || (event.fromPriceMinor ?? 0) <= 0
    }
}
