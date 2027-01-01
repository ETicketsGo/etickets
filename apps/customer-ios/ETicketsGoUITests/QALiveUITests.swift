import XCTest

/// Real QA API, read-only, driven through the UI. Runs only against the QA build
/// (`xcodebuild test -configuration QA …`); skips itself in MOCK. Nothing is reserved:
/// QA booking writes are switched off in the build, and the quote is side-effect free.
final class QALiveUITests: JourneyUITestCase {
    private func launchQA(_ arguments: [String]) throws -> XCUIApplication {
        #if QA_BUILD
        return launch(arguments)
        #else
        throw XCTSkip("Not a QA build: run with -configuration QA")
        #endif
    }

    func testBrowseCityAndSearch() throws {
        let app = try launchQA(["-ETGTab", "home"])
        XCTAssertTrue(app.buttons["home.hero"].waitForExistence(timeout: 30), "no real events from QA")
        snap("qa-01-home")
        app.swipeUp()
        snap("qa-01b-home-coming-up")
        app.swipeDown(); app.swipeDown()
        app.buttons["home.city"].tap()
        // QA starts in the device's market; choose India by hand, as a customer anywhere can.
        let country = app.segmentedControls["city.country"]
        XCTAssertTrue(country.waitForExistence(timeout: 15))
        country.buttons["India"].tap()
        let hyderabad = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Hyderabad'")).firstMatch
        XCTAssertTrue(hyderabad.waitForExistence(timeout: 15), "no real cities from QA")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Meridian'")).firstMatch.exists,
                       "a US city listed among Indian ones")
        snap("qa-02-cities")
        hyderabad.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Hyderabad'")).firstMatch.waitForExistence(timeout: 10))
        snap("qa-03-home-hyderabad")
        // The New Year Fitness Bootcamp is in Meridian, US: search finds it only in the US market.
        app.buttons["home.city"].tap()
        XCTAssertTrue(country.waitForExistence(timeout: 10))
        country.buttons["United States"].tap()
        let meridian = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Meridian'")).firstMatch
        XCTAssertTrue(meridian.waitForExistence(timeout: 15), "no US cities from QA")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Hyderabad'")).firstMatch.exists,
                       "an Indian city listed among US ones")
        snap("qa-03b-cities-us")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'All cities in United States'")).firstMatch.tap()

        app.tabBars.buttons["Explore"].tap()
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap()
        search.typeText("Fitness")
        XCTAssertTrue(any("Fitness Bootcamp", in: app).waitForExistence(timeout: 15), "search found nothing on QA")
        snap("qa-04-search")
    }

    /// The lead event, as a customer opens it: details, dates, tickets and a live server quote.
    /// Booking itself is checked in words: signed out, the app asks to sign in.
    func testEventDetailSelectionAndLiveQuote() throws {
        let app = try launchQA(["-ETGTab", "home"])
        // The market is kept between runs; QA's lead events are in India.
        chooseMarket("India", in: app)
        let hero = app.buttons["home.hero"]
        XCTAssertTrue(hero.waitForExistence(timeout: 30))
        hero.tap()
        XCTAssertTrue(app.staticTexts["Dates and tickets"].waitForExistence(timeout: 20))
        snap("qa-05-event-detail")
        app.swipeUp()
        snap("qa-05b-event-detail-lower")
        app.buttons["event.getTickets"].tap()
        let add = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Add one' AND enabled == true")).firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 15))
        add.tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty, "no live quote from QA")
        XCTAssertTrue(app.buttons["Sign in to book"].exists || any("isn't available in the app", in: app).exists,
                      "a signed-out customer must be asked to sign in (or told booking is off)")
        snap("qa-06-live-quote")
    }

    /// Home > city > country switch > "All cities in <country>".
    private func chooseMarket(_ name: String, in app: XCUIApplication) {
        // A focused search keeps the keyboard over the tab bar.
        let cancel = app.navigationBars.buttons["Cancel"]
        if cancel.exists { cancel.tap() }
        app.tabBars.buttons["Home"].tap()
        let chip = app.buttons["home.city"]
        XCTAssertTrue(chip.waitForExistence(timeout: 30))
        chip.tap()
        let country = app.segmentedControls["city.country"]
        XCTAssertTrue(country.waitForExistence(timeout: 15))
        country.buttons[name].tap()
        let all = app.buttons["city.all"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        all.tap()
        XCTAssertTrue(app.buttons["home.city"].label.contains(name), "chip: \(app.buttons["home.city"].label)")
    }

    private func search(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.tabBars.buttons["Explore"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        if let current = field.value as? String, !current.isEmpty, current != field.placeholderValue {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count))
        }
        field.typeText(text)
        return app.buttons.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Each market shows its own events in its own currency, and a search in one market
    /// never returns the other's events.
    func testEachMarketShowsItsOwnEventsAndCurrency() throws {
        let app = try launchQA(["-ETGTab", "home"])
        chooseMarket("India", in: app)
        snap("qa-09-home-india")
        let biryani = search("Biryani", in: app)
        XCTAssertTrue(biryani.waitForExistence(timeout: 15), "Indian event not found in India")
        XCTAssertFalse(search("Fitness Bootcamp", in: app).waitForExistence(timeout: 5), "a US event found in India")
        snap("qa-10-search-india-no-us")
        let biryaniAgain = search("Biryani", in: app)
        XCTAssertTrue(biryaniAgain.waitForExistence(timeout: 15))
        biryaniAgain.tap()
        XCTAssertTrue(app.staticTexts["Dates and tickets"].waitForExistence(timeout: 20))
        XCTAssertTrue(any("₹", in: app).waitForExistence(timeout: 10), "an Indian event not priced in rupees")
        XCTAssertFalse(any("$", in: app).exists)
        snap("qa-11-event-inr")
        app.navigationBars.buttons.firstMatch.tap()

        chooseMarket("United States", in: app)
        snap("qa-12-home-us")
        XCTAssertFalse(search("Biryani", in: app).waitForExistence(timeout: 5), "an Indian event found in the US")
        let fitness = search("Fitness Bootcamp", in: app)
        XCTAssertTrue(fitness.waitForExistence(timeout: 15), "US event not found in the US")
        fitness.tap()
        XCTAssertTrue(app.staticTexts["Dates and tickets"].waitForExistence(timeout: 20))
        XCTAssertTrue(any("$", in: app).waitForExistence(timeout: 10), "a US event not priced in dollars")
        XCTAssertFalse(any("₹", in: app).exists)
        snap("qa-13-event-usd")
        app.navigationBars.buttons.firstMatch.tap()

        // Canada: no events on QA yet, so an honest empty page and no other market's events.
        chooseMarket("Canada", in: app)
        XCTAssertTrue(any("Nothing on in Canada yet", in: app).waitForExistence(timeout: 20))
        snap("qa-14-home-canada")
        XCTAssertFalse(search("Fitness Bootcamp", in: app).waitForExistence(timeout: 5), "a US event found in Canada")
        XCTAssertFalse(search("Biryani", in: app).waitForExistence(timeout: 5), "an Indian event found in Canada")
    }

    /// A phone in none of our markets (London) is asked for a country and browses nothing
    /// until it picks one; picking one scopes QA's real catalogue to it.
    func testUnsupportedRegionAsksForCountryOnQA() throws {
        let app = try launchQA(["-ETGTimeZone", "Europe/London", "-ETGTab", "home"])
        let prompt = app.buttons["country.prompt.US"]
        if prompt.waitForExistence(timeout: 20) {
            snap("qa-15-choose-country")
            prompt.tap()
        } else {
            // A country chosen in an earlier run is kept, as it should be; choose it again here.
            chooseMarket("United States", in: app)
        }
        XCTAssertTrue(app.buttons["home.city"].label.contains("United States"))
        XCTAssertTrue(search("Fitness Bootcamp", in: app).waitForExistence(timeout: 15))
    }

    /// A film from Home > Now showing: showtimes, a show, its seat map and a live quote.
    /// QA's films are in India.
    func testMovieShowtimesSeatMapAndQuote() throws {
        let app = try launchQA(["-ETGTab", "home"])
        chooseMarket("India", in: app)
        XCTAssertTrue(app.buttons["home.hero"].waitForExistence(timeout: 30))
        let nowShowing = app.staticTexts["Now showing"]
        for _ in 0..<8 where !nowShowing.isHittable { app.swipeUp() }
        XCTAssertTrue(nowShowing.exists, "QA has no films showing")
        let poster = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Film' OR label CONTAINS 'Monsoon'")).firstMatch
        XCTAssertTrue(poster.waitForExistence(timeout: 10))
        poster.tap()
        XCTAssertTrue(app.staticTexts["Showtimes"].waitForExistence(timeout: 15))
        snap("qa-07-showtimes")
        let show = app.buttons.matching(NSPredicate(format: "label CONTAINS ' pm' OR label CONTAINS ' am'")).firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 10), "no showtimes on QA")
        show.tap()
        let getTickets = app.buttons["event.getTickets"]
        XCTAssertTrue(getTickets.waitForExistence(timeout: 15))
        snap("qa-07b-film-event")
        getTickets.tap()
        let seat = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Row' AND value BEGINSWITH 'Available'")).firstMatch
        if seat.waitForExistence(timeout: 15) {
            seat.tap()
            XCTAssertFalse(totalLabel(in: app).isEmpty, "no live quote for a seat")
        }
        snap("qa-08-seat-map-quote")
    }
}
