import Foundation
import Observation

/// Where the customer is browsing: a market (country) and, optionally, one of its cities. It
/// scopes Home, Explore and showtimes, as on the website (web-kit city-scope.ts):
///
/// 1. A city the customer picked carries its own country.
/// 2. Otherwise a market the customer picked ("All cities in India").
/// 3. Otherwise the market the phone's time zone is in (`Market.detected`), read again on
///    every launch and never saved, so a traveller who never chose is not stuck with an old
///    guess. No location permission is asked for, and nothing is asked of the server.
/// 4. Otherwise no market: the screens say "Choose your country" (`needsCountry`). Never a
///    guessed country and never every country at once. Same rule as the Android app.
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
    /// The market being browsed; nil when nothing chosen or detected names one.
    private(set) var market: Market?
    var isPresentingPicker = false

    init(defaults: UserDefaults = .standard, timeZone: String? = CityStore.deviceTimeZone()) {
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
            market = storedMarket ?? Market.detected(timeZone: timeZone)
        }
    }

    /// The phone's time zone. Debug builds accept `-ETGTimeZone <identifier>`, so UI tests can
    /// start in a known market, or in none.
    nonisolated static func deviceTimeZone() -> String? {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let i = arguments.firstIndex(of: "-ETGTimeZone"), arguments.indices.contains(i + 1) {
            return arguments[i + 1]
        }
        #endif
        return TimeZone.current.identifier
    }

    /// Nothing chosen and the time zone names no market: the customer is asked for a country.
    var needsCountry: Bool { market == nil }

    /// What every list should be scoped to. Nil while no market is known (`needsCountry`).
    var scope: MarketScope? {
        guard let market else { return nil }
        return MarketScope(city: selected?.city, market: market)
    }

    /// "Hyderabad", or "India" when browsing the whole country.
    var label: String { selected?.city ?? market?.name ?? "Choose your country" }
    /// The Home chip: "Hyderabad", "India", "USA", or "Country" when none is chosen (the
    /// prompt below it says "Choose your country"; a longer chip is cut off on a 4.7" phone).
    var chipLabel: String { selected?.city ?? market?.shortName ?? "Country" }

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
}
