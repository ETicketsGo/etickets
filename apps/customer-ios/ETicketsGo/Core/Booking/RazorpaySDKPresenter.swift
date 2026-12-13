#if canImport(Razorpay)
@preconcurrency import Razorpay
import UIKit

/// The official Razorpay iOS SDK (github.com/razorpay/razorpay-pod, Swift Package, product
/// `RazorpayCheckout`). Used by QA and PROD builds only, and only when the server answered POST
/// /bookings/:id/pay with a Razorpay order AND this build's native-checkout switch is on.
///
/// It reports what the buyer did and nothing more. It never logs: not the key id, the order, the
/// payment id or the signature.
@MainActor
final class RazorpaySDKPresenter: NSObject, RazorpayCheckoutPresenting {
    private var checkout: RazorpayCheckout?
    private var host: UIViewController?
    private var pending: CheckedContinuation<RazorpayCheckoutResult, Never>?
    /// Set from the first line of `present`, before any await, so a concurrent second call is
    /// refused even while the host controller is still being presented.
    private var isPresenting = false

    func present(_ request: RazorpayCheckoutRequest) async -> RazorpayCheckoutResult {
        // One Checkout at a time: a second request while one is open is refused, not stacked.
        guard pending == nil, !isPresenting else { return .failed(reason: "A payment is already open.") }
        isPresenting = true
        defer { isPresenting = false }
        guard let host = await PaymentPresentationAnchor.presentHost() else {
            return .failed(reason: "The payment screen couldn't be opened. Please try again.")
        }
        self.host = host
        // A fresh instance per attempt, so no state from an earlier order carries over.
        let checkout = RazorpayCheckout.initWithKey(request.keyId, andDelegateWithData: self)
        self.checkout = checkout
        let result = await withCheckedContinuation { continuation in
            pending = continuation
            checkout.open(request.sdkOptions, displayController: host)
        }
        self.checkout = nil
        await PaymentPresentationAnchor.dismissHost(self.host)
        self.host = nil
        return result
    }

    fileprivate func finish(_ result: RazorpayCheckoutResult) {
        guard let pending else { return }   // a late or duplicate callback is ignored
        self.pending = nil
        pending.resume(returning: result)
    }
}

extension RazorpaySDKPresenter: RazorpayPaymentCompletionProtocolWithData {
    nonisolated func onPaymentSuccess(_ payment_id: String, andData response: [AnyHashable: Any]?) {
        // Only the three strings cross to the main actor; the dictionary itself is not Sendable.
        let proof = RazorpayPaymentProof(response: response, fallbackPaymentId: payment_id)
        Task { @MainActor in
            // Success with no signature can't be verified; the webhook may still confirm it, which
            // is why the checkout re-reads the booking either way.
            self.finish(proof.map(RazorpayCheckoutResult.paid) ?? .uncertain)
        }
    }

    nonisolated func onPaymentError(_ code: Int32, description str: String, andData response: [AnyHashable: Any]?) {
        let result = RazorpayCheckoutResult.fromSDKError(code: Int(code), description: str)
        Task { @MainActor in self.finish(result) }
    }
}
#endif
