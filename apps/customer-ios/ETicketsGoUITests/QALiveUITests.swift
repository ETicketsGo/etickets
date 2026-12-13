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
        let hyderabad = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Hyderabad'")).firstMatch
        XCTAssertTrue(hyderabad.waitForExistence(timeout: 15), "no real cities from QA")
        snap("qa-02-cities")
        hyderabad.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Hyderabad'")).firstMatch.waitForExistence(timeout: 10))
        snap("qa-03-home-hyderabad")
        app.buttons["home.city"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'All cities'")).firstMatch.tap()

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

    /// A film from Home > Now showing: showtimes, a show, its seat map and a live quote.
    func testMovieShowtimesSeatMapAndQuote() throws {
        let app = try launchQA(["-ETGTab", "home"])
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
