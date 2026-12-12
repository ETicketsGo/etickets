import Foundation
import Observation
import UIKit
import UserNotifications

// Push notifications: GROUNDWORK. Nothing here runs unless the build sets PUSH_ENABLED = YES
// (every committed xcconfig says NO), and even then the server must say it accepts APNs tokens
// (GET /capabilities `apnsRegistration`, PUSH_APNS_REGISTRATION_ENABLED on the API, off by
// default). No APNs transport exists on the server yet, so a registered phone receives nothing
// until one is added. What the owner must do first is in README "Push notifications".
//
// Server contract (apps/api/src/users/devices.controller.ts):
//   POST   /users/me/devices  { token, provider: "apns", platform: "ios", appVersion?, locale?,
//                               timezone?, permissionStatus? }  -> { id, ... } (token masked)
//   DELETE /users/me/devices/:id   on sign-out (idempotent; account deletion cascades)
// A token that later appears under another account is reassigned by the server.

/// The OS notification permission as the app needs it.
enum PushPermission: String, Sendable, Equatable {
    case notDetermined, denied, authorized
}

protocol NotificationPermissionProvider: Sendable {
    func status() async -> PushPermission
    /// Shows the system prompt (once per install). True when the person allowed it.
    func request() async throws -> Bool
}

/// UIApplication's remote-notification registration. The token arrives at the app delegate.
@MainActor
protocol RemoteNotificationRegistrar {
    func register()
    func unregister()
}

protocol PushDeviceAPI: Sendable {
    /// Whether the server accepts an APNs token at all. False from an older server.
    func apnsRegistrationAvailable() async -> Bool
    /// Registers (or refreshes) this phone; returns the server's device id.
    func register(token: String) async throws -> String
    func deregister(deviceId: String) async throws
}

/// Where the server's device id for this phone is remembered, per environment. The id is not
/// a credential (the token is never stored by the app).
protocol PushDeviceStore: Sendable {
    func load() -> String?
    func save(_ deviceId: String?)
}

@MainActor
@Observable
final class PushRegistration {
    enum Status: Equatable, Sendable {
        /// PUSH_ENABLED = NO in this build (the committed default).
        case unavailableInBuild
        case checking
        /// The server does not take APNs tokens yet.
        case serverNotReady
        /// Not turned on for this phone yet. Nothing has been asked.
        case off
        /// Notifications are switched off for the app in iOS Settings.
        case denied
        case registering
        case on
        case failed(String)
    }

    private(set) var status: Status

    let isEnabledInBuild: Bool
    private let permission: any NotificationPermissionProvider
    private let registrar: any RemoteNotificationRegistrar
    private let api: any PushDeviceAPI
    private let store: any PushDeviceStore

    init(enabledInBuild: Bool, permission: any NotificationPermissionProvider,
         registrar: any RemoteNotificationRegistrar, api: any PushDeviceAPI, store: any PushDeviceStore) {
        self.isEnabledInBuild = enabledInBuild
        self.permission = permission
        self.registrar = registrar
        self.api = api
        self.store = store
        self.status = enabledInBuild ? .off : .unavailableInBuild
    }

    /// Reads the current state for the settings screen. Never prompts and never registers.
    func refresh() async {
        guard isEnabledInBuild else { status = .unavailableInBuild; return }
        switch await permission.status() {
        case .denied: status = .denied
        case .authorized: status = store.load() != nil ? .on : .off
        case .notDetermined: status = .off
        }
    }

    /// Only from an explicit tap on "Turn on notifications". Asks the server first, so the
    /// system prompt is never shown for something this server cannot use.
    func enable() async {
        guard isEnabledInBuild else { status = .unavailableInBuild; return }
        status = .checking
        guard await api.apnsRegistrationAvailable() else { status = .serverNotReady; return }
        switch await permission.status() {
        case .denied:
            status = .denied
            return
        case .notDetermined:
            let allowed = (try? await permission.request()) ?? false
            guard allowed else { status = .denied; return }
        case .authorized:
            break
        }
        status = .registering
        registrar.register()
    }

    /// At launch, signed in: a phone that was turned on registers again, because APNs may hand
    /// it a new token (the server upserts on the token). Never prompts.
    func resume() async {
        guard isEnabledInBuild, store.load() != nil else { return }
        guard await permission.status() == .authorized else { status = .denied; return }
        status = .registering
        registrar.register()
    }

    /// From the app delegate. Uploads the token; the server's device id is kept for sign-out.
    func didRegister(deviceToken: Data) async {
        guard isEnabledInBuild, status == .registering || status == .on else { return }
        let token = Self.hex(deviceToken)
        do {
            let deviceId = try await api.register(token: token)
            // Signed out (forgetLocally) while the upload was in flight: don't keep a device
            // bound to the previous account; take it back off the server instead.
            guard status == .registering || status == .on else {
                try? await api.deregister(deviceId: deviceId)
                return
            }
            store.save(deviceId)
            status = .on
        } catch let APIError.server(_, code, _, _) where code == "PUSH_PROVIDER_NOT_ENABLED" {
            registrar.unregister()
            status = .serverNotReady
        } catch APIError.mutationBlocked {
            registrar.unregister()
            status = .failed("This build can't save notification settings to the server.")
        } catch {
            status = .failed(error.userMessage)
        }
    }

