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

    /// Only for an event whose own currency and venue country are both missing. Never used to
    /// choose where the customer browses: with no choice and no known time zone, the app asks.
    static let fallback: Market = .unitedStates

    /// The market the phone's clock is set to, or nil when the time zone doesn't say. The same
    /// zones as the Android app (customer-mobile services/locale.ts `discoveryCountry`). The
    /// language region is deliberately not used: English (United States) is common on phones
    /// in India, and a language is not a location. Nor is the server's IP guess: a network is
    /// not the market somebody shops in.
    static func detected(timeZone identifier: String?) -> Market? {
        guard let zone = identifier else { return nil }
        if ["Asia/Kolkata", "Asia/Calcutta"].contains(zone) { return .india }
        if canadaZones.contains(zone) { return .canada }
        if usZones.contains(zone) || zone.hasPrefix("America/Indiana/") || zone.hasPrefix("America/Kentucky/")
            || zone.hasPrefix("America/North_Dakota/") { return .unitedStates }
        return nil
    }

    private static let canadaZones: Set<String> = [
        "America/Toronto", "America/Montreal", "America/Vancouver", "America/Edmonton", "America/Winnipeg",
        "America/Regina", "America/Halifax", "America/St_Johns", "America/Moncton", "America/Whitehorse",
        "America/Yellowknife", "America/Iqaluit", "America/Glace_Bay", "America/Goose_Bay",
        "America/Swift_Current", "America/Dawson_Creek",
    ]
    private static let usZones: Set<String> = [
        "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Phoenix",
        "America/Anchorage", "America/Boise", "America/Detroit", "America/Juneau", "America/Adak",
        "America/Menominee", "Pacific/Honolulu",
    ]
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

