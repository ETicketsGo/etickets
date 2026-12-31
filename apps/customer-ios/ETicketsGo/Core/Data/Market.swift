import Foundation

/// A country the storefront sells in. The same three the API discovers events in
/// (`DISCOVERY_COUNTRIES` in apps/api location.service.ts and web-kit place-groups.ts).
///
/// The market scopes what the customer browses: the city list, Home, Explore and showtimes.
/// It never decides prices or payment: an event is priced and paid in its own market's
/// currency and provider, which the server works out from the event, not from the customer.
enum Market: String, CaseIterable, Codable, Sendable, Identifiable {
    case india = "IN"
    case unitedStates = "US"
    case canada = "CA"

    var id: String { rawValue }
    var code: String { rawValue }

    var name: String {
        switch self {
        case .india: "India"
        case .unitedStates: "United States"
        case .canada: "Canada"
        }
    }

    /// For the compact city chip on Home, where "United States" doesn't fit a 4.7" phone.
    var shortName: String { self == .unitedStates ? "USA" : name }

    /// From either spelling the API uses (`IN` or `India`); nil for a country it doesn't sell in.
    init?(_ value: String?) {
        guard let value = value?.trimmingCharacters(in: .whitespaces), !value.isEmpty else { return nil }
        if let byCode = Market(rawValue: value.uppercased()) {
            self = byCode
        } else if let byName = Market.allCases.first(where: { $0.name.caseInsensitiveCompare(value) == .orderedSame }) {
            self = byName
        } else {
            return nil
        }
    }

    /// When nothing better is known (an unsupported or unknown device region, or the
    /// location lookup failed). Never "every country at once": that is the mixed list this
    /// replaces.
    static let fallback: Market = .unitedStates
}

extension Market {
    /// The currency events in this market are sold in (INR → Razorpay, USD/CAD → Stripe, on the server).
    var currency: String {
        switch self {
        case .india: "INR"
        case .unitedStates: "USD"
        case .canada: "CAD"
        }
    }
}

extension EventDetail {
    /// The event's own currency: from its ticket types, else its venue's market. Never the
    /// customer's market, and never a rupee guess for an event in another country.
    var marketCurrency: String {
        sessions.lazy.flatMap(\.ticketTypes).first?.currency
            ?? Market(venue.country)?.currency
            ?? Market.fallback.currency
    }
}

extension City {
    var market: Market? { Market(countryCode) ?? Market(country) }
}

/// What the customer is browsing: one city in a market, or a whole market.
struct MarketScope: Hashable, Sendable {
    var city: String?
    var market: Market?

    static let unscoped = MarketScope(city: nil, market: nil)

    /// For /public/events: a city with its own country (two places can share a name),
    /// otherwise the whole country.
    var eventQueryItems: [URLQueryItem] {
        if let city { return Self.items([("city", city), ("cityCountry", market?.code)]) }
        return Self.items([("country", market?.code)])
    }

    /// For /public/discovery and /public/movies/:slug/shows. A city goes with its own country
    /// twice: as `cityCountry`, which tells two same-named cities in different markets apart,
    /// and as `country`, which an API that predates `cityCountry` reads instead.
    var cityOrCountryItems: [URLQueryItem] {
        if let city {
            return Self.items([("city", city), ("country", market?.code), ("cityCountry", market?.code)])
        }
        return Self.items([("country", market?.code)])
    }

    private static func items(_ pairs: [(String, String?)]) -> [URLQueryItem] {
        pairs.compactMap { key, value in
            guard let value, !value.isEmpty else { return nil }
            return URLQueryItem(name: key, value: value)
        }
    }
}

/// GET /public/location/resolve: the server's view of where the customer probably is. Only
/// the market is used; the app never applies a city it was not given by the customer.
struct LocationResolution: Codable, Sendable {
    let scopeCountry: String?
}
