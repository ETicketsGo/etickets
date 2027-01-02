import XCTest

/// App Store screenshots of the MOCK build's sample content, without the MOCK badge
/// (`-ETGStoreScreenshots`). Run on an iPhone Pro Max simulator (6.9", 1320×2868) with the status
/// bar overridden (9:41, full signal and battery). Attachments are named store-NN-*.
final class StoreScreenshotsUITests: JourneyUITestCase {
    private func shoot(_ arguments: [String]) -> XCUIApplication {
        launch(["-ETGMockSignedIn", "-ETGStoreScreenshots"] + arguments)
    }

    func testAppStoreScreenshots() {
        var app = shoot(["-ETGTab", "home"])
        waitFor(app.buttons["home.hero"], timeout: 20, in: app)
        sleep(2)
        snap("store-01-home")

        app = shoot(["-ETGTab", "home", "-ETGEvent", "monsoon-jazz-nights-hyderabad"])
        waitFor(app.buttons["event.getTickets"], in: app)
        sleep(3)
        snap("store-02-event")

        app.buttons["event.getTickets"].tap()
        let lawn = app.buttons["Add one Lawn"]
        waitFor(lawn, in: app)
        lawn.tap(); lawn.tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        sleep(1)
        snap("store-03-choose-tickets")

        app = shoot(["-ETGTab", "movies", "-ETGEvent", "the-long-monsoon-galaxy-cinemas-hyderabad"])
        let getTickets = app.buttons["event.getTickets"]
        waitFor(getTickets, in: app)
        getTickets.tap()
        let seat = app.buttons["Row C, seat 5"]
        waitFor(seat, in: app)
        seat.tap(); app.buttons["Row C, seat 6"].tap()
        sleep(1)
        snap("store-04-seats")

        app = shoot(["-ETGTab", "tickets", "-ETGTicket", "tkt-1"])
        waitFor(app.images.matching(NSPredicate(format: "label BEGINSWITH %@", "Entry code")).firstMatch, in: app)
        sleep(1)
        snap("store-05-ticket")

        app = shoot(["-ETGTab", "explore"])
        sleep(3)
        snap("store-06-explore")
    }
}
