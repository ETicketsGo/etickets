import Foundation
import Testing
@testable import ETicketsGo

private actor FakePermission: NotificationPermissionProvider {
    var current: PushPermission
    let allows: Bool
    private(set) var prompts = 0

    init(_ current: PushPermission = .notDetermined, allows: Bool = true) {
        self.current = current
        self.allows = allows
    }

    func status() async -> PushPermission { current }
    func request() async throws -> Bool {
        prompts += 1
        current = allows ? .authorized : .denied
        return allows
    }
}

@MainActor
private final class FakeRegistrar: RemoteNotificationRegistrar {
    var registers = 0
    var unregisters = 0
    func register() { registers += 1 }
    func unregister() { unregisters += 1 }
}

private actor FakePushAPI: PushDeviceAPI {
    let available: Bool
    let refuse: Bool
    private(set) var capabilityChecks = 0
    private(set) var tokens: [String] = []
    private(set) var deregistered: [String] = []

    init(available: Bool = true, refuse: Bool = false) {
        self.available = available
        self.refuse = refuse
    }

    func apnsRegistrationAvailable() async -> Bool { capabilityChecks += 1; return available }
    func register(token: String) async throws -> String {
        if refuse { throw APIError.server(status: 409, code: "PUSH_PROVIDER_NOT_ENABLED", message: "Not yet.") }
        tokens.append(token)
        return "dev-1"
    }
    func deregister(deviceId: String) async throws { deregistered.append(deviceId) }
}

@MainActor
@Suite("Push registration (groundwork)")
struct PushRegistrationTests {
    private func make(enabled: Bool = true, permission: FakePermission = FakePermission(), api: FakePushAPI = FakePushAPI())
        -> (PushRegistration, FakePermission, FakeRegistrar, FakePushAPI, InMemoryPushDeviceStore) {
        let registrar = FakeRegistrar()
        let store = InMemoryPushDeviceStore()
        return (PushRegistration(enabledInBuild: enabled, permission: permission, registrar: registrar, api: api, store: store),
                permission, registrar, api, store)
    }

    @Test("PUSH_ENABLED = NO: nothing is asked, registered or sent, whatever is tapped")
    func offInBuild() async {
        let (push, permission, registrar, api, _) = make(enabled: false)
        #expect(push.status == .unavailableInBuild)
        await push.enable()
        await push.refresh()
        await push.resume()
        await push.didRegister(deviceToken: Data([1, 2, 3]))
        await push.deregister()
        push.forgetLocally()
        #expect(push.status == .unavailableInBuild)
        #expect(await permission.prompts == 0)
        #expect(registrar.registers == 0 && registrar.unregisters == 0)
        #expect(await api.capabilityChecks == 0)
        #expect(await api.tokens.isEmpty)
        #expect(await api.deregistered.isEmpty)
    }

    @Test("Opening the screen never prompts")
    func refreshDoesNotPrompt() async {
        let (push, permission, registrar, _, _) = make()
        await push.refresh()
        #expect(push.status == .off)
        #expect(await permission.prompts == 0 && registrar.registers == 0)
    }

    @Test("A server that does not take APNs tokens: the permission prompt is never shown")
    func serverNotReady() async {
        let (push, permission, registrar, _, _) = make(api: FakePushAPI(available: false))
        await push.enable()
        #expect(push.status == .serverNotReady)
        #expect(await permission.prompts == 0 && registrar.registers == 0)
    }

    @Test("Declining the prompt registers nothing")
    func declined() async {
        let (push, permission, registrar, _, _) = make(permission: FakePermission(allows: false))
        await push.enable()
        #expect(push.status == .denied && registrar.registers == 0)
        #expect(await permission.prompts == 1)
    }

    @Test("Allowed: registers with iOS, uploads the hex token, remembers the device id; sign-out deregisters it")
    func happyPath() async {
        let (push, permission, registrar, api, store) = make()
        await push.enable()
        #expect(await permission.prompts == 1)
        #expect(push.status == .registering && registrar.registers == 1)

        await push.didRegister(deviceToken: Data([0x0a, 0xff, 0x00, 0x42]))
        #expect(push.status == .on)
        #expect(await api.tokens == ["0aff0042"])
        #expect(store.load() == "dev-1")

        await push.deregister()
        #expect(await api.deregistered == ["dev-1"])
        #expect(store.load() == nil && registrar.unregisters == 1 && push.status == .off)
    }

