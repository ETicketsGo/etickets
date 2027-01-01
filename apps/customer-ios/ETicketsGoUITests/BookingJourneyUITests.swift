import XCTest

/// Drives the app in the simulator through the customer journeys and keeps a screenshot of
/// each step (attachments in the .xcresult). MOCK build unless the class says otherwise.
@MainActor
class JourneyUITestCase: XCTestCase {
    override func setUp() async throws { continueAfterFailure = false }

    func launch(_ arguments: [String], reset: Bool = true) -> XCUIApplication {
        // A phone in India unless the test says otherwise: the demo catalogue is Indian, and the
        // market comes from the time zone (CityStore), not from the Mac running the simulator.
        let zone = arguments.contains("-ETGTimeZone") ? [] : ["-ETGTimeZone", "Asia/Kolkata"]
        let app = XCUIApplication()
        app.launchArguments = (reset ? ["-ETGResetSession"] : []) + zone + arguments
        app.launch()
        return app
    }

    /// Waits for `element`; on a timeout keeps a screenshot and the accessibility tree, so a
    /// failure says what was on screen instead of only "XCTAssertTrue failed".
    @discardableResult
    func waitFor(_ element: XCUIElement, timeout: TimeInterval = 10, in app: XCUIApplication,
                 file: StaticString = #filePath, line: UInt = #line) -> Bool {
        if element.waitForExistence(timeout: timeout) { return true }
        snap("timeout-\(line)")
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = "tree-\(line)"
        tree.lifetime = .keepAlways
        add(tree)
        XCTFail("Timed out after \(timeout)s waiting for \(element)", file: file, line: line)
        return false
    }

    func snap(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func any(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Pull-to-refresh: a press-and-drag from the top of the content, which a plain swipe does
    /// not reliably trigger.
    func pullToRefresh(_ app: XCUIApplication) {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        start.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)))
    }

    func scrollTo(_ element: XCUIElement, in app: XCUIApplication, maxSwipes: Int = 6) {
        for _ in 0..<maxSwipes where !element.isHittable { app.swipeUp() }
    }

    /// Scrolls until `element` is visible above a bottom bar. Content can scroll under a bar (as
    /// everywhere in iOS); XCUITest still calls it hittable there, and a tap would land on the bar.
    func scrollClear(_ element: XCUIElement, of bar: XCUIElement, in app: XCUIApplication, maxSwipes: Int = 8) {
        for _ in 0..<maxSwipes {
            if element.exists, element.isHittable, !bar.exists || element.frame.maxY < bar.frame.minY - 8 { return }
            app.swipeUp(velocity: .slow)
        }
    }

    /// The "Total" row of the server's breakdown, e.g. "Total, ₹1,703.80".
    func totalLabel(in app: XCUIApplication) -> String {
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Total,")).firstMatch
        return row.waitForExistence(timeout: 10) ? row.label : ""
    }
}

final class BookingJourneyUITests: JourneyUITestCase {
    func testGeneralAdmissionPurchaseEndToEnd() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        XCTAssertTrue(app.staticTexts["Monsoon Jazz Nights"].waitForExistence(timeout: 10))
        snap("01-event-detail")
        app.buttons["event.getTickets"].tap()

