import Foundation
import Testing
@testable import ETicketsGo

private final class ExtrasFixtureToken {}

private func recorded<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
    let url = try #require(Bundle(for: ExtrasFixtureToken.self).url(forResource: name, withExtension: "json"))
    return try JSONDecoder.etg.decode(T.self, from: Data(contentsOf: url))
}

private let buyer = AuthenticatedUser(id: "usr-demo", email: "demo.customer@example.com", fullName: "Demo Customer", roles: ["CUSTOMER"], organizationId: nil)

@MainActor
private func comedyStack() async throws -> (TicketSelectionViewModel, MockCommerceServer) {
    let server = MockCommerceServer(confirmationDelay: .milliseconds(20))
    let repo = MockBookingRepository(server: server, session: await signedInSession(), latency: .zero)
    let event = try await MockCatalogRepository(latency: .zero).event(slug: "laugh-riot-standup-vijayawada")
    let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
    await model.loadExtras()
    return (model, server)
}

@Suite("Ticket add-ons and bundles")
struct ExtrasTests {
    @Test("Real QA add-on, bundle and extras-only quote decode")
    func recordedQA() throws {
        let addOns = try recorded("qa-addons", as: [EventAddOn].self)
        let addOn = try #require(addOns.first)
        #expect(addOn.maxChoosable == min(addOn.maxPerOrder, addOn.remaining ?? addOn.maxPerOrder))
        let bundle = try #require(try recorded("qa-bundles", as: [EventBundle].self).first)
        #expect(bundle.includesText?.hasPrefix("Includes 2x") == true)
        let quote = try recorded("qa-quote-extras", as: Quote.self)
        // $15 parking + $18 family pack, priced by the server with fees.
        #expect(quote.fees.subtotalMinor == addOn.priceMinor + bundle.priceFromMinor)
        #expect(quote.fees.totalMinor > quote.fees.subtotalMinor)
    }

    @Test("Prices: no number for an extra in an all-in market, a saving only where itemised")
    func pricing() {
        let usd = Locale(identifier: "en_US")
        #expect(ExtrasPricing.priceText(minor: 1500, currency: "USD", mode: "all_in", locale: usd) == "Price shown at checkout")
        #expect(ExtrasPricing.priceText(minor: 1500, currency: "USD", mode: nil, locale: usd) == "$15.00")
        #expect(ExtrasPricing.priceText(minor: 0, currency: "USD", mode: "all_in") == "Free")
        let bundle = EventBundle(id: "b", name: "Pack", currency: "INR", priceFromMinor: 89900, savingsMinor: 9900, maxPerOrder: 2)
        #expect(ExtrasPricing.saveText(bundle, mode: "all_in") == nil)
        #expect(ExtrasPricing.saveText(bundle, mode: "itemised", locale: Locale(identifier: "en_IN")) == "Save ₹99")
    }

    @Test("An add-on's cap is the order limit or what is left; sold out is zero")
    func caps() {
        #expect(EventAddOn(id: "a", name: "P", priceMinor: 1, currency: "INR", maxPerOrder: 4, remaining: 2).maxChoosable == 2)
        #expect(EventAddOn(id: "a", name: "P", priceMinor: 1, currency: "INR", maxPerOrder: 4, remaining: nil).maxChoosable == 4)
        #expect(EventAddOn(id: "a", name: "P", priceMinor: 1, currency: "INR", maxPerOrder: 4, remaining: 9, soldOut: true).maxChoosable == 0)
    }

    @MainActor
    @Test("An extras-only cart is quoted and booked; the body carries the lines and no null fields")
    func extrasOnlyBooking() async throws {
        let (model, _) = try await comedyStack()
        let addOn = try #require(model.addOns.first)
        let bundle = try #require(model.shownBundles.first)
        #expect(!model.hasCart)
        model.setQuantity(addOn, 2)
        model.setQuantity(bundle, 1)
        #expect(model.hasCart && model.ticketCount == 0)
        #expect(TicketSelectionView.reserveTitle(model) == "Reserve 2 add-ons, 1 bundle")
        await model.refreshQuote()
        #expect(model.quote.value?.fees.subtotalMinor == addOn.priceMinor * 2 + bundle.priceFromMinor)
        await model.reserve(buyer: buyer)
        #expect(model.reserved != nil)

        let body = CreateBookingBody(eventSessionId: "s", items: [], buyerName: nil, buyerEmail: nil, paymentMethod: .online,
                                     couponCode: nil, addOns: [AddOnLine(addOnId: "a", quantity: 1)], bundles: nil)
        let json = String(decoding: try JSONEncoder().encode(body), as: UTF8.self)
        #expect(json.contains(#""addOns":[{"#) && !json.contains("bundles") && !json.contains("null"))
    }

    @MainActor
    @Test("The quote is asked again when an extra changes, and the cap holds")
    func requote() async throws {
        let (model, _) = try await comedyStack()
        let addOn = try #require(model.addOns.first)
        model.setQuantity(addOn, 99)
        #expect(model.quantity(addOn) == addOn.maxChoosable)
        await model.refreshQuote()
        let first = model.quote.value?.fees.totalMinor
        model.setQuantity(addOn, 1)
        await model.refreshQuote()
        #expect(model.quote.value?.fees.totalMinor != first)
    }

