import Foundation
import Observation

/// The signed-in state the UI observes. Screens react to `state`; the sign-in sheet calls the
/// actions and shows their errors.
@MainActor
@Observable
final class AuthStore {
    enum State: Equatable, Sendable {
        case restoring
        case signedOut
        case signedIn(AuthenticatedUser)
    }

    private(set) var state: State = .restoring
    /// Set when the server ended the session, so the UI can say why the customer is signed out.
    private(set) var sessionExpired = false
    /// Why it ended, when that was not the ordinary expiry (a lost renewal reply, or every
    /// session ended for safety). Shown instead of the generic sentence.
    private(set) var sessionEndNotice: String?
    var isPresentingSignIn = false
    /// Said once after a sign-in, e.g. that the mobile sign-up form found an existing account.
    var signInNotice: String?

    /// Runs before sign-out while the session is still valid (push deregistration needs it).
    /// Best effort: it must not keep anybody signed in.
    var willSignOut: (@MainActor () async -> Void)?
    /// Runs whenever the session ends on this phone: sign-out, expiry, or account deletion.
    var didEndSession: (@MainActor () -> Void)?

    private let service: any AuthService
    private let session: AuthSession
    /// Removed whenever the session ends, so a signed-out phone holds no tickets.
    private let offlineTickets: any OfflineTicketStore
    private var listener: Task<Void, Never>?

    init(service: any AuthService, session: AuthSession, offlineTickets: any OfflineTicketStore = InMemoryOfflineTicketStore()) {
        self.service = service
        self.session = session
        self.offlineTickets = offlineTickets
    }

    /// Changes whenever who is signed in changes — including restoring → signed out, which
    /// `user` alone cannot tell apart. Screens key their reloads on it.
    var sessionKey: String {
        switch state {
        case .restoring: "restoring"
        case .signedOut: "signed-out"
        case let .signedIn(user): "user:\(user.id)"
        }
    }

    var user: AuthenticatedUser? {
        if case let .signedIn(user) = state { return user }
        return nil
    }

    func start() async {
        if listener == nil {
            let events = session.events
            let offline = offlineTickets
            let session = self.session
            listener = Task { [weak self] in
                for await event in events where event == .expired {
                    offline.clear()
                    let notice = await session.takeEndNotice()
                    self?.didEndSession?()
                    self?.state = .signedOut
                    self?.sessionExpired = true
                    self?.sessionEndNotice = notice
                }
            }
        }
        guard state == .restoring else { return }
        state = await service.restore().map(State.signedIn) ?? .signedOut
    }

    func login(email: String, password: String) async throws {
        state = .signedIn(try await service.login(email: email, password: password))
        didSignIn()
    }

    func register(_ form: RegistrationForm) async throws {
        state = .signedIn(try await service.register(form))
        didSignIn()
    }

    func requestPhoneCode(phone: String) async throws {
        try await service.requestPhoneCode(phone: phone)
    }

    func verifyPhoneCode(phone: String, code: String, fullName: String?) async throws {
        try await verifyPhoneCode(phone: phone, code: code, signUp: fullName.map { PhoneSignUp(fullName: $0, smsConsent: false) })
    }

    /// From the mobile form. On the SIGN-UP form a number that already had an account signs
    /// into it with nothing applied, and the person is told so — including that a ticked
    /// text-message box changed nothing (the server ignores it for an existing account).
    func verifyPhoneCode(phone: String, code: String, signUp: PhoneSignUp?) async throws {
        let result = try await service.verifyPhoneCode(phone: phone, code: code, signUp: signUp)
        state = .signedIn(result.user)
        didSignIn()
        if let signUp, result.isNewAccount == false {
            signInNotice = signUp.smsConsent
                ? "You already have an account with this number, so we signed you in. Your text message choice wasn't changed: you can turn texts about your bookings on in Profile > Notifications."
                : "You already have an account with this number, so we signed you in."
        }
    }

    func logout() async {
        await willSignOut?()
        await service.logout()
        offlineTickets.clear()
        didEndSession?()
        state = .signedOut
    }

    func profile() async throws -> UserProfile {
        try await service.profile()
    }

    func updateProfile(fullName: String, countryOfResidence: String?) async throws {
        state = .signedIn(try await service.updateProfile(fullName: fullName, countryOfResidence: countryOfResidence))
    }

    /// On success nothing of the account is left on this phone: session, offline tickets and
    /// the checkout awaiting recovery are all removed.
    func deleteAccount(pendingCheckout: PendingCheckoutStore? = nil) async -> AccountDeletionOutcome {
        let outcome = await service.deleteAccount()
        if outcome == .deleted {
            offlineTickets.clear()
            // The server removed the account's devices with it; only this phone's side is left.
            didEndSession?()
            pendingCheckout?.clear()
            sessionExpired = false
            state = .signedOut
        }
        return outcome
    }

    private func didSignIn() {
        signInNotice = nil
        sessionExpired = false
        sessionEndNotice = nil
        isPresentingSignIn = false
    }
}
