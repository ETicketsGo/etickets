import Foundation
import Testing
@testable import ETicketsGo

/// A Razorpay Checkout that does what each test scripts, and records what it was asked to open.
@MainActor
private final class ScriptedRazorpay: RazorpayCheckoutPresenting {
    enum Script {
        /// The buyer pays; the simulated server receives the capture webhook (or not).
        case pay(webhook: Bool, tamperSignature: Bool = false)
        case dismiss
        case fail(String?)
        /// The hold lapses while Checkout is open, then the buyer pays and Razorpay captures it.
        case payAfterHoldLapsed
    }

    let server: MockCommerceServer
    var scripts: [Script]
    private(set) var requests: [RazorpayCheckoutRequest] = []
    /// When set, `present` waits for `release()` before answering (duplicate-tap test).
    var holdOpen = false
    private var held: CheckedContinuation<Void, Never>?

    init(server: MockCommerceServer, _ scripts: [Script]) {
        self.server = server
        self.scripts = scripts
    }

    func release() { held?.resume(); held = nil }

    func present(_ request: RazorpayCheckoutRequest) async -> RazorpayCheckoutResult {
        requests.append(request)
        if holdOpen { await withCheckedContinuation { held = $0 } }
        let script = scripts.isEmpty ? .dismiss : scripts.removeFirst()
        let paymentId = "pay_test_\(requests.count)"
        let signed = RazorpayPaymentProof(orderId: request.orderId, paymentId: paymentId,
                                          signature: MockCommerceServer.mockSignature(orderId: request.orderId, paymentId: paymentId))
        switch script {
        case let .pay(webhook, tamper):
            if webhook { await server.razorpayCaptured(orderId: request.orderId, paymentId: paymentId) }
            return .paid(tamper ? RazorpayPaymentProof(orderId: request.orderId, paymentId: paymentId, signature: "forged") : signed)
        case .dismiss:
            return .dismissed
        case let .fail(reason):
            return .failed(reason: reason)
        case .payAfterHoldLapsed:
            let bookingId = String(request.orderId.split(separator: "_").dropFirst(2).joined(separator: "_"))
            await server.simulateHoldLapse(bookingId: bookingId)
            await server.razorpayCaptured(orderId: request.orderId, paymentId: paymentId)
            return .paid(signed)
        }
    }
}

/// Counts the calls that matter for "one order, one verify".
private struct CountingRepository: BookingRepository {
    let base: any BookingRepository
    let counter = CallCounter()
    func cities() async throws -> [City] { try await base.cities() }
    func seatMap(sessionId: String, section: String?) async throws -> SeatMap { try await base.seatMap(sessionId: sessionId, section: section) }
    func quote(_ body: QuoteBody) async throws -> Quote { try await base.quote(body) }
    func createBooking(_ body: CreateBookingBody, idempotencyKey: String) async throws -> CreatedBooking { try await base.createBooking(body, idempotencyKey: idempotencyKey) }
    func startPayment(bookingId: String) async throws -> PaymentStart {
        await counter.add("pay")
        return try await base.startPayment(bookingId: bookingId)
    }
    func verifyRazorpay(bookingId: String, proof: RazorpayPaymentProof) async throws -> RazorpayVerification {
        await counter.add("verify")
        return try await base.verifyRazorpay(bookingId: bookingId, proof: proof)
    }
    func booking(id: String) async throws -> Booking { try await base.booking(id: id) }
    func cancel(bookingId: String) async throws { try await base.cancel(bookingId: bookingId) }
}

actor CallCounter {
    private var counts: [String: Int] = [:]
    func add(_ key: String) { counts[key, default: 0] += 1 }
    func count(_ key: String) -> Int { counts[key] ?? 0 }
}

private let buyer = AuthenticatedUser(id: "usr-demo", email: "demo.customer@example.com", fullName: "Demo Customer", roles: ["CUSTOMER"], organizationId: nil)

/// An INR booking on a simulated server with Razorpay configured, as the API with RAZORPAY_KEY_ID.
@MainActor
private func inrReservation(holdSeconds: TimeInterval = 600) async throws -> (CountingRepository, MockCommerceServer, CreatedBooking) {
    let server = MockCommerceServer(holdDuration: holdSeconds, confirmationDelay: .milliseconds(20), razorpayConfigured: true)
    let repo = CountingRepository(base: MockBookingRepository(server: server, session: await signedInSession(), latency: .zero))
    let event = try await MockCatalogRepository(latency: .zero).event(slug: "laugh-riot-standup-vijayawada")
    let session = try #require(event.sessions.first), type = try #require(session.ticketTypes.first)
    #expect(type.currency == "INR")
    let created = try await repo.createBooking(
        CreateBookingBody(eventSessionId: session.id, items: [BookingItem(ticketTypeId: type.id, quantity: 1)],
                          buyerName: buyer.fullName, buyerEmail: buyer.email ?? "", paymentMethod: .online, couponCode: nil),
        idempotencyKey: UUID().uuidString)
    return (repo, server, created)
}

