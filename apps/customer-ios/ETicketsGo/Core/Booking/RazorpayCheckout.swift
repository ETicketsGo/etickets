import Foundation
import UIKit

// Razorpay Standard Checkout, behind a seam (mirrors apps/customer-mobile
// src/services/razorpay-checkout.ts).
//
// Razorpay takes the payment on the device: its SDK draws the UPI, card, netbanking and wallet
// screens and hands UPI to the buyer's UPI app. The server has already created the ORDER, so
// nothing passed here can change what is charged. What comes back on success is a signature the
// SERVER checks (POST /bookings/:id/payments/razorpay/verify); even then the booking is confirmed
// only by Razorpay's signed webhook, which the app learns of by polling GET /bookings/:id.
//
// Nothing in this file logs. The key id, the order and the signature never reach a log line:
// the types below redact themselves when printed.

/// What the app hands to Checkout, built only from the server's `razorpay` block.
struct RazorpayCheckoutRequest: Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let keyId: String
    let orderId: String
    let amountMinor: Int
    let currency: String
    let name: String
    let summary: String?
    let prefillName: String?
    let prefillEmail: String?
    let prefillContact: String?
    /// From the server only (hold left less a safety margin). Checkout closes itself after this
    /// many seconds, before the seats are released. nil from an older API: no timeout, as Android.
    let timeoutSeconds: Int?

    /// The brand gold, so the Razorpay sheet doesn't look like another company's page.
    static let themeColor = "#B8893B"

    init?(_ order: PaymentStart.Razorpay) {
        let key = order.keyId.trimmingCharacters(in: .whitespaces)
        let orderId = order.orderId.trimmingCharacters(in: .whitespaces)
        guard !key.isEmpty, !orderId.isEmpty, order.amountMinor > 0, !order.currency.isEmpty else { return nil }
        keyId = key
        self.orderId = orderId
        amountMinor = order.amountMinor
        currency = order.currency
        name = order.name.flatMap { $0.isEmpty ? nil : $0 } ?? "ETicketsGo"
        summary = order.description.flatMap { $0.isEmpty ? nil : $0 }
        prefillName = order.prefill?.name.flatMap { $0.isEmpty ? nil : $0 }
        prefillEmail = order.prefill?.email.flatMap { $0.isEmpty ? nil : $0 }
        prefillContact = order.prefill?.contact.flatMap { $0.isEmpty ? nil : $0 }
        timeoutSeconds = order.timeoutSeconds.flatMap { $0 > 0 ? $0 : nil }
    }

    /// The SDK's options dictionary (razorpay.com/docs … ios-integration/standard, "Checkout
    /// Options"). `key` is required by the SDK on top of `initWithKey`.
    var sdkOptions: [String: Any] {
        var options: [String: Any] = [
            "key": keyId,
            "order_id": orderId,
            "amount": amountMinor,
            "currency": currency,
            "name": name,
            "theme": ["color": Self.themeColor],
        ]
        if let summary { options["description"] = summary }
        var prefill: [String: String] = [:]
        if let prefillName { prefill["name"] = prefillName }
        if let prefillEmail { prefill["email"] = prefillEmail }
        if let prefillContact { prefill["contact"] = prefillContact }
        if !prefill.isEmpty { options["prefill"] = prefill }
        // Closes Checkout before the hold lapses. Razorpay doesn't promise it stops a UPI request
        // already in the buyer's UPI app; the server keeps the seats while an attempt is in flight
        // and restores or refunds a payment that lands later (apps/api payments/recovery).
        if let timeoutSeconds { options["timeout"] = timeoutSeconds }
        return options
    }

    var description: String { "RazorpayCheckoutRequest(order: \(orderId), \(amountMinor) \(currency), timeout: \(timeoutSeconds.map(String.init) ?? "none"))" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["order": orderId, "amountMinor": amountMinor, "currency": currency]) }
}

