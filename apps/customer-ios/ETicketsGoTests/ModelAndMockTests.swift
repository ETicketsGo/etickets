import Foundation
import Testing
import UIKit
@testable import ETicketsGo

@Suite("Wire models, fixtures and view-model logic")
struct ModelAndMockTests {
    let catalog = MockCatalogRepository(latency: .zero)

    @Test("Every fixture decodes with the live decoder")
    func fixturesDecode() async throws {
        let feed = try await catalog.discovery()
        #expect(!feed.nowShowing.isEmpty && !feed.trendingEvents.isEmpty)
        let tickets = try await MockTicketsRepository(session: await signedInSession(), latency: .zero).tickets()
        #expect(tickets.count == 6)
        #expect(try FixtureStore().load("me", as: AuthenticatedUser.self).fullName == "Demo Customer")
    }

    @Test("Every event and showtime in the fixtures opens a detail record")
    func fixturesAreLinked() async throws {
        let feed = try await catalog.discovery()
        for event in feed.trendingEvents + feed.thisWeekend {
            #expect(try await catalog.event(slug: event.slug).id == event.id)
        }
        for movie in feed.nowShowing {
            let shows = try await catalog.movieShows(slug: movie.slug)
            for slug in Set(shows.shows.map(\.eventSlug)) {
                _ = try await catalog.event(slug: slug)
            }
        }
    }

    @Test("Mock search filters by text and category")
    func mockSearch() async throws {
        let jazz = try await catalog.events(EventQuery(text: "jazz")).data
        #expect(jazz.map(\.slug) == ["monsoon-jazz-nights-hyderabad"])
        let music = try await catalog.events(EventQuery(category: "live-music"))
        #expect(music.meta.total == 2)
        #expect(try await catalog.events(EventQuery(text: "zzz")).data.isEmpty)
    }