@MainActor
private func checkout(_ created: CreatedBooking, _ repo: any BookingRepository, _ presenter: (any RazorpayCheckoutPresenting)?,
                      environment: AppEnvironment = .mock, nativeCheckout: Bool = true) -> CheckoutViewModel {
    let model = CheckoutViewModel(created: created, repository: repo, environment: environment, nativeCheckout: nativeCheckout, razorpay: presenter)
    model.successPollSchedule = Array(repeating: 0.02, count: 15)
    model.cancelPollSchedule = [0.01, 0.01]
    return model
}

private func order(timeout: Int? = 540, key: String = "rzp_test_abc") -> PaymentStart {
    PaymentStart(providerRef: "order_1", clientActionUrl: "order_1", status: "REQUIRES_PAYMENT", provider: "razorpay",
                 razorpay: .init(keyId: key, orderId: "order_1", amountMinor: 71298, currency: "INR", name: "ETicketsGo",
                                 description: "Laugh Riot", prefill: .init(name: "Demo Customer", email: "demo@example.com", contact: "+919876543210"),
                                 timeoutSeconds: timeout))
}

@Suite("Razorpay Checkout (INR)", .serialized)
@MainActor
struct RazorpayCheckoutTests {
    // MARK: Handoff mapping

    @Test("A Razorpay start maps to native Checkout, built only from the server's order")
    func handoffMapping() throws {
        guard case let .razorpay(request) = PaymentHandoff.from(order(), bookingId: "b", environment: .qa) else {
            Issue.record("not native checkout"); return
        }
        #expect(request.keyId == "rzp_test_abc" && request.orderId == "order_1")
        #expect(request.amountMinor == 71298 && request.currency == "INR")
        #expect(request.prefillEmail == "demo@example.com" && request.prefillContact == "+919876543210")
        #expect(request.timeoutSeconds == 540)
    }

    @Test("Switched off, incomplete or provider-only answers never open Checkout; Stripe still opens its page")
    func handoffRefusals() {
        guard case .unsupported = PaymentHandoff.from(order(), bookingId: "b", environment: .prod, nativeCheckout: false) else {
            Issue.record("opened with native checkout off"); return
        }
        guard case .unsupported = PaymentHandoff.from(order(key: " "), bookingId: "b", environment: .qa) else {
            Issue.record("opened with no key"); return
        }
        let bare = PaymentStart(providerRef: "order_1", clientActionUrl: "order_1", status: "REQUIRES_PAYMENT", provider: "razorpay", razorpay: nil)
        guard case .unsupported = PaymentHandoff.from(bare, bookingId: "b", environment: .qa) else {
            Issue.record("order id treated as a URL"); return
        }
        let stripe = PaymentStart(providerRef: "cs_1", clientActionUrl: "https://checkout.stripe.com/c/pay/cs_1", status: "REQUIRES_PAYMENT", provider: "stripe", razorpay: nil)
        #expect(PaymentHandoff.from(stripe, bookingId: "b", environment: .qa) == .hostedPage(URL(string: "https://checkout.stripe.com/c/pay/cs_1")!))
    }

    @Test("The server's /pay answer decodes, including timeoutSeconds; an older API without it still decodes")
    func decodesPayload() throws {
        let json = """
        {"providerRef":"order_Q1","clientActionUrl":"order_Q1","status":"REQUIRES_PAYMENT","provider":"razorpay",
         "razorpay":{"keyId":"rzp_test_k","orderId":"order_Q1","amountMinor":71298,"currency":"INR","name":"ETicketsGo",
         "description":"Booking ABC","prefill":{"name":"A","email":"a@b.co"},"callbackUrl":"https://qa.eticketsgo.com/x",
         "upiEnabled":true,"timeoutSeconds":512,"holdExpiresAt":"2026-12-12T10:00:00.000Z"}}
        """
        let start = try JSONDecoder.etg.decode(PaymentStart.self, from: Data(json.utf8))
        #expect(start.razorpay?.timeoutSeconds == 512 && start.razorpay?.prefill?.contact == nil)
        let older = #"{"providerRef":"o","clientActionUrl":"o","status":"REQUIRES_PAYMENT","razorpay":{"keyId":"k","orderId":"o","amountMinor":1,"currency":"INR"}}"#
        #expect(try JSONDecoder.etg.decode(PaymentStart.self, from: Data(older.utf8)).razorpay?.timeoutSeconds == nil)
    }