/// Razorpay's success response. Proves nothing until the server verifies it.
struct RazorpayPaymentProof: Equatable, Sendable, Encodable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let orderId: String
    let paymentId: String
    let signature: String

    /// The server's `razorpayVerifySchema` field names.
    private enum CodingKeys: String, CodingKey {
        case orderId = "razorpay_order_id"
        case paymentId = "razorpay_payment_id"
        case signature = "razorpay_signature"
    }

    /// From the SDK's `andData` dictionary. A success without all three fields can't be verified;
    /// the caller then treats it like a dismissal and lets the server's status decide.
    init?(response: [AnyHashable: Any]?, fallbackPaymentId: String? = nil) {
        func text(_ key: String) -> String? {
            (response?[key] as? String).flatMap { $0.isEmpty ? nil : $0 }
        }
        guard let order = text("razorpay_order_id"),
              let payment = text("razorpay_payment_id") ?? fallbackPaymentId.flatMap({ $0.isEmpty ? nil : $0 }),
              let signature = text("razorpay_signature") else { return nil }
        self.init(orderId: order, paymentId: payment, signature: signature)
    }

    init(orderId: String, paymentId: String, signature: String) {
        self.orderId = orderId
        self.paymentId = paymentId
        self.signature = signature
    }

    var description: String { "RazorpayPaymentProof(order: \(orderId), payment: \(paymentId), signature: <redacted>)" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["order": orderId, "payment": paymentId]) }
}

/// What happened on the device. None of these says the booking is paid.
enum RazorpayCheckoutResult: Equatable, Sendable {
    /// The buyer finished Razorpay's steps and the SDK returned a signed response.
    case paid(RazorpayPaymentProof)
    /// The buyer closed Checkout, or Checkout's timeout closed it.
    case dismissed
    /// Razorpay reported a failure (declined). `reason` is safe to show, or nil.
    case failed(reason: String?)
    /// The outcome isn't knowable on the phone: success without a signed response, or the SDK's
    /// network error (code 0), which can follow a capture. The server's status decides; the
    /// buyer is never invited to pay again on this basis.
    case uncertain

    /// The SDK's failure codes (iOS docs): 0 network error, 1 initialisation failure, 2 cancelled
    /// by the user. Anything else is treated as a failure; the server's status decides either way.
    static func fromSDKError(code: Int, description: String?) -> RazorpayCheckoutResult {
        if code == 2 { return .dismissed }
        if code == 0 { return .uncertain }
        return .failed(reason: buyerFacingReason(description))
    }

    /// The SDK sometimes sends its whole error envelope as JSON, and closing sends the literal
    /// "undefined" (seen on Android twice); neither is ever shown to a buyer.
    static func buyerFacingReason(_ text: String?) -> String? {
        guard var reason = text else { return nil }
        if let data = reason.data(using: .utf8),
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let inner = (object["error"] as? [String: Any])?["description"] ?? object["description"]
            reason = inner as? String ?? ""
        }
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || ["undefined", "null"].contains(trimmed.lowercased()) { return nil }
        return String(trimmed.prefix(200))
    }
}

/// Opens Razorpay Checkout and reports what the buyer did. The real implementation wraps the
/// official SDK (RazorpaySDKPresenter); MOCK builds and tests use simulated ones.
@MainActor
protocol RazorpayCheckoutPresenting: AnyObject {
    func present(_ request: RazorpayCheckoutRequest) async -> RazorpayCheckoutResult
}

/// A transparent full-screen controller presented over whatever is on screen, so a UIKit SDK has
/// a plain controller to present on — not a SwiftUI navigation stack it would push into.
@MainActor
enum PaymentPresentationAnchor {
    static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let ordered = scenes.filter { $0.activationState == .foregroundActive } + scenes.filter { $0.activationState != .foregroundActive }
        let windows = ordered.flatMap(\.windows)
        var top = (windows.first(where: \.isKeyWindow) ?? windows.first)?.rootViewController
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }

    /// Presents a clear host controller and returns it once it is on screen.
    static func presentHost() async -> UIViewController? {
        guard let top = topViewController() else { return nil }
        let host = UIViewController()
        host.view.backgroundColor = .clear
        host.modalPresentationStyle = .overFullScreen
        host.modalTransitionStyle = .crossDissolve
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            top.present(host, animated: false) { done.resume() }
        }
        return host
    }

    static func dismissHost(_ host: UIViewController?) async {
        guard let host, host.presentingViewController != nil else { return }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            host.dismiss(animated: true) { done.resume() }
        }
    }
}
