import Foundation

/// Agreement to be TEXTED about one's own bookings (`sms:transactional`), as the website asks
/// for it (apps/customer-web/components/sms-consent-text.tsx, phone-sign-in.tsx and
/// account/notification-settings). Separate from the terms and from any marketing. It is never
/// inferred: a phone number is a way to reach somebody, not a request to be messaged.
///
/// Where it is recorded (apps/api):
/// - sign-up by mobile: `POST /auth/phone/verify` with `smsConsent: true, country: "US"`
///   (auth.controller.ts `phoneVerifySchema`), applied only when the code created the account;
/// - afterwards: `PUT /me/marketing-consent` with `channel: "sms:transactional"`
///   (marketing-consent.controller.ts), which needs a verified number to grant.
/// The server texts a US or Canadian number only with a current grant for that exact number
/// (notifications/policy/sms-consent.ts); India never asks.
enum SmsConsent {
    /// The A2P 10DLC campaign's registered disclosure, WORD FOR WORD. Carriers compare what a
    /// person agreed to with what the campaign says they agreed to, so it is kept in English and
    /// identical to the website's; do not edit it here alone.
    static let disclosure = "Send me transactional text messages from ETicketsGo about my bookings, tickets, event updates, cancellations, refunds, and account or service notifications. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is not a condition of purchase."

    /// The market whose disclosure is shown. The settings switch and sign-up both send it, so
    /// the record names SMS/US — the version registered for these words.
    static let disclosureCountry = "US"

    /// The consent scope on `/me/marketing-consent`. Not `sms`, which is marketing.
    static let channel = "sms:transactional"

    /// Whether to offer the agreement for this number at sign-up: a +1 number (the United
    /// States and Canada share +1, and the server needs consent for both).
    ///
    /// The website's sign-up asks when the country picker says United States; this app takes a
    /// typed number with its country code and cannot tell a US +1 from a Canadian one, so it
    /// asks for every +1, as the server's own rule does. Every other country is never asked,
    /// India included, matching the website.
    static func applies(toPhone phone: String) -> Bool {
        let compact = phone.filter { !$0.isWhitespace && $0 != "-" && $0 != "(" && $0 != ")" }
        return compact.hasPrefix("+1")
    }
}

// MARK: - Wire models (apps/api/src/notifications)

/// GET /me/notification-preferences — only `destinations` is read here
/// (notification-preferences.controller.ts `destinations`).
struct NotificationPreferencesView: Decodable, Sendable {
    struct Destinations: Decodable, Sendable, Equatable {
        let hasPhone: Bool
        let phoneVerified: Bool
        /// Texts to this number need the person's own SMS consent (US and Canada). Absent on a
        /// server older than the switch, which reads as "not offered".
        let smsConsentRequired: Bool?
    }

    let destinations: Destinations
}

/// One channel of GET /me/marketing-consent (and the PUT's answer).
struct ConsentChannelState: Decodable, Sendable, Equatable {
    let channel: String
    let granted: Bool
}

/// GET /me/marketing-consent. `history` is not read by the app.
struct ConsentView: Decodable, Sendable {
    let channels: [ConsentChannelState]
}

/// PUT /me/marketing-consent (marketing-consent.controller.ts `updateSchema`).
struct SetConsentBody: Encodable, Sendable, Equatable {
    let channel: String
    let granted: Bool
    let country: String?
}

enum AccountAPI {
    static func notificationPreferences() -> Endpoint<NotificationPreferencesView> {
        Endpoint(path: "/me/notification-preferences", requiresAuth: true)
    }

    static func consent() -> Endpoint<ConsentView> {
        Endpoint(path: "/me/marketing-consent", requiresAuth: true)
    }

    /// Answers with the channels as they now stand: the switch shows that, not the request.
    static func setSmsConsent(granted: Bool) -> Endpoint<[ConsentChannelState]> {
        let body = SetConsentBody(channel: SmsConsent.channel, granted: granted, country: SmsConsent.disclosureCountry)
        return Endpoint(method: .put, path: "/me/marketing-consent", body: try? JSONEncoder.etg.encode(body), requiresAuth: true)
    }
}

// MARK: - Service

/// What the settings switch shows. `granted` is the server's answer for the CURRENT verified
/// number (a grant for an old number reads off), never a value the app remembers.
struct SmsConsentStatus: Equatable, Sendable {
    /// Whether this account's number needs the agreement (US or Canada). The switch is shown
    /// only then, as on the website.
    var offered: Bool
    /// Granting needs a verified number; the server refuses otherwise.
    var phoneVerified: Bool
    var granted: Bool
}

protocol NotificationSettingsService: Sendable {
    func smsConsent() async throws -> SmsConsentStatus
    /// Records a grant or a withdrawal and returns what the server now says.
    func setSmsConsent(_ granted: Bool) async throws -> SmsConsentStatus
}

struct RemoteNotificationSettingsService: NotificationSettingsService {
    let client: APIClient

    func smsConsent() async throws -> SmsConsentStatus {
        async let prefs = client.send(AccountAPI.notificationPreferences())
        async let consent = client.send(AccountAPI.consent())
        let destinations = try await prefs.destinations
        let channels = try await consent.channels
        return SmsConsentStatus(
            offered: destinations.smsConsentRequired == true,
            phoneVerified: destinations.phoneVerified,
            granted: Self.granted(in: channels))
    }

    func setSmsConsent(_ granted: Bool) async throws -> SmsConsentStatus {
        let channels = try await client.send(AccountAPI.setSmsConsent(granted: granted))
        // The change is recorded: a failed follow-up read must not show it as failed. The switch
        // was on screen, so it is offered; a grant is only accepted for a verified number.
        guard let destinations = try? await client.send(AccountAPI.notificationPreferences()).destinations else {
            return SmsConsentStatus(offered: true, phoneVerified: true, granted: Self.granted(in: channels))
        }
        return SmsConsentStatus(
            offered: destinations.smsConsentRequired == true,
            phoneVerified: destinations.phoneVerified,
            granted: Self.granted(in: channels))
    }

    /// Absent means not granted: no answer is never a yes.
    static func granted(in channels: [ConsentChannelState]) -> Bool {
        channels.first { $0.channel == SmsConsent.channel }?.granted ?? false
    }
}

/// MOCK: an account with a verified +1 number that has not agreed. In memory only.
actor MockNotificationSettingsService: NotificationSettingsService {
    private var status: SmsConsentStatus
    private let latency: Duration

    init(status: SmsConsentStatus = SmsConsentStatus(offered: true, phoneVerified: true, granted: false), latency: Duration = .zero) {
        self.status = status
        self.latency = latency
    }

    func smsConsent() async throws -> SmsConsentStatus {
        if latency > .zero { try await Task.sleep(for: latency) }
        return status
    }

    func setSmsConsent(_ granted: Bool) async throws -> SmsConsentStatus {
        if latency > .zero { try await Task.sleep(for: latency) }
        guard !granted || status.phoneVerified else {
            throw APIError.server(status: 400, code: "VALIDATION_FAILED",
                                  message: "Verify your mobile number first. Then you can agree to texts about your bookings.")
        }
        status.granted = granted
        return status
    }
}