    // MARK: Options passed to the SDK

    @Test("The hold-expiry timeout from the server is passed to the SDK; none when the server sends none")
    func timeoutOption() throws {
        guard case let .razorpay(request) = PaymentHandoff.from(order(timeout: 540), bookingId: "b", environment: .qa) else { Issue.record("x"); return }
        let options = request.sdkOptions
        #expect(options["timeout"] as? Int == 540)
        #expect(options["order_id"] as? String == "order_1" && options["key"] as? String == "rzp_test_abc")
        #expect(options["amount"] as? Int == 71298 && options["currency"] as? String == "INR")
        #expect((options["prefill"] as? [String: String])?["contact"] == "+919876543210")
        for timeout in [nil, 0, -5] as [Int?] {
            guard case let .razorpay(r) = PaymentHandoff.from(order(timeout: timeout), bookingId: "b", environment: .qa) else { Issue.record("y"); return }
            #expect(r.sdkOptions["timeout"] == nil)
        }
    }

    @Test("The simulated server sends Checkout a timeout of the hold left less 30 s, and refuses under 60 s")
    func serverTimeout() async throws {
        let (repo, server, created) = try await inrReservation(holdSeconds: 600)
        let start = try await repo.startPayment(bookingId: created.id)
        let timeout = try #require(start.razorpay?.timeoutSeconds)
        #expect((565...570).contains(timeout))
        #expect(start.provider == "razorpay")

        let (shortRepo, _, short) = try await inrReservation(holdSeconds: 80)
        await #expect(throws: APIError.self) { _ = try await shortRepo.startPayment(bookingId: short.id) }
        _ = server
    }

    // MARK: Journeys

    @Test("Success: signature to verify, then the poll — CONFIRMED only when the server says so")
    func successVerifyPoll() async throws {
        let (repo, server, created) = try await inrReservation()
        let presenter = ScriptedRazorpay(server: server, [.pay(webhook: true)])
        let model = checkout(created, repo, presenter)
        await model.pay()
        guard case .confirmed = model.phase else { Issue.record("not confirmed: \(model.phase)"); return }
        #expect(await repo.counter.count("verify") == 1)
        #expect(await server.razorpayVerified == [created.id])
        #expect(await server.issuedTickets.filter { $0.bookingId == created.id }.count == 1)
        #expect(presenter.requests.count == 1)
    }

    @Test("Client success is not confirmation: no webhook, no confirmation")
    func clientSuccessIsNotConfirmation() async throws {
        let (repo, server, created) = try await inrReservation()
        let model = checkout(created, repo, ScriptedRazorpay(server: server, [.pay(webhook: false)]))
        await model.pay()
        #expect(model.phase == .stillPending)
        #expect(await server.razorpayVerified == [created.id])   // the signature was fine…
        #expect(try await server.booking(id: created.id).status == "PENDING_PAYMENT")   // …and that confirms nothing
        #expect(await server.issuedTickets.filter { $0.bookingId == created.id }.isEmpty)
    }

    @Test("A verify the server rejects is not a failed payment: the webhook still decides")
    func rejectedVerify() async throws {
        let (repo, server, created) = try await inrReservation()
        let model = checkout(created, repo, ScriptedRazorpay(server: server, [.pay(webhook: true, tamperSignature: true)]))
        await model.pay()
        #expect(await server.razorpayVerified.isEmpty)
        guard case .confirmed = model.phase else { Issue.record("webhook ignored: \(model.phase)"); return }
    }

    @Test("Closing Checkout: short check, then 'not completed'; paying again reuses the same order")
    func dismissed() async throws {
        let (repo, server, created) = try await inrReservation()
        let presenter = ScriptedRazorpay(server: server, [.dismiss, .pay(webhook: true)])
        let model = checkout(created, repo, presenter)
        await model.pay()
        #expect(model.phase == .paymentNotCompleted)
        #expect(model.error == nil)
        #expect(await repo.counter.count("verify") == 0)
        await model.pay()
        guard case .confirmed = model.phase else { Issue.record("retry failed: \(model.phase)"); return }
        #expect(presenter.requests.map(\.orderId).count == 2)
        #expect(Set(presenter.requests.map(\.orderId)).count == 1)
        #expect(await server.razorpayOrdersCreated == 1)
    }

