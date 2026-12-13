import XCTest

/// Walks the main screens and keeps a screenshot of each (MOCK data, no network), so a design
/// change can be reviewed screen by screen from the test results.
final class DesignTourUITests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    private func launch(_ args: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ETGUITest"] + args
        app.launch()
        return app
    }

    private func snap(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testDesignTour() {
        let app = launch(["-ETGMockSignedIn"])
        XCTAssertTrue(app.buttons["home.hero"].waitForExistence(timeout: 20))
        snap("01-home-top")
        app.swipeUp()
        snap("02-home-middle")
        app.swipeUp()
        snap("03-home-bottom")

        app.tabBars.buttons["Explore"].tap()
        sleep(2)
        snap("04-explore")
        app.tabBars.buttons["Tickets"].tap()
        sleep(2)
        snap("05-tickets")
        app.tabBars.buttons["Account"].tap()
        sleep(2)
        snap("06-account")

        let event = launch(["-ETGMockSignedIn", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        sleep(4)
        snap("07-event-top")
        event.swipeUp()
        snap("08-event-middle")
        if event.buttons["event.getTickets"].waitForExistence(timeout: 5) {
            event.buttons["event.getTickets"].tap()
            sleep(3)
            snap("09-choose-tickets")
        }

        let cinema = launch(["-ETGMockSignedIn", "-ETGEvent", "the-long-monsoon-galaxy-cinemas-hyderabad"])
        sleep(4)
        snap("10-film-event")
        if cinema.buttons["event.getTickets"].waitForExistence(timeout: 5) {
            cinema.buttons["event.getTickets"].tap()
            sleep(3)
            snap("11-seats")
        }
    }

    /// The screens the journey tests don't photograph.
    func testDesignTourMore() {
        let signIn = launch(["-ETGTab", "profile", "-ETGSignIn"])
        sleep(4)
        snap("20-sign-in")

        let bookings = launch(["-ETGMockSignedIn", "-ETGTab", "profile", "-ETGBookings"])
        sleep(4)
        snap("21-booking-history")
        let row = bookings.buttons.matching(NSPredicate(format: "label CONTAINS 'Monsoon Jazz Nights'")).firstMatch
        if row.waitForExistence(timeout: 5) {
            row.tap()
            sleep(3)
            snap("22-booking-detail")
            bookings.swipeUp()
            snap("23-booking-detail-lower")
        }

        _ = launch(["-ETGMockSignedIn", "-ETGTab", "tickets", "-ETGTicket", "tkt-1"])
        sleep(4)
        snap("24-ticket-valid-code")

        let home = launch(["-ETGMockSignedIn"])
        XCTAssertTrue(home.buttons["home.hero"].waitForExistence(timeout: 20))
        for _ in 0..<4 where !home.buttons.matching(identifier: "See all").lastMatch.isHittable { home.swipeUp() }
        let seeAll = home.buttons.matching(identifier: "See all").allElementsBoundByIndex.last
        if let seeAll, seeAll.isHittable {
            seeAll.tap()
            sleep(3)
            snap("25-films")
            let film = home.buttons.matching(NSPredicate(format: "label CONTAINS 'Long Monsoon'")).firstMatch
            if film.waitForExistence(timeout: 5) {
                film.tap()
                sleep(3)
                snap("26-film-showtimes")
            }
        }

        let large = launch(["-ETGMockSignedIn", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        _ = large.buttons["home.hero"].waitForExistence(timeout: 20)
        snap("27-home-large-text")
        _ = signIn
    }

    /// Saved events, following, the organizer profile and the event gallery (MOCK, offline).
    func testSavedFollowingAndGallery() {
        let app = launch(["-ETGResetSession", "-ETGMockSignedIn", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        let gallery = app.descendants(matching: .any)["event.gallery"].firstMatch
        XCTAssertTrue(gallery.waitForExistence(timeout: 20))
        sleep(1)
        snap("30-event-gallery")
        gallery.swipeLeft()
        sleep(1)
        snap("31-event-gallery-second")
        gallery.tap()
        XCTAssertTrue(app.buttons["gallery.close"].waitForExistence(timeout: 5))
        sleep(1)
        snap("32-photo-viewer")
        app.buttons["gallery.close"].tap()

        let heart = app.buttons["event.save"]
        XCTAssertTrue(heart.waitForExistence(timeout: 5))
        heart.tap()
        XCTAssertTrue(app.buttons["Remove Monsoon Jazz Nights from saved events"].waitForExistence(timeout: 5))
        snap("33-event-saved")

        let follow = app.buttons["organizer.follow"]
        for _ in 0..<6 where !(follow.exists && follow.isHittable) { app.swipeUp() }
        XCTAssertTrue(follow.isHittable)
        snap("34-event-organizer")
        follow.tap()
        XCTAssertTrue(app.buttons["Following Riverside Live"].waitForExistence(timeout: 5))
        snap("35-event-organizer-following")

        app.buttons["event.organizer"].tap()
        XCTAssertTrue(app.staticTexts["organizer.about"].waitForExistence(timeout: 10))
        sleep(1)
        snap("36-organizer-profile")
        app.swipeUp()
        snap("37-organizer-events")

        app.tabBars.buttons["Account"].tap()
        XCTAssertTrue(app.buttons["profile.saved"].waitForExistence(timeout: 5))
        snap("38-account-lists")
        app.buttons["profile.saved"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Monsoon Jazz Nights'")).firstMatch.waitForExistence(timeout: 10))
        snap("39-saved-events")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["profile.following"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Riverside Live'")).firstMatch.waitForExistence(timeout: 10))
        snap("40-following")

        // A guest can save (kept on the phone) but is asked to sign in to follow.
        let guest = launch(["-ETGResetSession", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        let guestFollow = guest.buttons["organizer.follow"]
        XCTAssertTrue(guest.buttons["event.save"].waitForExistence(timeout: 20))
        for _ in 0..<6 where !(guestFollow.exists && guestFollow.isHittable) { guest.swipeUp() }
        guestFollow.tap()
        sleep(2)
        snap("41-follow-asks-to-sign-in")
    }
}

private extension XCUIElementQuery {
    var lastMatch: XCUIElement { allElementsBoundByIndex.last ?? firstMatch }
}

