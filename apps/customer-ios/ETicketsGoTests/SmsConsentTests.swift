import Foundation
import Testing
@testable import ETicketsGo

private let qa = AppConfiguration(environment: .qa, apiBaseURL: URL(string: "https://api-qa.eticketsgo.com/api")!,
                                  allowsMutations: true, qaTestAccounts: ["+15550100"])
private let meJSON = #"{"id":"u2","email":null,"fullName":"Phone Customer","roles":["CUSTOMER"],"organizationId":null,"permissions":[]}"#

/// A signed-in approved QA test account: may write.
struct WriterToken: AccessTokenProviding {
    func accessToken() async -> String? { "test-token" }
    func refreshAfterUnauthorized(rejected: String) async -> Bool { false }
    func mayWriteInQA() async -> Bool { true }
}

private func json(_ data: Data?) -> [String: Any] {
    (data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
}

private func remoteAuth(_ transport: RoutingTransport) -> RemoteAuthService {
    let publicClient = APIClient(configuration: qa, transport: transport)
    let session = AuthSession(store: InMemoryTokenStore(), configuration: qa) { token in
        try await publicClient.send(AuthAPI.refresh(token))
    }
    let client = APIClient(configuration: qa, transport: transport, tokens: session)
    return RemoteAuthService(publicClient: publicClient, client: client, session: session, configuration: qa)
}

@Suite("SMS consent: request bodies (auth.controller.ts phoneVerifySchema)")
struct SmsConsentBodyTests {
    @Test("The verify body carries no agreement unless it was given; false is never sent")
    func verifyBodyDefaultOff() throws {
        let plain = json(AuthAPI.verifyPhoneCode(PhoneVerifyBody(phone: "+15550100", code: "123456", fullName: "Ada")).body)
        #expect(Set(plain.keys) == ["phone", "code", "fullName"])

        let declined = json(AuthAPI.verifyPhoneCode(PhoneVerifyBody(phone: "+15550100", code: "123456", fullName: "Ada", smsConsent: false)).body)
        #expect(declined["smsConsent"] == nil && declined["country"] == nil)

        let agreed = json(AuthAPI.verifyPhoneCode(PhoneVerifyBody(phone: "+15550100", code: "123456", fullName: "Ada", smsConsent: true)).body)
        #expect(agreed["smsConsent"] as? Bool == true)
        #expect(agreed["country"] as? String == "US")
    }

    @Test("Sign-up with the box ticked sends smsConsent:true and country US; unticked and sign-in send neither")
    func remoteBodies() async throws {
        for (signUp, expected) in [
            (PhoneSignUp(fullName: "Ada Lovelace", smsConsent: true), Set(["phone", "code", "fullName", "smsConsent", "country"])),
            (PhoneSignUp(fullName: "Ada Lovelace", smsConsent: false), Set(["phone", "code", "fullName"])),
            (nil, Set(["phone", "code"])),
        ] as [(PhoneSignUp?, Set<String>)] {
            let transport = RoutingTransport { request in
                request.url?.path().hasSuffix("/auth/phone/verify") == true
                    ? (201, #"{"accessToken":"a","refreshToken":"r","isNewAccount":true}"#) : (200, meJSON)
            }
            let result = try await remoteAuth(transport).verifyPhoneCode(phone: "+15550100", code: "123456", signUp: signUp)
            #expect(result.isNewAccount == true)
            let verify = try #require(transport.requests.first { $0.url?.path().hasSuffix("/auth/phone/verify") == true })
            let sent = json(verify.httpBody)
            #expect(Set(sent.keys) == expected)
            if signUp?.smsConsent == true {
                #expect(sent["smsConsent"] as? Bool == true && sent["country"] as? String == "US")
            }
        }
    }

    @Test("The settings switch writes sms:transactional (never marketing sms) with the US disclosure")
    func settingsBody() throws {
        for granted in [true, false] {
            let endpoint = AccountAPI.setSmsConsent(granted: granted)
            #expect(endpoint.method == .put && endpoint.path == "/me/marketing-consent" && endpoint.requiresAuth)
            let sent = json(endpoint.body)
            #expect(sent["channel"] as? String == "sms:transactional")
            #expect(sent["granted"] as? Bool == granted)
            #expect(sent["country"] as? String == "US")
        }
    }

    @Test("The disclosure is the website's registered wording, word for word")
    func disclosure() {
        #expect(SmsConsent.disclosure == "Send me transactional text messages from ETicketsGo about my bookings, tickets, event updates, cancellations, refunds, and account or service notifications. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is not a condition of purchase.")
    }

    @Test("Asked for +1 numbers only (US and Canada); never India or elsewhere")
    func markets() {
        #expect(SmsConsent.applies(toPhone: "+1 415 555 0100"))
        #expect(SmsConsent.applies(toPhone: "+1(416)555-0100"))
        #expect(!SmsConsent.applies(toPhone: "+91 98765 43210"))
        #expect(!SmsConsent.applies(toPhone: "+44 7700 900000"))
        #expect(!SmsConsent.applies(toPhone: "4155550100"))
    }
}

@MainActor
@Suite("SMS consent: the mobile sign-up form")
struct SmsConsentFormTests {
    private func model() -> SignInViewModel {
        let model = SignInViewModel(auth: AppContainer.mock(latency: .zero).auth)
        model.method = .mobile
        model.phoneCountry = .us
        return model
    }

    @Test("As the website: a Canadian sign-up is not asked (consent is given in settings); only the US is")
    func usOnlyAtSignUp() {
        let m = model()
        m.mode = .signUp
        m.fullName = "Ada Lovelace"
        m.phoneCountry = .canada
        m.localNumber = "416 555 0100"
        #expect(m.phone == "+14165550100")
        #expect(!m.asksSmsConsent)
        m.phoneCountry = .us
        m.localNumber = "415 555 0100"
        #expect(m.asksSmsConsent)
        m.smsConsent = true
        m.phoneCountry = .canada
        #expect(!m.smsConsent)  // a tick never survives leaving the US
    }

    @Test("Off by default, asked only on sign-up for a +1 number")
    func defaultOff() {
        let m = model()
        m.phone = "+14155550100"
        #expect(!m.smsConsent)
        #expect(!m.asksSmsConsent)  // sign-in never asks
        #expect(m.phoneSignUp == nil)

        m.mode = .signUp
        m.fullName = "Ada Lovelace"
        #expect(m.asksSmsConsent)
        #expect(m.phoneSignUp == PhoneSignUp(fullName: "Ada Lovelace", smsConsent: false))

        m.phone = "+919876543210"
        #expect(!m.asksSmsConsent)
    }

    @Test("A tick is sent only while it applies: a country change or switching to sign-in clears it")
    func tickIsNeverCarried() {
        let m = model()
        m.mode = .signUp
        m.fullName = "Ada Lovelace"
        m.phone = "+14155550100"
        m.smsConsent = true
        #expect(m.phoneSignUp?.smsConsent == true)

        m.phone = "+919876543210"
        #expect(!m.smsConsent && m.phoneSignUp?.smsConsent == false)

        m.phone = "+14155550100"
        #expect(!m.smsConsent)  // not re-ticked for them
        m.smsConsent = true
        m.mode = .signIn
        #expect(!m.smsConsent && m.phoneSignUp == nil)
    }

    @Test("Mobile sign-up needs a name before sending the code")
    func needsName() {
        let m = model()
        m.mode = .signUp
        m.phone = "+14155550100"
        #expect(!m.canSubmit)
        m.fullName = "Ada Lovelace"
        #expect(m.canSubmit)
    }

    @Test("A number that already had an account is told so, including that a ticked box changed nothing")
    func existingAccount() async throws {
        let container = AppContainer.mock(latency: .zero)
        try await container.auth.verifyPhoneCode(phone: MockAuthService.demoExistingPhone, code: MockAuthService.demoOTP,
                                                 signUp: PhoneSignUp(fullName: "Ada", smsConsent: true))
        #expect(container.auth.signInNotice?.contains("already have an account") == true)
        #expect(container.auth.signInNotice?.contains("wasn't changed") == true)

        await container.auth.logout()
        try await container.auth.verifyPhoneCode(phone: "+14155550199", code: MockAuthService.demoOTP,
                                                 signUp: PhoneSignUp(fullName: "Ada", smsConsent: true))
        #expect(container.auth.signInNotice == nil)
    }
}

@Suite("SMS consent: the settings switch")
struct SmsConsentSettingsTests {
    private static let prefs = #"{"destinations":{"hasPhone":true,"phoneVerified":true,"emailUsable":true,"smsConsentRequired":true},"types":[]}"#

    private func service(prefs: String = prefs, consent: String) -> (RemoteNotificationSettingsService, RoutingTransport) {
        let transport = RoutingTransport { request in
            if request.url?.path().hasSuffix("/me/notification-preferences") == true { return (200, prefs) }
            if request.httpMethod == "PUT" { return (200, #"[{"channel":"sms:transactional","granted":true,"source":"account-settings:sms:transactional","decidedAt":null}]"#) }
            return (200, consent)
        }
        return (RemoteNotificationSettingsService(client: APIClient(configuration: qa, transport: transport, tokens: WriterToken())), transport)
    }

    @Test("Reads sms:transactional only: a marketing sms grant is not a yes")
    func readsTheRightScope() async throws {
        let (svc, _) = service(consent: #"{"channels":[{"channel":"sms","granted":true,"source":null,"decidedAt":null},{"channel":"sms:transactional","granted":false,"source":null,"decidedAt":null}],"history":[]}"#)
        #expect(try await svc.smsConsent() == SmsConsentStatus(offered: true, phoneVerified: true, granted: false))
    }

    @Test("No answer for the channel, or an older server with no smsConsentRequired, reads as off / not offered")
    func absentIsOff() async throws {
        let (svc, _) = service(prefs: #"{"destinations":{"hasPhone":true,"phoneVerified":false,"emailUsable":true},"types":[]}"#,
                               consent: #"{"channels":[],"history":[]}"#)
        #expect(try await svc.smsConsent() == SmsConsentStatus(offered: false, phoneVerified: false, granted: false))
    }

    @Test("Turning it on PUTs the grant and shows the server's answer")
    func turnsOn() async throws {
        let (svc, transport) = service(consent: #"{"channels":[],"history":[]}"#)
        let status = try await svc.setSmsConsent(true)
        #expect(status.granted)
        let put = try #require(transport.requests.first { $0.httpMethod == "PUT" })
        #expect(put.url?.path() == "/api/me/marketing-consent")
        #expect(put.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
    }

    @MainActor
    @Test("The switch starts from the server, cannot grant without a verified number, and keeps the server's state on failure")
    func viewModel() async {
        let unverified = SmsConsentViewModel(service: MockNotificationSettingsService(
            status: SmsConsentStatus(offered: true, phoneVerified: false, granted: false)))
        await unverified.load()
        #expect(unverified.state.value?.granted == false)
        await unverified.set(true)
        #expect(unverified.state.value?.granted == false && unverified.problem == nil)  // nothing sent

        let verified = SmsConsentViewModel(service: MockNotificationSettingsService())
        await verified.load()
        #expect(verified.state.value == SmsConsentStatus(offered: true, phoneVerified: true, granted: false))
        await verified.set(true)
        #expect(verified.state.value?.granted == true)
        await verified.set(false)
        #expect(verified.state.value?.granted == false)

        let failing = SmsConsentViewModel(service: FailingSettings())
        await failing.load()
        await failing.set(true)
        #expect(failing.state.value?.granted == false && failing.problem != nil)
    }
}

private struct FailingSettings: NotificationSettingsService {
    func smsConsent() async throws -> SmsConsentStatus { SmsConsentStatus(offered: true, phoneVerified: true, granted: false) }
    func setSmsConsent(_ granted: Bool) async throws -> SmsConsentStatus { throw APIError.transport(.notConnectedToInternet) }
}