    @Test("A Checkout error shows the provider's reason (never 'undefined') and ends in 'not completed'")
    func failed() async throws {
        let (repo, server, created) = try await inrReservation()
        let model = checkout(created, repo, ScriptedRazorpay(server: server, [.fail("Payment declined by bank")]))
        await model.pay()
        #expect(model.phase == .paymentNotCompleted)
        #expect(model.error?.contains("Payment declined by bank") == true)

        let (repo2, server2, created2) = try await inrReservation()
        let undefined = checkout(created2, repo2, ScriptedRazorpay(server: server2, [.fail(RazorpayCheckoutResult.buyerFacingReason("undefined"))]))
        await undefined.pay()
        #expect(undefined.phase == .paymentNotCompleted && undefined.error == nil)
    }

    @Test("SDK error codes: 2 is the buyer closing; 0 (network) is uncertain; others are failures with a cleaned-up reason")
    func sdkErrorMapping() {
        #expect(RazorpayCheckoutResult.fromSDKError(code: 2, description: "Payment cancelled by user") == .dismissed)
        #expect(RazorpayCheckoutResult.fromSDKError(code: 0, description: "Network error") == .uncertain)
        #expect(RazorpayCheckoutResult.fromSDKError(code: 1, description: #"{"error":{"description":"Card declined"}}"#) == .failed(reason: "Card declined"))
        #expect(RazorpayCheckoutResult.fromSDKError(code: 5, description: #"{"error":{"description":"undefined"}}"#) == .failed(reason: nil))
        #expect(RazorpayCheckoutResult.fromSDKError(code: 3, description: "  null ") == .failed(reason: nil))
    }

    @Test("SDK success data maps to a proof; a success with no signature is not one")
    func successData() {
        let full: [AnyHashable: Any] = ["razorpay_order_id": "order_1", "razorpay_payment_id": "pay_1", "razorpay_signature": "sig"]
        #expect(RazorpayPaymentProof(response: full) == RazorpayPaymentProof(orderId: "order_1", paymentId: "pay_1", signature: "sig"))
        #expect(RazorpayPaymentProof(response: ["razorpay_order_id": "order_1", "razorpay_signature": "sig"], fallbackPaymentId: "pay_2")?.paymentId == "pay_2")
        #expect(RazorpayPaymentProof(response: ["razorpay_order_id": "order_1", "razorpay_payment_id": "pay_1"]) == nil)
        #expect(RazorpayPaymentProof(response: nil, fallbackPaymentId: "pay_1") == nil)
    }

    @Test("Duplicate taps: one /pay, one Checkout, one order")
    func duplicateTaps() async throws {
        let (repo, server, created) = try await inrReservation()
        let presenter = ScriptedRazorpay(server: server, [.pay(webhook: true), .pay(webhook: true)])
        presenter.holdOpen = true
        let model = checkout(created, repo, presenter)
        let first = Task { await model.pay() }
        let second = Task { await model.pay() }             // refused: a payment is already starting
        while presenter.requests.isEmpty { await Task.yield() }
        await model.pay()                                   // a third tap while Checkout is open
        presenter.release()
        await first.value
        await second.value
        guard case .confirmed = model.phase else { Issue.record("not confirmed: \(model.phase)"); return }
        #expect(await repo.counter.count("pay") == 1)
        #expect(presenter.requests.count == 1)
        #expect(await server.razorpayOrdersCreated == 1)
        #expect(await repo.counter.count("verify") == 1)
    }

    @Test("Late payment: the hold lapsed before the capture — no tickets, never 'nothing was charged', then the server's account")
    func latePayment() async throws {
        let (repo, server, created) = try await inrReservation()
        let model = checkout(created, repo, ScriptedRazorpay(server: server, [.payAfterHoldLapsed]))
        await model.pay()
        #expect(model.phase == .expired)
        #expect(model.providerReportedPayment)   // the view says "Checking your payment", not "Nothing was charged"
        try await Task.sleep(for: .milliseconds(150))
        await model.refresh()
        let late = try #require(model.latePayment)
        #expect(late.stage == .received)
        #expect(late.title == "We received your payment")
        #expect(late.message.contains("no tickets were issued") && late.message.contains("refunding the full amount"))
        #expect(await server.issuedTickets.filter { $0.bookingId == created.id }.isEmpty)
    }