    @Test("Decodes dates with and without fractional seconds, and null fields")
    func decodesWireFormat() throws {
        let json = #"""
        {"id":"e","title":"T","slug":"t","category":"comedy","venue":{"name":"V","city":"C","country":"IN"},
         "organizer":"O","nextSessionAt":"2026-11-07T14:00:00Z","fromPriceMinor":null,"currency":"INR"}
        """#
        let event = try JSONDecoder.etg.decode(EventSummary.self, from: Data(json.utf8))
        #expect(event.nextSessionAt != nil)
        #expect(event.fromPriceMinor == nil)
        #expect(event.imagePath == nil)
    }

    @Test("Image URLs prefer the cut for the use and join relative paths to the API base")
    func imageURL() throws {
        let json = #"""
        {"id":"e","title":"T","slug":"t","category":"c","venue":{"name":"V","city":"C","country":"IN"},
         "organizer":"O","nextSessionAt":null,"fromPriceMinor":0,"currency":"INR",
         "imagePath":"/public/events/e/image","imageVariants":{"card":"/public/events/e/images/1/card"}}
        """#
        let event = try JSONDecoder.etg.decode(EventSummary.self, from: Data(json.utf8))
        let base = URL(string: "https://api-qa.eticketsgo.com/api")
        #expect(event.imageURL(for: .card, base: base)?.absoluteString == "https://api-qa.eticketsgo.com/api/public/events/e/images/1/card")
        #expect(event.imageURL(for: .banner, base: base)?.absoluteString == "https://api-qa.eticketsgo.com/api/public/events/e/image")
        #expect(event.imageURL(for: .card, base: nil) == nil)
    }

    @Test("Money is formatted from minor units")
    func money() {
        let india = Locale(identifier: "en_IN")
        #expect(Formatters.money(minor: 79900, currency: "INR", locale: india) == "₹799")
        #expect(Formatters.money(minor: 49350, currency: "INR", locale: india) == "₹493.50")
        #expect(Formatters.money(minor: 167790, currency: "INR", locale: india) == "₹1,677.90")
        // As the website (shared-types format.ts): the currency picks the locale, INR drops
        // paise only when there are none, and USD always shows cents.
        #expect(Formatters.money(minor: 48235000, currency: "INR") == "₹4,82,350")
        #expect(Formatters.money(minor: 1200, currency: "USD") == "$12.00")
        #expect(Formatters.money(minor: 1294000, currency: "USD") == "$12,940.00")
        #expect(Formatters.fromPrice(minor: 0, currency: "INR") == "Free")
        #expect(Formatters.fromPrice(minor: nil, currency: "INR") == nil)
        #expect(Formatters.category("live-music") == "Live Music")
    }

    @Test("Times show in the venue's zone, named when it differs from the device's")
    func venueTimeZone() {
        let show = ISO8601DateFormatter().date(from: "2026-11-07T14:00:00Z")!  // 7:30 PM in India
        let locale = Locale(identifier: "en_US")
        let denver = TimeZone(identifier: "America/Denver")!
        let kolkata = TimeZone(identifier: "Asia/Kolkata")!

        let abroad = Formatters.time(show, timeZone: "Asia/Kolkata", locale: locale, deviceZone: denver)
        #expect(abroad == "7:30 pm IST")  // the storefront's style, zone named

        let atHome = Formatters.time(show, timeZone: "Asia/Kolkata", locale: locale, deviceZone: kolkata)
        #expect(atHome == "7:30 pm")  // same zone: no suffix
        #expect(Formatters.eventDate(show, timeZone: "Asia/Kolkata", deviceZone: kolkata) == "Sat 7 Nov, 7:30 pm")
        #expect(Formatters.time(show, timeZone: "America/Denver", deviceZone: kolkata) == "7:00 am MST")

        // No or unknown zone: the device's clock, as before.
        #expect(Formatters.venueZone(nil, deviceZone: denver) == denver)
        #expect(Formatters.venueZone("Not/AZone", deviceZone: denver) == denver)
    }

    @Test("Showtimes group by the cinema's calendar day, not the device's")
    func showDaysUseCinemaZone() async throws {
        let shows = try await catalog.movieShows(slug: "the-long-monsoon").shows
        let days = MovieDetailViewModel.days(shows, deviceZone: TimeZone(identifier: "America/Los_Angeles")!)
        #expect(days.count == 2)
        #expect(days.allSatisfy { $0.shows.count == 3 })
    }

    @Test("A card venue with a null country and no zone still decodes")
    func nullableVenueFields() throws {
        let json = #"{"name":"V","city":"C","country":null}"#
        let venue = try JSONDecoder.etg.decode(Venue.self, from: Data(json.utf8))
        #expect(venue.country == nil && venue.timezone == nil)
    }

    @Test("Tickets split into upcoming and past around now")
    func ticketSplit() async throws {
        let tickets = try await MockTicketsRepository(session: await signedInSession(), latency: .zero).tickets()
        let now = ISO8601DateFormatter().date(from: "2026-10-22T00:00:00Z")!
        guard case let .tickets(upcoming, past, _) = MyTicketsViewModel.split(tickets, now: now) else {
            Issue.record("expected tickets"); return
        }
        #expect(upcoming.count == 5)
        #expect(past.map(\.id) == ["tkt-4"])
        #expect(upcoming.map(\.startsAt) == upcoming.map(\.startsAt).sorted())
    }

    @Test("Only server-rendered PNG data URLs become a ticket code")
    func ticketCode() async throws {
        let ticket = try await MockTicketsRepository(session: await signedInSession(), latency: .zero).tickets()[0]
        #expect(TicketDetailView.image(fromDataURL: ticket.qrDataUrl) != nil)
        #expect(TicketDetailView.image(fromDataURL: nil) == nil)
        #expect(TicketDetailView.image(fromDataURL: "https://example.com/qr.png") == nil)
    }

    @MainActor
    @Test("A failed load shows an error; a failed refresh keeps the content")
    func homeViewModelStates() async {
        let model = HomeViewModel(catalog: FailingCatalog())
        await model.load(MarketScope(city: nil, market: .india))
        guard case .failed = model.state else { Issue.record("expected failure"); return }

        let loaded = HomeViewModel(catalog: catalog)
        await loaded.load(MarketScope(city: nil, market: .india))
        #expect(loaded.state.value != nil)
    }
}

/// A MOCK session that is already signed in.
func signedInSession(configuration: AppConfiguration = .mock) async -> AuthSession {
    let store = InMemoryTokenStore(StoredSession(
        tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: MockAuthService.demoEmail, user: nil))
    return AuthSession(store: store, configuration: configuration) { _ in TokenPair(accessToken: "a2", refreshToken: "r2") }
}

struct FailingCatalog: CatalogRepository {
    func discovery(_ scope: MarketScope) async throws -> DiscoveryFeed { throw APIError.transport(.notConnectedToInternet) }
    func events(_ query: EventQuery) async throws -> Page<EventSummary> { throw APIError.transport(.timedOut) }
    func event(slug: String) async throws -> EventDetail { throw APIError.transport(.timedOut) }
    func movieShows(slug: String, scope: MarketScope) async throws -> MovieShows { throw APIError.transport(.timedOut) }
}

@Suite("MOCK fixtures stay in the future")
struct FixtureDateShiftTests {
    @Test("Every timestamp moves by whole days, keeping its time of day and format")
    func shifts() throws {
        let json = #"{"a":"2026-10-23T14:00:00Z","b":"2026-11-07T14:00:00.000Z","c":"not a date","d":"2026-10-23"}"#
        let out = String(decoding: FixtureStore.shifting(Data(json.utf8), days: 13), as: UTF8.self)
        #expect(out == #"{"a":"2026-11-05T14:00:00Z","b":"2026-11-20T14:00:00.000Z","c":"not a date","d":"2026-10-23"}"#)
    }

    @Test("Unit tests read fixtures as written; a shifted store still decodes them")
    func shiftedStoreDecodes() throws {
        #expect(FixtureStore.defaultDayShift == 0)
        let feed = try FixtureStore(dayShift: 400).load("discovery", as: DiscoveryFeed.self)
        let original = try FixtureStore().load("discovery", as: DiscoveryFeed.self)
        #expect(feed.trendingEvents.count == original.trendingEvents.count)
        #expect(feed.trendingEvents.first?.nextSessionAt != original.trendingEvents.first?.nextSessionAt)
    }
}

@Suite("All-in price display (#785)")
struct AllInPriceDisplayTests {
    private let us = Locale(identifier: "en_US")

    private func text(_ minor: Int?, mode: String?, fees: Bool? = nil, withheld: Bool? = nil) -> String? {
        PriceDisplay.listingText(minor: minor, currency: "USD", mode: mode, includesFees: fees, withheld: withheld, locale: us)
    }

    @Test("US cards: all-in figure, free, withheld, and never a face price")
    func usListings() {
        #expect(text(2703, mode: "all_in", fees: true) == "From $27.03 incl. fees")
        #expect(text(0, mode: "all_in") == "Free")
        #expect(text(nil, mode: "all_in", withheld: true) == "See prices")
        #expect(text(2500, mode: "all_in") == "See prices")
        #expect(text(nil, mode: "all_in") == nil)
    }

    @Test("India, itemised and absent mode show exactly what they did before")
    func itemisedListings() {
        for mode in [nil, "itemised", "something_new"] as [String?] {
            #expect(text(nil, mode: mode, fees: true) == nil)
            #expect(text(0, mode: mode) == "Free")
            #expect(text(49900, mode: mode, fees: true) == Formatters.fromPrice(minor: 49900, currency: "USD", locale: us))
        }
    }

    @Test("Ticket rows: all-in with a ticket + fees split, free, missing all-in, itemised")
    func tickets() {
        #expect(PriceDisplay.ticket(priceMinor: 2500, allInPriceMinor: 2703, mode: "all_in")
            == .amount(minor: 2703, ticketMinor: 2500, feesMinor: 203))
        #expect(PriceDisplay.ticket(priceMinor: 2500, allInPriceMinor: nil, mode: "all_in") == .atCheckout)
        #expect(PriceDisplay.ticket(priceMinor: 0, allInPriceMinor: nil, mode: "all_in") == .free)
        #expect(PriceDisplay.ticket(priceMinor: 2500, allInPriceMinor: 2703, mode: "itemised")
            == .amount(minor: 2500, ticketMinor: nil, feesMinor: nil))
        #expect(PriceDisplay.ticket(priceMinor: 2500, allInPriceMinor: 2703, mode: nil)
            == .amount(minor: 2500, ticketMinor: nil, feesMinor: nil))
    }

    @Test("The From figure is the cheapest-by-face ticket's all-in, or nothing")
    func fromTicket() {
        let cheap = TicketTypeOption(id: "a", name: "GA", priceMinor: 2500, allInPriceMinor: 2703, currency: "USD", maxPerOrder: 6, available: 5)
        let dear = TicketTypeOption(id: "b", name: "VIP", priceMinor: 4000, allInPriceMinor: 4300, currency: "USD", maxPerOrder: 6, available: 5)
        let bare = TicketTypeOption(id: "c", name: "GA", priceMinor: 2500, currency: "USD", maxPerOrder: 6, available: 5)
        #expect(PriceDisplay.fromTicket([dear, cheap], mode: "all_in")?.minor == 2703)
        #expect(PriceDisplay.fromTicket([dear, bare], mode: "all_in") == nil)
        #expect(PriceDisplay.fromTicket([dear, cheap], mode: nil)?.minor == 2500)
    }

    @Test("The event From line says incl. fees only in an all-in market")
    func eventFromLine() {
        #expect(PriceDisplay.eventFromText(minor: 2703, currency: "USD", mode: "all_in", locale: Locale(identifier: "en_US")) == "From $27.03 incl. fees")
        #expect(PriceDisplay.eventFromText(minor: 0, currency: "USD", mode: "all_in") == "Free")
        #expect(PriceDisplay.eventFromText(minor: 2500, currency: "USD", mode: nil, locale: Locale(identifier: "en_US")) == "From $25.00")
        #expect(PriceDisplay.eventFromText(minor: 2500, currency: "USD", mode: "itemised", locale: Locale(identifier: "en_US")) == "From $25.00")
    }

    @Test("Seat map: table lookup by face price, no number when missing, face price otherwise")
    func seatPrices() {
        let table = ["2500": 2703]
        #expect(PriceDisplay.seatPrice(faceMinor: 2500, mode: "all_in", table: table) == 2703)
        #expect(PriceDisplay.seatPrice(faceMinor: 4000, mode: "all_in", table: table) == nil)
        #expect(PriceDisplay.seatPrice(faceMinor: 0, mode: "all_in", table: table) == 0)
        #expect(PriceDisplay.seatPrice(faceMinor: 2500, mode: "itemised", table: nil) == 2500)
        #expect(PriceDisplay.seatPrice(faceMinor: 2500, mode: nil, table: table) == 2500)
    }

    @Test("Old JSON without the new fields still decodes; new JSON decodes with them")
    func decoding() throws {
        let old = #"""
        {"id":"e","title":"T","slug":"t","category":"c","venue":{"name":"V","city":"C","country":"US"},
         "organizer":"O","nextSessionAt":null,"fromPriceMinor":2500,"currency":"USD"}
        """#
        let oldCard = try JSONDecoder.etg.decode(EventSummary.self, from: Data(old.utf8))
        #expect(oldCard.priceDisplayMode == nil && oldCard.fromPriceWithheld == nil)

        let new = #"""
        {"id":"e","title":"T","slug":"t","category":"c","venue":{"name":"V","city":"C","country":"US"},
         "organizer":"O","nextSessionAt":null,"fromPriceMinor":null,"currency":"USD",
         "priceDisplayMode":"all_in","fromPriceIncludesFees":false,"fromPriceWithheld":true}
        """#
        let newCard = try JSONDecoder.etg.decode(EventSummary.self, from: Data(new.utf8))
        #expect(newCard.fromPriceWithheld == true)
        #expect(PriceDisplay.listing(minor: newCard.fromPriceMinor, mode: newCard.priceDisplayMode, includesFees: newCard.fromPriceIncludesFees, withheld: newCard.fromPriceWithheld) == .seePrices)

        let map = #"""
        {"view":"seats","sessionId":"s","sections":[],"categories":[],
         "priceDisplayMode":"all_in","allInPriceMinorByPrice":{"2500":2703}}
        """#
        let decoded = try JSONDecoder.etg.decode(SeatMap.self, from: Data(map.utf8))
        #expect(decoded.allInPriceMinorByPrice?["2500"] == 2703)
    }
}