    @Test("The breakdown's first line names what the subtotal covers, as on Android")
    func itemsLabel() {
        #expect(ExtrasPricing.itemsLabel(hasAddOns: false, hasBundles: false) == "Tickets")
        #expect(ExtrasPricing.itemsLabel(hasAddOns: true, hasBundles: false) == "Tickets and add-ons")
        #expect(ExtrasPricing.itemsLabel(hasAddOns: false, hasBundles: true) == "Tickets and bundles")
        #expect(ExtrasPricing.itemsLabel(hasAddOns: true, hasBundles: true) == "Tickets, add-ons and bundles")
    }

    @MainActor
    @Test("After a reload, a chosen add-on is clamped to what is left; sold out drops it; a failed load keeps it")
    func reloadClampsChoices() async throws {
        let stock = AddOnStock()
        var repo = MockBookingRepository(server: MockCommerceServer(), session: await signedInSession(), latency: .zero)
        repo.addOnsSource = { _ in try stock.next() }
        let event = try await MockCatalogRepository(latency: .zero).event(slug: "laugh-riot-standup-vijayawada")
        let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
        await model.loadExtras()
        let addOn = try #require(model.addOns.first)
        model.setQuantity(addOn, 4)

        stock.set(remaining: 2)
        await model.loadExtras()
        #expect(model.quantity(addOn) == 2)

        stock.fail = true
        await model.loadExtras()
        #expect(model.quantity(addOn) == 2, "a failed load must not clear the choice")
        #expect(!model.addOns.isEmpty)

        stock.fail = false
        stock.set(remaining: 0)
        await model.loadExtras()
        #expect(model.quantity(addOn) == 0)
        #expect(model.addOnLines.isEmpty, "a sold-out add-on the customer can't change reached the order")
    }

    @MainActor
    @Test("A quote for the previous date is never shown for the new one")
    func quoteFollowsDate() async throws {
        let repo = MockBookingRepository(server: MockCommerceServer(), session: await signedInSession(), latency: .milliseconds(300))
        let event = try await MockCatalogRepository(latency: .zero).event(slug: "laugh-riot-standup-vijayawada")
        let model = TicketSelectionViewModel(event: event, repository: repo, configuration: .mock)
        await model.loadExtras()
        let addOn = try #require(model.addOns.first)
        model.setQuantity(addOn, 1)
        let inFlight = Task { await model.refreshQuote() }
        try await Task.sleep(for: .milliseconds(50))
        model.sessionId = model.sessionId + "-other"   // add-on choices survive a date change
        await inFlight.value
        #expect(model.quote.value == nil, "the previous date's quote was shown for the new date")
    }

    @MainActor
    @Test("Not offered on a seated date; nothing for an event that offers none")
    func notOffered() async throws {
        let server = MockCommerceServer()
        let repo = MockBookingRepository(server: server, session: await signedInSession(), latency: .zero)
        let catalog = MockCatalogRepository(latency: .zero)
        let seated = TicketSelectionViewModel(event: try await catalog.event(slug: "carnatic-evening-bengaluru"), repository: repo, configuration: .mock)
        await seated.loadExtras()
        #expect(!seated.offersExtras && seated.addOns.isEmpty)
        let jazz = TicketSelectionViewModel(event: try await catalog.event(slug: "monsoon-jazz-nights-hyderabad"), repository: repo, configuration: .mock)
        await jazz.loadExtras()
        #expect(jazz.addOns.isEmpty && jazz.shownBundles.isEmpty)
    }

    @MainActor
    @Test("A paid extra is not sold for an online event (App Store 3.1.3(d)); a free one is")
    func onlineEvent() async throws {
        let event = try await MockCatalogRepository(latency: .zero).event(slug: "songwriting-masterclass-online")
        let model = TicketSelectionViewModel(event: event, repository: MockBookingRepository(server: MockCommerceServer(), session: await signedInSession(), latency: .zero), configuration: .mock)
        #expect(!model.extraSellable(priceMinor: 100))
        #expect(model.extraSellable(priceMinor: 0))
        #expect(model.cap(EventAddOn(id: "a", name: "Merch", priceMinor: 500, currency: "INR", maxPerOrder: 3)) == 0)
    }

    @Test("A booking lists its add-on and bundle lines; unknown kinds never fail it")
    func bookingLines() throws {
        let json = #"[{"kind":"TICKET","quantity":2,"ticketType":{"name":"GA"}},{"kind":"ADDON","quantity":1,"addOn":{"name":"Parking","type":"PARKING"}},{"kind":"BUNDLE","quantity":1,"bundle":{"name":"Pack"}},{"kind":"SOMETHING_NEW","quantity":1}]"#
        let lines = try JSONDecoder().decode([OrderLine].self, from: Data(json.utf8))
        var booking = try #require(try? FixtureStore().load("bookings", as: [Booking].self).first)
        booking.items = lines
        #expect(booking.addOnLines.map(\.name) == ["Parking"])
        #expect(booking.bundleLines.map(\.name) == ["Pack"])
    }
}

/// Add-on stock that a test changes between loads.
private final class AddOnStock: @unchecked Sendable {
    private let lock = NSLock()
    private var remaining = 20
    private var failing = false
    var fail: Bool {
        get { lock.withLock { failing } }
        set { lock.withLock { failing = newValue } }
    }
    func set(remaining value: Int) { lock.withLock { remaining = value } }
    func next() throws -> [EventAddOn] {
        try lock.withLock {
            if failing { throw URLError(.notConnectedToInternet) }
            let base = MockCommerceServer.mockAddOns["evt-comedy"]![0]
            return [EventAddOn(id: base.id, type: base.type, name: base.name, description: base.description,
                               priceMinor: base.priceMinor, currency: base.currency, maxPerOrder: base.maxPerOrder,
                               remaining: remaining, soldOut: remaining == 0)]
        }
    }
}