    /// From the app delegate, e.g. a build without the push entitlement.
    func didFailToRegister() {
        guard isEnabledInBuild, status == .registering else { return }
        status = .failed("iOS couldn't register this iPhone for notifications.")
    }

    /// "Turn off on this iPhone": the server stops sending here; the iOS permission is the
    /// person's to change in Settings.
    func disable() async {
        await deregister()
        if isEnabledInBuild { status = .off }
    }

    /// Before sign-out, while the session is still valid. Best effort: never blocks sign-out.
    func deregister() async {
        guard isEnabledInBuild else { return }
        if let id = store.load() { try? await api.deregister(deviceId: id) }
        forgetLocally()
    }

    /// After the session ended (sign-out, expiry, account deletion - which removes the devices
    /// on the server with the account).
    func forgetLocally() {
        guard isEnabledInBuild else { return }
        if store.load() != nil || status == .on || status == .registering { registrar.unregister() }
        store.save(nil)
        status = .off
    }

    nonisolated static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }
}

// MARK: - Wire (apps/api)

/// GET /capabilities, the one field read here. Absent (older server) is false.
struct PushCapabilities: Decodable, Sendable {
    let apnsRegistration: Bool?
}

/// POST /users/me/devices (devices.controller.ts `registerDeviceSchema`).
struct RegisterDeviceBody: Encodable, Sendable, Equatable {
    let token: String
    var provider = "apns"
    var platform = "ios"
    let appVersion: String?
    let locale: String?
    let timezone: String?
    var permissionStatus = "granted"
}

struct RegisteredDevice: Decodable, Sendable {
    let id: String
}

enum PushAPI {
    static func capabilities() -> Endpoint<PushCapabilities> {
        Endpoint(path: "/capabilities")
    }

    static func register(_ body: RegisterDeviceBody) -> Endpoint<RegisteredDevice> {
        Endpoint(method: .post, path: "/users/me/devices", body: try? JSONEncoder.etg.encode(body), requiresAuth: true)
    }

    static func deregister(deviceId: String) -> Endpoint<IgnoredResponse> {
        let id = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? deviceId
        return Endpoint(method: .delete, path: "/users/me/devices/\(id)", requiresAuth: true)
    }
}

// MARK: - Live implementations

struct RemotePushDeviceAPI: PushDeviceAPI {
    let client: APIClient

    func apnsRegistrationAvailable() async -> Bool {
        (try? await client.send(PushAPI.capabilities()).apnsRegistration) == true
    }

    func register(token: String) async throws -> String {
        let info = Bundle.main.infoDictionary
        let body = RegisterDeviceBody(
            token: token,
            appVersion: info?["CFBundleShortVersionString"] as? String,
            locale: Locale.current.identifier(.bcp47),
            timezone: TimeZone.current.identifier)
        return try await client.send(PushAPI.register(body)).id
    }

    func deregister(deviceId: String) async throws {
        _ = try await client.send(PushAPI.deregister(deviceId: deviceId))
    }
}

struct SystemNotificationPermission: NotificationPermissionProvider {
    func status() async -> PushPermission {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .notDetermined: .notDetermined
        case .denied: .denied
        default: .authorized
        }
    }

    func request() async throws -> Bool {
        try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
    }
}

struct SystemRemoteNotificationRegistrar: RemoteNotificationRegistrar {
    func register() { UIApplication.shared.registerForRemoteNotifications() }
    func unregister() { UIApplication.shared.unregisterForRemoteNotifications() }
}

struct UserDefaultsPushDeviceStore: PushDeviceStore {
    let key: String

    init(environment: AppEnvironment) { key = "etg.push.deviceId.\(environment.rawValue)" }

    func load() -> String? { UserDefaults.standard.string(forKey: key) }
    func save(_ deviceId: String?) { UserDefaults.standard.set(deviceId, forKey: key) }
}

// MARK: - MOCK and tests

/// MOCK: a server that accepts APNs tokens, in memory.
actor MockPushDeviceAPI: PushDeviceAPI {
    private(set) var registered: [String: String] = [:]
    private let available: Bool

    init(available: Bool = true) { self.available = available }

    func apnsRegistrationAvailable() async -> Bool { available }

    func register(token: String) async throws -> String {
        guard available else {
            throw APIError.server(status: 409, code: "PUSH_PROVIDER_NOT_ENABLED", message: "Notifications for this app are not switched on yet.")
        }
        let id = registered.first { $0.value == token }?.key ?? "dev-\(registered.count + 1)"
        registered[id] = token
        return id
    }

    func deregister(deviceId: String) async throws { registered[deviceId] = nil }
}

final class InMemoryPushDeviceStore: PushDeviceStore, @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?

    func load() -> String? { lock.withLock { value } }
    func save(_ deviceId: String?) { lock.withLock { value = deviceId } }
}

/// Hands the device token from the app delegate to the container's registration.
@MainActor
enum PushTokenRelay {
    static weak var registration: PushRegistration?
}

/// Receives the APNs callbacks. Does nothing unless a registration was started.
final class ETGAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        guard let registration = PushTokenRelay.registration else { return }
        Task { await registration.didRegister(deviceToken: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        PushTokenRelay.registration?.didFailToRegister()
    }
}
