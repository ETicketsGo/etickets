import Foundation
import Observation

/// Where the customer is browsing: a market (country) and, optionally, one of its cities. It
/// scopes Home, Explore and showtimes, as on the website (web-kit city-scope.ts):
///
/// 1. A city the customer picked carries its own country.
/// 2. Otherwise a market the customer picked ("All cities in India").
/// 3. Otherwise the server's suggestion from the device's region setting
///    (GET /public/location/resolve), asked again on every launch so a traveller who never
///    chose is not stuck with an old guess. No location permission is asked for.
/// 4. Otherwise `Market.fallback`, never every country at once.
///
/// The customer can switch market at any time, wherever they are. What they pick is a
/// preference, not a secret: kept in UserDefaults and kept across sign-out and restarts.
@MainActor
@Observable
final class CityStore {
    private static let cityKey = "etg.city.v1"
    private static let marketKey = "etg.market.v1"
    private let defaults: UserDefaults

    private(set) var selected: City?
    /// The market being browsed; nil only until the first lookup finishes.
    private(set) var market: Market?
    var isPresentingPicker = false

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let storedCity = defaults.data(forKey: Self.cityKey).flatMap { try? JSONDecoder().decode(City.self, from: $0) }
        let storedMarket = Market(defaults.string(forKey: Self.marketKey))
        // A city saved before markets existed may be in a country no longer offered; drop it
        // rather than scope to a market the app can't show.
        if let storedCity, let cityMarket = storedCity.market {
            selected = storedCity
            market = cityMarket
        } else {
            if storedCity != nil { defaults.removeObject(forKey: Self.cityKey) }
            market = storedMarket
        }
    }

    /// What every list should be scoped to. Nil until a market is known.
    var scope: MarketScope? {
        guard let market else { return nil }
        return MarketScope(city: selected?.city, market: market)
    }

    /// "Hyderabad", or "India" when browsing the whole country.
    var label: String { selected?.city ?? market?.name ?? "Choose a city" }
    /// The Home chip: "Hyderabad", "India" or "USA".
    var chipLabel: String { selected?.city ?? market?.shortName ?? "Choose a city" }

    /// The customer picked a city: its country becomes the market.
    func choose(_ city: City) {
        guard let cityMarket = city.market else { return }
        selected = city
        market = cityMarket
        if let data = try? JSONEncoder().encode(city) { defaults.set(data, forKey: Self.cityKey) }
        defaults.set(cityMarket.code, forKey: Self.marketKey)
        isPresentingPicker = false
    }

    /// The customer picked "All cities in <market>".
    func chooseAll(in market: Market) {
        selected = nil
        self.market = market
        defaults.removeObject(forKey: Self.cityKey)
        defaults.set(market.code, forKey: Self.marketKey)
        isPresentingPicker = false
    }

    /// Forgets the saved city and market (debug test resets only).
    static func clearSaved(_ defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: cityKey)
        defaults.removeObject(forKey: marketKey)
    }

    /// Settles the market when the customer has never chosen one. A choice always wins: the
    /// lookup never overrides it, and a choice made while the lookup is in flight stands.
    func resolveIfNeeded(using lookup: @Sendable (String?) async throws -> Market?,
                         region: String? = Locale.current.region?.identifier) async {
        guard market == nil else { return }
        let suggested = (try? await lookup(region)) ?? nil
        guard market == nil else { return }
        market = suggested ?? Market(region) ?? .fallback
    }
}
