import Foundation

/// Ticket add-ons (parking, merchandise, food and drink, upgrades...) an organizer offers with an
/// event's tickets: GET /public/events/:eventId/addons (commerce.controller.ts). The same API and
/// rules as the website's event page and Android (customer-mobile features/events/add-ons.ts).
struct EventAddOn: Codable, Hashable, Identifiable, Sendable {
    let id: String
    var type: String? = nil
    let name: String
    var description: String? = nil
    /// Face price in minor units. An add-on has NO all-in price (see `ExtrasPricing`).
    let priceMinor: Int
    let currency: String
    /// The most one order may hold.
    let maxPerOrder: Int
    /// What is left, or nil for no limit.
    var remaining: Int? = nil
    var soldOut: Bool? = nil

    /// The most that can be chosen: the order cap, or what is left if that is less.
    var maxChoosable: Int {
        if soldOut == true { return 0 }
        return max(0, remaining.map { min(maxPerOrder, $0) } ?? maxPerOrder)
    }
}

/// Ticket bundles ("Bundles & deals"): GET /public/events/:eventId/bundles. Priced by the server
/// as one line; its parts are issued as tickets (and add-ons) when the booking is paid.
struct EventBundle: Codable, Hashable, Identifiable, Sendable {
    struct Component: Codable, Hashable, Sendable {
        let label: String
        let quantity: Int
    }

    let id: String
    let name: String
    var description: String? = nil
    let currency: String
    /// Face price in minor units (the website's `priceFromMinor`).
    let priceFromMinor: Int
    /// What the parts would cost separately, face. Zero or less: no saving to show.
    var savingsMinor: Int? = nil
    let maxPerOrder: Int
    var components: [Component]? = nil

    var maxChoosable: Int { max(0, maxPerOrder) }

    /// "Includes 2x General, 1x Parking", or nil when the API sent no parts.
    var includesText: String? {
        guard let components, !components.isEmpty else { return nil }
        return "Includes " + components.map { "\($0.quantity)x \($0.label)" }.joined(separator: ", ")
    }
}

/// What the quote and booking requests carry: exactly the website's `{ addOnId, quantity }`.
struct AddOnLine: Codable, Hashable, Sendable {
    let addOnId: String
    let quantity: Int
}

/// `{ bundleId, quantity }`, as the website sends it.
struct BundleLine: Codable, Hashable, Sendable {
    let bundleId: String
    let quantity: Int
}

/// Prices of extras as shown beside them. Display only: the quote prices the cart.
enum ExtrasPricing {
    /// The first line of the breakdown, named for what is in the order, as on Android
    /// ("Tickets, add-ons and bundles"). The server's subtotal covers all of them.
    static func itemsLabel(hasAddOns: Bool, hasBundles: Bool) -> String {
        switch (hasAddOns, hasBundles) {
        case (true, true): "Tickets, add-ons and bundles"
        case (true, false): "Tickets and add-ons"
        case (false, true): "Tickets and bundles"
        case (false, false): "Tickets"
        }
    }


    /// An extra has no all-in figure, so where ticket prices are all-in (the US, #785) it shows NO
    /// number: the quote prices it, with every fee, once it is added. Free says so in any market.
    static func priceText(minor: Int, currency: String, mode: String?, locale: Locale = .current) -> String {
        if minor <= 0 { return "Free" }
        return PriceDisplay.isAllIn(mode) ? PriceDisplay.priceAtCheckout : Formatters.money(minor: minor, currency: currency, locale: locale)
    }

    /// "Save ₹200", only where prices are itemised: a saving on prices before fees is not shown
    /// where prices are all-in.
    static func saveText(_ bundle: EventBundle, mode: String?, locale: Locale = .current) -> String? {
        guard let saving = bundle.savingsMinor, saving > 0, !PriceDisplay.isAllIn(mode) else { return nil }
        return "Save \(Formatters.money(minor: saving, currency: bundle.currency, locale: locale))"
    }

    /// The note under the price list in an all-in market, widened when extras are on offer.
    static let allInNoteWithExtras =
        "Ticket prices include all fees. Add an add-on or bundle and the total below shows its price with all fees. Any sales tax is shown at checkout."

    /// The chosen lines, in the order the API listed them, zero quantities dropped.
    static func addOnLines(_ addOns: [EventAddOn], _ quantities: [String: Int]) -> [AddOnLine] {
        addOns.compactMap { a in quantities[a.id].flatMap { $0 > 0 ? AddOnLine(addOnId: a.id, quantity: $0) : nil } }
    }

    static func bundleLines(_ bundles: [EventBundle], _ quantities: [String: Int]) -> [BundleLine] {
        bundles.compactMap { b in quantities[b.id].flatMap { $0 > 0 ? BundleLine(bundleId: b.id, quantity: $0) : nil } }
    }
}