    @Test("A server that refuses the token (switch off) is reported honestly")
    func refused() async {
        let (push, _, registrar, _, store) = make(api: FakePushAPI(refuse: true))
        await push.enable()
        await push.didRegister(deviceToken: Data([1]))
        #expect(push.status == .serverNotReady && store.load() == nil && registrar.unregisters == 1)
    }

    @Test("A token that arrives without a request is ignored")
    func unsolicitedToken() async {
        let (push, _, _, api, _) = make()
        await push.didRegister(deviceToken: Data([1]))
        #expect(await api.tokens.isEmpty && push.status == .off)
    }

    @Test("The session ending (sign-out, expiry, deletion) forgets this phone's device")
    func authHooks() async throws {
        let container = AppContainer.mock(latency: .zero)
        var willSignOut = 0
        var ended = 0
        container.auth.willSignOut = { willSignOut += 1 }
        container.auth.didEndSession = { ended += 1 }
        try await container.auth.login(email: MockAuthService.demoEmail, password: MockAuthService.demoPassword)
        await container.auth.logout()
        #expect(willSignOut == 1 && ended == 1)

        try await container.auth.login(email: MockAuthService.demoEmail, password: MockAuthService.demoPassword)
        #expect(await container.auth.deleteAccount() == .deleted)
        #expect(willSignOut == 1 && ended == 2)  // deletion removes the devices server-side
    }

    @Test("Register and deregister requests match devices.controller.ts")
    func wire() throws {
        let body = RegisterDeviceBody(token: "abc", appVersion: "0.1.0", locale: "en-US", timezone: "America/New_York")
        let endpoint = PushAPI.register(body)
        #expect(endpoint.method == .post && endpoint.path == "/users/me/devices" && endpoint.requiresAuth)
        let sent = try #require(try JSONSerialization.jsonObject(with: endpoint.body!) as? [String: String])
        #expect(sent == ["token": "abc", "provider": "apns", "platform": "ios", "appVersion": "0.1.0",
                         "locale": "en-US", "timezone": "America/New_York", "permissionStatus": "granted"])
        let delete = PushAPI.deregister(deviceId: "dev 1")
        #expect(delete.method == .delete && delete.path == "/users/me/devices/dev%201" && delete.requiresAuth)
        #expect(PushAPI.capabilities().path == "/capabilities" && !PushAPI.capabilities().requiresAuth)
        #expect(PushRegistration.hex(Data([0xde, 0xad])) == "dead")
    }

    @Test("PUSH_ENABLED is off unless the build says YES, and every committed config says NO without the APNs entitlement")
    func configuration() throws {
        #expect(!AppConfiguration.mock.pushEnabled)
        #expect(AppConfiguration.load(from: ["ETGEnvironment": "mock", "ETGPushEnabled": "YES"]).pushEnabled)
        let qa = ["ETGEnvironment": "qa", "ETGAPIBaseURL": "https://api-qa.eticketsgo.com/api"]
        #expect(!AppConfiguration.load(from: qa).pushEnabled)
        #expect(!AppConfiguration.load(from: qa.merging(["ETGPushEnabled": "$(PUSH_ENABLED)"]) { $1 }).pushEnabled)

        let config = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Config")
        for name in ["Mock", "QA", "Prod"] {
            let text = try String(contentsOf: config.appendingPathComponent("\(name).xcconfig"), encoding: .utf8)
            #expect(text.contains("\nPUSH_ENABLED = NO\n"), "\(name).xcconfig must ship PUSH_ENABLED = NO")
        }
        let entitlements = try String(contentsOf: config.appendingPathComponent("ETicketsGo.entitlements"), encoding: .utf8)
        #expect(!entitlements.contains("aps-environment"))
    }
}
