import XCTest

/// INR checkout through the simulated Razorpay Checkout (MOCK). The simulated server routes an
/// INR booking to Razorpay as the API does when Razorpay is configured; the app opens Checkout
/// with the server's order, sends the signed response to the (simulated) verify endpoint, and
/// shows "You're going!" only once GET /bookings/:id says CONFIRMED.
final class RazorpayJourneyUITests: JourneyUITestCase {
    private func reserveOne(_ app: XCUIApplication) {
        app.buttons["event.getTickets"].tap()
        let add = app.buttons["Add one General admission"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        XCTAssertFalse(totalLabel(in: app).isEmpty)
        app.buttons["booking.reserve"].tap()
        XCTAssertTrue(app.staticTexts["Tickets held for you"].waitForExistence(timeout: 10))
    }

    func testINRPaymentThroughRazorpayCheckout() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(app)
        app.buttons["checkout.pay"].tap()
        XCTAssertTrue(app.staticTexts["Razorpay Checkout (simulated)"].waitForExistence(timeout: 10))
        // The server's hold-based timeout reached Checkout.
        XCTAssertTrue(any("Closes in", in: app).exists)
        snap("30-razorpay-checkout")
        app.buttons["provider.approve"].tap()
        XCTAssertTrue(app.staticTexts["You're going!"].waitForExistence(timeout: 20))
        snap("31-razorpay-confirmed")
    }

    func testClosingRazorpayCheckoutIsNotPayment() {
        let app = launch(["-ETGMockSignedIn", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(app)
        app.buttons["checkout.pay"].tap()
        let close = app.buttons["provider.close"]
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        close.tap()
        XCTAssertTrue(app.staticTexts["Payment not completed"].waitForExistence(timeout: 20))
        XCTAssertFalse(app.staticTexts["You're going!"].exists)
        snap("32-razorpay-closed")
    }

    /// An API without Razorpay keys answers INR with the hosted (mock) page, as before.
    func testHostedPageWhenRazorpayIsNotConfigured() {
        let app = launch(["-ETGMockSignedIn", "-ETGMockRazorpayOff", "-ETGTab", "home", "-ETGEvent", "laugh-riot-standup-vijayawada"])
        reserveOne(app)
        app.buttons["checkout.pay"].tap()
        XCTAssertTrue(app.staticTexts["Test payment provider"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Razorpay Checkout (simulated)"].exists)
        app.buttons["provider.approve"].tap()
        XCTAssertTrue(app.staticTexts["You're going!"].waitForExistence(timeout: 20))
    }
}