    @Test("latePayment from the booking view decodes, with its refund reference")
    func latePaymentDecodes() throws {
        let json = """
        {"id":"b1","eventId":"e","eventSessionId":"s","reference":null,"buyerName":"A","buyerEmail":"a@b.co","status":"EXPIRED",
         "currency":"INR","subtotalMinor":60000,"bookingFeeMinor":0,"paymentFeeMinor":0,"discountMinor":0,"customerFeeMinor":11298,
         "totalMinor":71298,"holdExpiresAt":"2026-11-25T14:51:00.000Z","confirmedAt":null,"cancelledAt":null,
         "createdAt":"2026-11-25T14:41:00.000Z","event":{"title":"T","slug":"t"},"eventSession":{"startsAt":"2026-11-30T14:00:00.000Z"},
         "latePayment":{"stage":"REFUND_INITIATED","amountMinor":71298,"currency":"INR","refundId":"rfnd_1","refundInitiatedAt":"2026-11-25T15:00:00.000Z","refundProcessedAt":null}}
        """
        let booking = try JSONDecoder.etg.decode(Booking.self, from: Data(json.utf8))
        #expect(booking.latePayment?.stage == .refundInitiated)
        #expect(booking.latePayment?.message.contains("Refund reference: rfnd_1") == true)
    }

    // MARK: Safety switches

    @Test("No presenter in this build, or native checkout off: Checkout is never opened")
    func gates() async throws {
        let (repo, server, created) = try await inrReservation()
        let none = checkout(created, repo, nil)
        await none.pay()
        guard case .unsupported = none.phase else { Issue.record("opened without a presenter"); return }

        let presenter = ScriptedRazorpay(server: server, [.pay(webhook: true)])
        let off = checkout(created, repo, presenter, environment: .qa, nativeCheckout: false)
        await off.pay()
        guard case .unsupported = off.phase else { Issue.record("opened with native checkout off"); return }
        #expect(presenter.requests.isEmpty)

        let prod = AppConfiguration.load(from: ["ETGEnvironment": "prod", "ETGAPIBaseURL": "https://api.eticketsgo.com/api",
                                                "ETGNativeCheckout": "NO", "ETGAllowBookingWrites": "NO", "ETGAllowMutations": "NO"])
        #expect(!prod.nativeCheckoutPermitted && !prod.bookingWritesPermitted)
    }

    @Test("Verify goes to the server's route with its field names, and is refused before sending when writes are off")
    func verifyEndpoint() async throws {
        let proof = RazorpayPaymentProof(orderId: "order_1", paymentId: "pay_1", signature: "sig_1")
        let qa = AppConfiguration(environment: .qa, apiBaseURL: URL(string: "https://api-qa.eticketsgo.com/api")!, allowsMutations: true)
        let endpoint = CustomerAPI.verifyRazorpay(bookingId: "bkg_1", proof: proof)
        #expect(endpoint.method == .post && endpoint.path == "/bookings/bkg_1/payments/razorpay/verify" && endpoint.requiresAuth)
        let body = try JSONSerialization.jsonObject(with: try #require(endpoint.body)) as? [String: String]
        #expect(body == ["razorpay_order_id": "order_1", "razorpay_payment_id": "pay_1", "razorpay_signature": "sig_1"])

        let transport = StubTransport()
        let repo = RemoteBookingRepository(client: APIClient(configuration: qa, transport: transport, tokens: FixedToken()))
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.verifyRazorpay(bookingId: "b", proof: proof) }
        #expect(transport.requests.isEmpty)
    }

    @Test("Keys and signatures never appear when these values are printed")
    func redaction() throws {
        let proof = RazorpayPaymentProof(orderId: "order_1", paymentId: "pay_1", signature: "SECRET_SIGNATURE")
        guard case let .razorpay(request) = PaymentHandoff.from(order(key: "rzp_live_SECRETKEY"), bookingId: "b", environment: .qa) else { Issue.record("x"); return }
        for text in [String(describing: proof), String(reflecting: proof), "\(RazorpayCheckoutResult.paid(proof))",
                     String(describing: request), String(reflecting: request), "\(PaymentHandoff.razorpay(request))",
                     "\(CheckoutViewModel.Phase.awaitingProvider(.razorpay(request)))", String(reflecting: order(key: "rzp_live_SECRETKEY").razorpay!)] {
            #expect(!text.contains("SECRET"), "\(text)")
        }
        var dumped = ""
        dump(proof, to: &dumped)
        dump(request, to: &dumped)
        #expect(!dumped.contains("SECRET"))
    }
}
