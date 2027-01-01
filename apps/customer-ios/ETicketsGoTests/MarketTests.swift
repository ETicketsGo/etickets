import Foundation
import Testing
@testable import ETicketsGo

/// The market (country) the customer browses in: the city list shows one country at a time,
/// and Home, Explore and showtimes follow the chosen city or country.
@Suite("Market selection")
struct MarketTests {
    private func items(_ query: [URLQueryItem]) -> [String: String] {
        Dictionary(uniqueKeysWithValues: query.compactMap { item in item.value.map { (item.name, $0) } })
    }

    private func freshDefaults() -> UserDefaults {
        UserDefaults(suiteName: "etg.tests.market.\(UUID().uuidString)")!
    }

    private let hyderabad = City(city: "Hyderabad", country: "India", countryCode: "IN", eventCount: 23)
    private let boise = City(city: "Boise", country: "United States", countryCode: "US", eventCount: 6)

    @Test("Either spelling the API uses maps to a market; other countries don't")
    func parsing() {
        #expect(Market("IN") == .india)
        #expect(Market("us") == .unitedStates)
        #expect(Market("India") == .india)
        #expect(Market("united states") == .unitedStates)
        #expect(Market("Canada") == .canada)
        #expect(Market("GB") == nil)
        #expect(Market("") == nil)
        #expect(Market(nil) == nil)
        #expect(City(city: "Toronto", country: "Canada", countryCode: nil, eventCount: nil).market == .canada)
    }

    @Test("Cities are asked for one country at a time")
    func citiesQuery() {
        let endpoint = CustomerAPI.cities(in: .unitedStates)
        #expect(endpoint.path == "/public/location/cities")
        #expect(items(endpoint.query) == ["country": "US", "limit": "50"])
    }

    @Test("Events: a city goes with its own country; otherwise the whole country")
    func eventScope() {
        let inCity = CustomerAPI.events(EventQuery(text: "jazz", category: nil, city: "Hyderabad", market: .india))
        #expect(items(inCity.query) == ["q": "jazz", "city": "Hyderabad", "cityCountry": "IN", "page": "1", "pageSize": "20"])

        let country = CustomerAPI.events(EventQuery(text: nil, category: "Music", city: nil, market: .unitedStates))
        #expect(items(country.query) == ["category": "Music", "country": "US", "page": "1", "pageSize": "20"])

        // Saved events are looked up by id wherever they are.
        let saved = CustomerAPI.events(EventQuery(text: nil, category: nil, city: "Boise", market: .unitedStates, ids: ["e1"]))
        #expect(items(saved.query)["country"] == nil && items(saved.query)["city"] == nil)
    }