        waitFor(app.staticTexts["Date and time"], in: app)
        let add = app.buttons["Add one Lawn"]
        add.tap()
        let one = totalLabel(in: app)
        XCTAssertFalse(one.isEmpty, "no server quote shown")
        add.tap()
        let expectation = expectation(for: NSPredicate(format: "label != %@", one),
                                      evaluatedWith: app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Total,")).firstMatch)
        wait(for: [expectation], timeout: 10)
        snap("02-selection-two-tickets-quoted")
        XCTAssertNotEqual(totalLabel(in: app), one, "quantity change didn't re-quote")

        app.buttons["booking.reserve"].tap()
        XCTAssertTrue(app.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
        XCTAssertTrue(any("Simulated checkout", in: app).exists)
        snap("03-checkout-hold")

        app.buttons["checkout.pay"].tap()
        XCTAssertTrue(app.buttons["provider.approve"].waitForExistence(timeout: 10))
        snap("04-simulated-provider")
        app.buttons["provider.approve"].tap()
        XCTAssertTrue(any("Confirming your payment", in: app).waitForExistence(timeout: 5))
        snap("05-confirming")
        XCTAssertTrue(app.staticTexts["You're going!"].waitForExistence(timeout: 20))
        snap("06-confirmed")

        app.buttons["checkout.viewTickets"].tap()
        XCTAssertTrue(app.navigationBars["My Tickets"].waitForExistence(timeout: 10))
        // The tab bar hidden while choosing tickets is back once the purchase is done.
        XCTAssertTrue(app.tabBars.buttons["Home"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["Home"].isHittable)
        snap("07-tickets-after-purchase")
    }

    func testReservedSeatingSelection() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "movies", "-ETGEvent", "the-long-monsoon-galaxy-cinemas-hyderabad"])
        let getTickets = app.buttons["event.getTickets"]
        waitFor(getTickets, in: app)
        getTickets.tap()
        let available = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Row' AND value BEGINSWITH 'Available'"))
        XCTAssertTrue(available.firstMatch.waitForExistence(timeout: 10))
        // Named seats: a query over "available" seats can lag one update behind a tap.
        app.buttons["Row C, seat 5"].tap()
        app.buttons["Row C, seat 6"].tap()
        let reserve = app.buttons["booking.reserve"]
        XCTAssertTrue(reserve.waitForExistence(timeout: 5))
        XCTAssertTrue(NSPredicate(format: "label == 'Reserve 2 tickets'").evaluate(with: reserve) || reserve.label == "Reserve 2 tickets")
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        snap("08-seat-map-two-selected")
        app.buttons["booking.reserve"].tap()
        XCTAssertTrue(app.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
        snap("09-seats-held")
    }

