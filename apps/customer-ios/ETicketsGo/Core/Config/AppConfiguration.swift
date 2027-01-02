import Foundation

/// Which backend this build talks to. Set per build configuration (Config/*.xcconfig),
/// surfaced through Info.plist, and never chosen at runtime by the user.
enum AppEnvironment: String, Sendable, CaseIterable {
    /// Bundled fixtures only. No network access at all.
    case mock
    case qa
    case prod

    var displayName: String { rawValue.uppercased() }
}

struct AppConfiguration: Sendable, Equatable {
    let environment: AppEnvironment
    /// `nil` in MOCK. Includes the global `/api` prefix (apps/api/src/main.ts).
    let apiBaseURL: URL?
    /// The build's request to allow writes. QA honours it alone; PROD only together with
    /// `prodLaunchApproved`. See `permits(_:)`.
    let allowsMutations: Bool
    /// QA only: the identities allowed to write (sign in, sign up, and anything after).
    /// Exact email addresses or E.164 phone numbers. No patterns: a wildcard could admit
    /// accounts nobody approved.
    var qaTestAccounts: [String] = []
    /// Whether this build may create holds, start payments or release holds (new bookings; refunds
    /// of existing bookings follow `refundRequestsPermitted` instead). Off for QA and
    /// PROD until separately approved: QA booking data must not be mutated from the app.
    /// MOCK simulates the whole journey against an in-memory server.
    var allowsBookingWrites = false
    /// PROD only, and off until the release is approved: the second, independent switch every
    /// production write needs besides `allowsMutations` (sign-in, sign-up, account deletion,
    /// and - with their own switches - bookings and checkout). Any identity may then sign in.
    var prodLaunchApproved = false

    var bookingWritesPermitted: Bool {
        switch environment {
        case .mock: true
        case .qa: allowsBookingWrites
        case .prod: allowsBookingWrites && permits(.post)
        }
    }
    /// Whether a customer may ask for a refund of a booking they already have (or cancel a free
    /// one). Any write this build allows: turning new bookings off never takes away a refund
    /// the organizer's policy still offers. QA also needs an approved identity (APIClient).
    var refundRequestsPermitted: Bool {
        switch environment {
        case .mock: true
        case .qa, .prod: permits(.post)
        }
    }
    /// Whether a provider-hosted checkout page may be opened from the app. Off for QA and PROD
    /// until real QA checkout is certified; MOCK uses the simulated provider.
    var allowsNativeCheckout = false
    /// The customer website for this environment; payment-return links come from it.
    var webHost: String?
    /// The app's own URL scheme (Info.plist CFBundleURLTypes).
    var appURLScheme: String?
    /// PUSH_ENABLED: whether this build may ask for notification permission and register for
    /// remote notifications. NO in every committed configuration until the Apple Developer team
    /// has an APNs key and the App ID has the Push Notifications capability (README).
    var pushEnabled = false

    var nativeCheckoutPermitted: Bool { environment == .mock || (environment != .mock && allowsNativeCheckout && bookingWritesPermitted) }

    /// Reads are always allowed. QA writes when the build opted in. PROD writes only when BOTH
    /// `allowsMutations` and `prodLaunchApproved` are set, so one mistaken xcconfig value
    /// cannot create a real account, session or booking.
    func permits(_ method: HTTPMethod) -> Bool {
        if method.isSafe { return true }
        switch environment {
        case .qa: return allowsMutations
        case .prod: return allowsMutations && prodLaunchApproved
        case .mock: return false
        }
    }

    /// Whether this identity may write. MOCK writes nothing real, so anyone may; QA requires
    /// the identity to be on the approved list; PROD admits everyone once the launch is
    /// approved, and nobody before.
    func isApprovedTestAccount(_ identity: String) -> Bool {
        switch environment {
        case .mock: return true
        case .prod: return permits(.post)
        case .qa:
            let id = Self.normalised(identity)
            guard !id.isEmpty else { return false }
            return qaTestAccounts.contains { entry in
                let approved = Self.normalised(entry)
                return !approved.isEmpty && !approved.contains("*") && approved == id
            }
        }
    }

    /// Reads the values Config/Info.plist carries from the xcconfig. Anything missing or
    /// unrecognised falls back to MOCK — the one environment that cannot touch a server.
    static func load(from info: [String: Any]) -> AppConfiguration {
        let environment = (info["ETGEnvironment"] as? String)
            .flatMap { AppEnvironment(rawValue: $0.lowercased()) } ?? .mock
        let scheme = ((info["CFBundleURLTypes"] as? [[String: Any]])?.first?["CFBundleURLSchemes"] as? [String])?.first
        let push = (info["ETGPushEnabled"] as? String)?.uppercased() == "YES"
        guard environment != .mock else {
            var mock = AppConfiguration.mock
            mock.appURLScheme = scheme
            mock.pushEnabled = push
            return mock
        }

        let urlString = (info["ETGAPIBaseURL"] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
        guard let url = URL(string: urlString), url.scheme == "https", url.host != nil else {
            return .mock
        }
        let allows = (info["ETGAllowMutations"] as? String)?.uppercased() == "YES"
        let accounts = (info["ETGQATestAccounts"] as? String ?? "")
            .split(whereSeparator: { $0 == " " || $0 == "," })
            .map(String.init)
        return AppConfiguration(
            environment: environment, apiBaseURL: url, allowsMutations: allows,
            qaTestAccounts: environment == .qa ? accounts : [],
            allowsBookingWrites: (info["ETGAllowBookingWrites"] as? String)?.uppercased() == "YES",
            prodLaunchApproved: environment == .prod && (info["ETGProdLaunchApproved"] as? String)?.uppercased() == "YES",
            allowsNativeCheckout: (info["ETGNativeCheckout"] as? String)?.uppercased() == "YES",
            webHost: (info["ETGWebHost"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            appURLScheme: scheme,
            pushEnabled: push)
    }

    static func load(from bundle: Bundle = .main) -> AppConfiguration {
        load(from: bundle.infoDictionary ?? [:])
    }

    static let mock = AppConfiguration(environment: .mock, apiBaseURL: nil, allowsMutations: false)

    /// Lower-cased, and phone formatting removed so "+91 98765 43210" matches "+919876543210".
    private static func normalised(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespaces).lowercased()
        guard trimmed.first == "+" || trimmed.first?.isNumber == true else { return trimmed }
        return trimmed.filter { $0 == "+" || $0 == "*" || $0.isNumber }
    }
}
