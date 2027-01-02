import SwiftUI
import UIKit

/// MOCK ONLY. Stands in for the Razorpay SDK: presented over the app the way the SDK presents
/// itself, with the three things a buyer can do — approve, have the payment declined, or close
/// Checkout. It honours the server's `timeoutSeconds` by closing itself, as the SDK does.
///
/// Approving plays Razorpay's part: the simulated server receives the capture webhook a moment
/// later, and Checkout hands back a signed response for the app to send to the (simulated) verify
/// endpoint. The app still finds out about the booking only by polling.
@MainActor
final class SimulatedRazorpayPresenter: RazorpayCheckoutPresenting {
    private let server: MockCommerceServer
    private var pending: CheckedContinuation<RazorpayCheckoutResult, Never>?

    init(server: MockCommerceServer) { self.server = server }

    func present(_ request: RazorpayCheckoutRequest) async -> RazorpayCheckoutResult {
        guard pending == nil else { return .failed(reason: "A payment is already open.") }
        guard let top = PaymentPresentationAnchor.topViewController() else {
            return .failed(reason: "The payment screen couldn't be opened. Please try again.")
        }
        let deadline = request.timeoutSeconds.map { Date.now.addingTimeInterval(TimeInterval($0)) }
        let view = SimulatedRazorpayView(request: request, deadline: deadline) { [weak self] choice in
            self?.choose(choice, request: request)
        }
        let controller = UIHostingController(rootView: view)
        controller.modalPresentationStyle = .pageSheet
        controller.isModalInPresentation = true   // closed only through its own buttons, like the SDK
        let result = await withCheckedContinuation { continuation in
            pending = continuation
            top.present(controller, animated: true)
        }
        if controller.presentingViewController != nil {
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in controller.dismiss(animated: true) { done.resume() } }
        }
        return result
    }

    private func choose(_ choice: SimulatedRazorpayView.Choice, request: RazorpayCheckoutRequest) {
        guard let pending else { return }
        self.pending = nil
        switch choice {
        case .approve:
            let paymentId = "pay_mock" + String(UUID().uuidString.prefix(8))
            let server = server
            Task { await server.razorpayCaptured(orderId: request.orderId, paymentId: paymentId) }
            pending.resume(returning: .paid(RazorpayPaymentProof(
                orderId: request.orderId, paymentId: paymentId,
                signature: MockCommerceServer.mockSignature(orderId: request.orderId, paymentId: paymentId))))
        case .decline:
            pending.resume(returning: .failed(reason: "Your bank declined this test payment."))
        case .close, .timedOut:
            pending.resume(returning: .dismissed)
        }
    }
}

struct SimulatedRazorpayView: View {
    enum Choice { case approve, decline, close, timedOut }

    let request: RazorpayCheckoutRequest
    let deadline: Date?
    let onChoice: (Choice) -> Void
    @State private var finished = false

    var body: some View {
        NavigationStack {
            VStack(spacing: ETGSpace.xl) {
                SimulationBanner()
                VStack(spacing: ETGSpace.sm) {
                    Image(systemName: "indianrupeesign.circle").font(.system(size: 44, weight: .light)).foregroundStyle(ETGColor.goldText)
                    Text("Razorpay Checkout (simulated)").font(ETGFont.title).foregroundStyle(ETGColor.ink)
                        .multilineTextAlignment(.center)
                    Text("UPI · Cards · Netbanking").font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    Text("Amount: \(Formatters.money(minor: request.amountMinor, currency: request.currency))")
                        .font(ETGFont.headline).foregroundStyle(ETGColor.inkSecondary)
                    if let deadline {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            let left = max(0, deadline.timeIntervalSince(context.date))
                            Text("Closes in \(HoldCountdown.format(left))")
                                .font(ETGFont.caption.monospacedDigit()).foregroundStyle(ETGColor.inkSecondary)
                                .onChange(of: left == 0) { _, ended in if ended { finish(.timedOut) } }
                        }
                        .accessibilityIdentifier("provider.timeout")
                    }
                }
                Spacer()
                Button("Approve test payment") { finish(.approve) }
                    .buttonStyle(.etgPrimary).accessibilityIdentifier("provider.approve")
                Button("Decline") { finish(.decline) }
                    .buttonStyle(.etgSecondary).accessibilityIdentifier("provider.decline")
            }
            .padding(ETGSpace.gutter)
            .etgScreenBackground()
            .navigationTitle("Secure checkout (simulated)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { finish(.close) }.accessibilityIdentifier("provider.close")
                }
            }
        }
    }

    private func finish(_ choice: Choice) {
        guard !finished else { return }
        finished = true
        onChoice(choice)
    }
}
