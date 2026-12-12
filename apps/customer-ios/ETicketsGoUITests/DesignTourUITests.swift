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
}