    @Test("Discovery and showtimes send the city or the country")
    func discoveryAndShowtimes() {
        #expect(items(CustomerAPI.discovery(MarketScope(city: nil, market: .india)).query) == ["country": "IN"])
        #expect(items(CustomerAPI.discovery(MarketScope(city: "Boise", market: .unitedStates)).query)
            == ["city": "Boise", "country": "US", "cityCountry": "US"])
        #expect(items(CustomerAPI.movieShows(slug: "film", scope: MarketScope(city: nil, market: .unitedStates)).query)
            == ["country": "US"])
        // Two markets can share a city name; the city's own country keeps them apart.
        #expect(items(CustomerAPI.movieShows(slug: "film", scope: MarketScope(city: "Hyderabad", market: .india)).query)
            == ["city": "Hyderabad", "country": "IN", "cityCountry": "IN"])
        #expect(CustomerAPI.discovery().query.isEmpty)
    }

    @MainActor
    @Test("Picking a city sets its country, and both survive a restart")
    func chooseCity() {
        let defaults = freshDefaults()
        let store = CityStore(defaults: defaults)
        store.isPresentingPicker = true
        store.choose(boise)
        #expect(store.market == .unitedStates)
        #expect(store.scope == MarketScope(city: "Boise", market: .unitedStates))
        #expect(store.label == "Boise")
        #expect(!store.isPresentingPicker)

        let relaunched = CityStore(defaults: defaults)
        #expect(relaunched.selected == boise)
        #expect(relaunched.scope == MarketScope(city: "Boise", market: .unitedStates))
    }

    @MainActor
    @Test("All cities in a country keeps that country, and switching country drops the old city")
    func chooseAllInCountry() {
        let defaults = freshDefaults()
        let store = CityStore(defaults: defaults)
        store.choose(hyderabad)
        store.chooseAll(in: .unitedStates)
        #expect(store.selected == nil)
        #expect(store.scope == MarketScope(city: nil, market: .unitedStates))
        #expect(store.label == "United States")

        let relaunched = CityStore(defaults: defaults)
        #expect(relaunched.scope == MarketScope(city: nil, market: .unitedStates))
    }

    @Test("The phone's time zone names a market; a language region or an unknown zone does not")
    func timeZoneDetection() {
        #expect(Market.detected(timeZone: "Asia/Kolkata") == .india)
        #expect(Market.detected(timeZone: "Asia/Calcutta") == .india)
        #expect(Market.detected(timeZone: "America/Denver") == .unitedStates)
        #expect(Market.detected(timeZone: "America/Indiana/Indianapolis") == .unitedStates)
        #expect(Market.detected(timeZone: "Pacific/Honolulu") == .unitedStates)
        #expect(Market.detected(timeZone: "America/Toronto") == .canada)
        #expect(Market.detected(timeZone: "America/Vancouver") == .canada)
        for unknown in ["Europe/London", "Asia/Dubai", "Asia/Karachi", "UTC", "", nil] as [String?] {
            #expect(Market.detected(timeZone: unknown) == nil)
        }
    }

    @MainActor
    @Test("With no choice the time zone decides, unsaved; a saved choice always wins")
    func resolution() {
        let defaults = freshDefaults()
        let detected = CityStore(defaults: defaults, timeZone: "Asia/Kolkata")
        #expect(detected.scope == MarketScope(city: nil, market: .india))
        #expect(!detected.needsCountry)
        #expect(detected.chipLabel == "India")
        // Not saved: the same phone in another zone starts there.
        #expect(CityStore(defaults: defaults, timeZone: "America/Toronto").market == .canada)

        let chosen = freshDefaults()
        CityStore(defaults: chosen, timeZone: "Asia/Kolkata").chooseAll(in: .canada)
        #expect(CityStore(defaults: chosen, timeZone: "Asia/Kolkata").market == .canada)
        CityStore(defaults: chosen, timeZone: nil).choose(boise)
        #expect(CityStore(defaults: chosen, timeZone: "Asia/Kolkata").scope == MarketScope(city: "Boise", market: .unitedStates))
    }

    @MainActor
    @Test("An unsupported or unknown region asks for a country, never a guessed one")
    func needsCountry() {
        let defaults = freshDefaults()
        let store = CityStore(defaults: defaults, timeZone: "Europe/London")
        #expect(store.needsCountry)
        #expect(store.scope == nil)
        #expect(store.label == "Choose your country")
        #expect(store.chipLabel == "Country")

        store.chooseAll(in: .canada)
        #expect(!store.needsCountry)
        #expect(store.scope == MarketScope(city: nil, market: .canada))
        // Kept across a restart, wherever the phone is.
        #expect(CityStore(defaults: defaults, timeZone: nil).market == .canada)
    }

    @MainActor
    @Test("A city saved by an older version with no supported country is dropped")
    func oldStoredCity() throws {
        let defaults = freshDefaults()
        let old = City(city: "London", country: "United Kingdom", countryCode: "GB", eventCount: nil)
        defaults.set(try JSONEncoder().encode(old), forKey: "etg.city.v1")
        let store = CityStore(defaults: defaults, timeZone: "Europe/London")
        #expect(store.selected == nil)
        #expect(store.market == nil)

        // A city saved before markets existed but in a supported country keeps working.
        let kept = freshDefaults()
        kept.set(try JSONEncoder().encode(hyderabad), forKey: "etg.city.v1")
        #expect(CityStore(defaults: kept).scope == MarketScope(city: "Hyderabad", market: .india))
    }

    @Test("An event's currency is its own, from its tickets, never the customer's market")
    func eventCurrency() async throws {
        let event = try await MockCatalogRepository(latency: .zero).event(slug: "monsoon-jazz-nights-hyderabad")
        #expect(event.marketCurrency == "INR")
        #expect(Market.unitedStates.currency == "USD" && Market.canada.currency == "CAD")
    }

    @Test("Demo data: one country's cities only, and another market's shelves are its own")
    func mockScoping() async throws {
        let server = MockCommerceServer()
        let repo = MockBookingRepository(server: server, session: await signedInSession(), latency: .zero)
        let us = try await repo.cities(in: .unitedStates)
        #expect(!us.isEmpty && us.allSatisfy { $0.countryCode == "US" })
        let india = try await repo.cities(in: .india)
        #expect(!india.isEmpty && india.allSatisfy { $0.countryCode == "IN" })

        let catalog = MockCatalogRepository(latency: .zero)
        let indianFeed = try await catalog.discovery(MarketScope(city: nil, market: .india))
        #expect(!indianFeed.trendingEvents.isEmpty)
        let usFeed = try await catalog.discovery(MarketScope(city: nil, market: .unitedStates))
        #expect(usFeed.trendingEvents.isEmpty && usFeed.thisWeekend.isEmpty && usFeed.nowShowing.isEmpty)
        let usSearch = try await catalog.events(EventQuery(text: nil, category: nil, city: nil, market: .unitedStates))
        #expect(usSearch.data.isEmpty)
        let film = try #require(indianFeed.nowShowing.first)
        #expect(try await catalog.movieShows(slug: film.slug, scope: MarketScope(city: nil, market: .unitedStates)).shows.isEmpty)
        #expect(try await !catalog.movieShows(slug: film.slug, scope: MarketScope(city: nil, market: .india)).shows.isEmpty)
    }
}