    func testHoldExpiresAndCannotBePaid() {
        let app = launch(["-ETGMockSignedIn", "-ETGMockHoldSeconds", "6", "-ETGTab", "home", "-ETGEvent", "deccan-street-food-festival-hyderabad"])
        let getTickets = app.buttons["event.getTickets"]
        waitFor(getTickets, in: app)
        getTickets.tap()
        // A free event confirms immediately, so pick a paid one instead.
        app.terminate()

        let paid = launch(["-ETGMockSignedIn", "-ETGMockHoldSeconds", "6", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        paid.buttons["event.getTickets"].tap()
        let add = paid.buttons["Add one General admission"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        XCTAssertFalse(totalLabel(in: paid).isEmpty)
        paid.buttons["booking.reserve"].tap()
        XCTAssertTrue(paid.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
        snap("10-hold-counting-down")
        XCTAssertTrue(paid.staticTexts["Your hold has ended"].waitForExistence(timeout: 20))
        XCTAssertFalse(paid.buttons["checkout.pay"].exists)
        snap("11-hold-expired")
    }

    func testReleaseHold() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        app.buttons["event.getTickets"].tap()
        app.buttons["Add one General admission"].tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        app.buttons["booking.reserve"].tap()
        XCTAssertTrue(app.buttons["Release tickets"].waitForExistence(timeout: 10))
        app.buttons["Release tickets"].tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label == %@", "Release tickets")).allElementsBoundByIndex.first { $0.isHittable && $0.frame.minY < 700 }
        (confirm ?? app.buttons["Release tickets"].firstMatch).tap()
        XCTAssertTrue(app.staticTexts["Tickets released"].waitForExistence(timeout: 10))
        snap("12-hold-released")
    }

    func testSignedOutCustomerIsAskedToSignInBeforeBooking() {
        let app = launch(["-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        app.buttons["event.getTickets"].tap()
        app.buttons["Add one Lawn"].tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty)       // quotes work signed out (public)
        XCTAssertTrue(app.buttons["Sign in to book"].exists)
        snap("13-signed-out-quote")
    }

    /// Choosing tickets is a purchase step with its own bottom bar: the tab bar is hidden there
    /// only, and comes back on Back.
    func testTabBarHiddenOnlyWhileChoosingTickets() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        let getTickets = app.buttons["event.getTickets"]
        waitFor(getTickets, in: app)
        XCTAssertTrue(app.tabBars.buttons["Home"].isHittable, "no tab bar on the event page")
        getTickets.tap()
        waitFor(app.staticTexts["Date and time"], in: app)
        XCTAssertFalse(app.tabBars.buttons["Home"].exists && app.tabBars.buttons["Home"].isHittable,
                       "tab bar shown while choosing tickets")
        XCTAssertTrue(app.buttons["booking.reserve"].isHittable)
        app.navigationBars.buttons.firstMatch.tap()
        waitFor(getTickets, in: app)
        XCTAssertTrue(app.tabBars.buttons["Home"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["Home"].isHittable, "tab bar did not come back")
    }
}

final class CheckoutRecoveryUITests: JourneyUITestCase {
    /// Reserve one comedy ticket in MOCK; leaves the checkout screen showing.
    private func reserveOne(_ app: XCUIApplication) {
        app.buttons["event.getTickets"].tap()
        let add = app.buttons["Add one General admission"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        app.buttons["booking.reserve"].tap()
        XCTAssertTrue(app.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
    }

    func testDeclinedPaymentThenRetry() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(app)
        app.buttons["checkout.pay"].tap()
        XCTAssertTrue(app.buttons["provider.decline"].waitForExistence(timeout: 10))
        app.buttons["provider.decline"].tap()
        XCTAssertTrue(app.staticTexts["Payment not completed"].waitForExistence(timeout: 20))
        snap("22-payment-not-completed")
        app.buttons["checkout.retryPay"].tap()
        XCTAssertTrue(app.buttons["provider.approve"].waitForExistence(timeout: 10))
        app.buttons["provider.approve"].tap()
        XCTAssertTrue(app.staticTexts["You're going!"].waitForExistence(timeout: 20))
        snap("23-retry-confirmed")
    }

    func testResumeAfterAppTermination() {
        let first = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(first)
        first.terminate()                                   // the app is killed mid-checkout

        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home"], reset: false)
        let banner = app.buttons["recovery.banner"]
        XCTAssertTrue(banner.waitForExistence(timeout: 15), "no way back to the interrupted checkout")
        XCTAssertTrue(any("Finish your booking", in: app).exists)
        snap("24-resume-banner-after-relaunch")
        banner.tap()
        XCTAssertTrue(app.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
        app.buttons["checkout.pay"].tap()
        app.buttons["provider.approve"].tap()
        XCTAssertTrue(app.staticTexts["You're going!"].waitForExistence(timeout: 20))
        snap("25-resumed-and-confirmed")
    }

    func testPaymentReturnLinkIsNotProofOfPayment() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(app)
        app.buttons["Close"].tap()
        // Closing with tickets still held leaves a way back.
        XCTAssertTrue(app.buttons["recovery.banner"].waitForExistence(timeout: 10))
        // The app is closed, then opened by a "success" return link for a booking nobody paid for.
        app.terminate()
        let returned = launch(["-ETGMockSignedIn", "-ETGTab", "home",
                               "-ETGOpenURL", "etgnative-mock://checkout/return?booking=bkg-mock-1"], reset: false)
        XCTAssertTrue(returned.staticTexts["Payment not completed"].waitForExistence(timeout: 20))
        XCTAssertFalse(returned.staticTexts["You're going!"].exists)
        snap("26-return-link-not-proof")
    }
}

final class ProductStateUITests: JourneyUITestCase {
    func testRequestRefundOnce() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "profile", "-ETGBookings"])
        let booking = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Monsoon Jazz Nights'")).firstMatch
        XCTAssertTrue(booking.waitForExistence(timeout: 10))
        booking.tap()
        let request = app.buttons["refund.request"]
        scrollTo(request, in: app)
        XCTAssertTrue(request.waitForExistence(timeout: 10))
        request.tap()
        // A multi-line TextField is a text view on iOS 17 and a text field on iOS 26.
        let reason = app.descendants(matching: .any).matching(identifier: "refund.reason").firstMatch
        XCTAssertTrue(reason.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["refund.submit"].isEnabled, "a reason is required")
        reason.tap()
        // Type only once the field has focus: iOS 17 takes a moment to focus a text view.
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: reason)
        if XCTWaiter().wait(for: [focused], timeout: 3) != .completed { reason.tap() }
        reason.typeText("Cannot attend any more")
        snap("18-refund-request")
        app.buttons["refund.submit"].tap()
        XCTAssertTrue(any("Requested, waiting for the organizer", in: app).waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["refund.request"].exists, "no second request while one is open")
        snap("19-refund-requested")
    }

    func testEditProfileRenamesTheAccount() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "profile"])
        let edit = app.buttons["profile.edit"]
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        let name = app.textFields["editProfile.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["editProfile.save"].isEnabled, "nothing changed yet")
        name.tap()
        let current = (name.value as? String) ?? ""
        name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count + 2) + "Renamed Customer")
        snap("16-edit-profile")
        app.buttons["editProfile.save"].tap()
        XCTAssertTrue(app.staticTexts["Renamed Customer"].waitForExistence(timeout: 10))
        snap("17-profile-renamed")
    }

    func testCityChoiceScopesHome() {
        let app = launch(["-ETGTab", "home"])
        let chip = app.buttons["home.city"]
        XCTAssertTrue(chip.waitForExistence(timeout: 10))
        chip.tap()
        XCTAssertTrue(app.staticTexts["Choose a city"].waitForExistence(timeout: 5))
        snap("14-city-picker")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Bengaluru'")).firstMatch.tap()
        XCTAssertTrue(any("Carnatic Evening", in: app).waitForExistence(timeout: 10))
        XCTAssertFalse(any("Monsoon Jazz Nights", in: app).exists)
        snap("15-home-bengaluru")
        chip.tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'All cities'")).firstMatch.tap()
    }

    /// One country's cities at a time; switching country is the customer's choice wherever
    /// they are, rescopes Home, and survives a restart.
    func testCountrySwitchShowsOneCountryAtATime() {
        var app = launch(["-ETGTab", "home"])
        let chip = app.buttons["home.city"]
        XCTAssertTrue(waitFor(chip, in: app))
        XCTAssertTrue(waitFor(any("Monsoon Jazz Nights", in: app), in: app), "the demo server starts in India")
        chip.tap()
        let country = app.segmentedControls["city.country"]
        XCTAssertTrue(waitFor(country, in: app))
        XCTAssertTrue(waitFor(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Hyderabad'")).firstMatch, in: app))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Boise'")).firstMatch.exists,
                       "a US city listed among Indian ones")
        snap("18-cities-india")

        country.buttons["United States"].tap()
        let boise = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Boise'")).firstMatch
        XCTAssertTrue(waitFor(boise, in: app))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Hyderabad'")).firstMatch.exists,
                       "an Indian city listed among US ones")
        XCTAssertTrue(app.buttons["city.all"].label.hasPrefix("All cities in United States"))
        snap("19-cities-us")
        boise.tap()
        XCTAssertTrue(waitFor(any("Nothing on in Boise yet", in: app), in: app))
        XCTAssertFalse(any("Monsoon Jazz Nights", in: app).exists, "Indian events shown in a US city")
        snap("20-home-boise")

        // The choice survives a restart.
        app.terminate()
        app = launch(["-ETGTab", "home"], reset: false)
        XCTAssertTrue(waitFor(any("Nothing on in Boise yet", in: app), in: app))
        XCTAssertTrue(app.buttons["home.city"].label.contains("Boise"))

        // Back to India from the empty state.
        app.buttons["home.changeCity"].tap()
        let picker = app.segmentedControls["city.country"]
        XCTAssertTrue(waitFor(picker, in: app))
        picker.buttons["India"].tap()
        XCTAssertTrue(waitFor(app.buttons["city.all"], in: app))
        XCTAssertTrue(app.buttons["city.all"].label.hasPrefix("All cities in India"))
        app.buttons["city.all"].tap()
        XCTAssertTrue(waitFor(any("Monsoon Jazz Nights", in: app), in: app))
        XCTAssertTrue(app.buttons["home.city"].label.contains("India"))
    }

    /// A phone whose time zone is in none of our markets (here London) is asked for a country
    /// on Home, Explore and Movies, never shown a guessed one; the choice is kept.
    func testUnsupportedRegionAsksForCountry() {
        var app = launch(["-ETGTimeZone", "Europe/London", "-ETGTab", "home"])
        XCTAssertTrue(waitFor(any("Choose your country", in: app), in: app))
        XCTAssertTrue(app.buttons["home.city"].label.contains("Choose your country"))
        XCTAssertFalse(any("Monsoon Jazz Nights", in: app).exists, "a guessed market's events")
        snap("21-choose-country")

        // The city sheet asks for the country before any city.
        app.buttons["home.city"].tap()
        XCTAssertTrue(waitFor(app.staticTexts["city.chooseCountry"], in: app))
        XCTAssertFalse(app.buttons["city.all"].exists)
        app.buttons["Close"].tap()

        app.buttons["country.prompt.CA"].tap()
        XCTAssertTrue(waitFor(any("Nothing on in Canada yet", in: app), in: app))
        XCTAssertTrue(app.buttons["home.city"].label.contains("Canada"))
        snap("22-home-canada")

        // Kept across a restart.
        app.terminate()
        app = launch(["-ETGTimeZone", "Europe/London", "-ETGTab", "home"], reset: false)
        XCTAssertTrue(waitFor(any("Nothing on in Canada yet", in: app), in: app))
    }

    func testErrorThenRetry() {
        let app = launch(["-ETGMockFailFirst", "-ETGTab", "home"])
        XCTAssertTrue(app.staticTexts["Couldn't load this"].waitForExistence(timeout: 10))
        snap("16-error-state")
        app.buttons["Try again"].tap()
        XCTAssertTrue(app.staticTexts["Now showing"].waitForExistence(timeout: 10))
    }

    func testRefundedAndUsedTicketsShowNoCode() {
        let refunded = launch(["-ETGMockSignedIn", "-ETGTab", "tickets", "-ETGTicket", "tkt-6"])
        XCTAssertTrue(any("was refunded", in: refunded).waitForExistence(timeout: 10))
        XCTAssertFalse(refunded.images.matching(NSPredicate(format: "label BEGINSWITH 'Entry code'")).firstMatch.exists)
        snap("17-refunded-ticket")
        refunded.terminate()
        let used = launch(["-ETGMockSignedIn", "-ETGTab", "tickets", "-ETGTicket", "tkt-4"])
        XCTAssertTrue(any("Already used for entry", in: used).waitForExistence(timeout: 10))
        snap("18-used-ticket")
    }

    func testOfflineShowsSavedTickets() {
        let app = launch(["-ETGMockSignedIn", "-ETGMockOfflineAfterFirstLoad", "-ETGTab", "tickets"])
        XCTAssertTrue(app.staticTexts["Upcoming"].waitForExistence(timeout: 10))
        pullToRefresh(app)                                   // refresh — the "network" is now gone
        XCTAssertTrue(any("You're offline", in: app).waitForExistence(timeout: 10))
        XCTAssertTrue(any("Monsoon Jazz Nights", in: app).exists)
        snap("19-offline-saved-tickets")
    }

    func testLargeTextBooking() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad",
                          "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"])
        XCTAssertTrue(app.buttons["event.getTickets"].waitForExistence(timeout: 10))
        snap("20-large-text-event")
        app.buttons["event.getTickets"].tap()
        let add = app.buttons["Add one Lawn"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        scrollTo(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Total,")).firstMatch, in: app)
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        snap("21-large-text-summary")
    }

    /// The largest accessibility size: the event page's new facts and the steppers are still
    /// reachable and tappable (rows become columns instead of squeezing).
    func testLargestTextEventAndSteppers() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad",
                          "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        XCTAssertTrue(app.buttons["event.getTickets"].waitForExistence(timeout: 10))
        XCTAssertTrue(any("Age limit: 16+", in: app).exists)
        snap("22-largest-text-event")
        let terms = app.descendants(matching: .any)["event.terms"]
        scrollTo(terms, in: app, maxSwipes: 12)
        XCTAssertTrue(terms.exists)
        app.buttons["event.getTickets"].tap()
        let add = app.buttons["Add one Lawn"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        scrollTo(add, in: app)
        XCTAssertTrue(add.isHittable)
        add.tap()
        snap("23-largest-text-selection")
    }

    /// App Store rules: an online event's paid tier can't be bought in the app; its free tier can.
    func testOnlineEventPaidTicketsNotSoldInApp() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "songwriting-masterclass-online"])
        XCTAssertTrue(app.descendants(matching: .any)["event.onlineNotSold"].waitForExistence(timeout: 10))
        XCTAssertTrue(any("Sample event", in: app).exists)
        XCTAssertFalse(any("999", in: app).exists, "a price for a tier the app can't sell")
        snap("24-online-event")
        app.buttons["event.getTickets"].tap()
        let paid = app.buttons["Add one Full class"]
        XCTAssertTrue(paid.waitForExistence(timeout: 10))
        XCTAssertFalse(paid.isEnabled)
        XCTAssertTrue(app.buttons["Add one Opening talk"].isEnabled)
        XCTAssertFalse(any("website", in: app).exists)
        snap("25-online-selection")
    }

    /// Add-ons and bundles: chosen next to the tickets, priced by the server's quote, held and
    /// paid with the order. Extras alone (no ticket) make a valid cart, as on the website.
    func testAddOnsAndBundlesPurchase() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        let getTickets = app.buttons["event.getTickets"]
        waitFor(getTickets, in: app)
        getTickets.tap()

        let reserve = app.buttons["booking.reserve"]
        waitFor(reserve, in: app)
        XCTAssertFalse(reserve.isEnabled, "reserve enabled with an empty cart")

        let parking = app.buttons["Add one Parking pass"]
        scrollClear(parking, of: reserve, in: app)
        waitFor(parking, in: app)
        XCTAssertTrue(app.descendants(matching: .any)["booking.addOns"].exists)
        parking.tap()
        let one = totalLabel(in: app)
        XCTAssertFalse(one.isEmpty, "no server quote for an extras-only cart")
        XCTAssertEqual(reserve.label, "Reserve 1 add-on")

        let bundle = app.buttons["Add one Date night for two"]
        scrollClear(bundle, of: reserve, in: app)
        bundle.tap()
        let requoted = expectation(for: NSPredicate(format: "label != %@", one),
                                   evaluatedWith: app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Total,")).firstMatch)
        wait(for: [requoted], timeout: 10)
        XCTAssertEqual(reserve.label, "Reserve 1 add-on, 1 bundle")
        XCTAssertTrue(any("Tickets, add-ons and bundles", in: app).exists, "the subtotal is labelled as tickets only")
        snap("27-extras-selected")

        scrollTo(reserve, in: app)
        reserve.tap()
        waitFor(app.staticTexts["Tickets held for you"], in: app)
        snap("28-extras-held")
        app.buttons["checkout.pay"].tap()
        waitFor(app.buttons["provider.approve"], in: app)
        app.buttons["provider.approve"].tap()
        waitFor(app.staticTexts["You're going!"], timeout: 20, in: app)
        snap("29-extras-confirmed")
    }

    /// The receipt row is listed and opens the server's document. Quick Look draws the document
    /// out of process, and querying the UI tree under it times out, so the test stops at the
    /// tap. ReceiptTests covers the fetch, the private file and its removal.
    func testReceiptListedOnBooking() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "profile", "-ETGBookings"])
        let booking = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Monsoon Jazz Nights'")).firstMatch
        XCTAssertTrue(booking.waitForExistence(timeout: 10))
        booking.tap()
        let receipt = app.buttons["receipt.row"]
        XCTAssertTrue(receipt.waitForExistence(timeout: 10))
        scrollTo(receipt, in: app)
        XCTAssertTrue(receipt.label.contains("Tax invoice"))
        XCTAssertTrue(receipt.isEnabled)
        snap("26-receipt-row")
    }
}
