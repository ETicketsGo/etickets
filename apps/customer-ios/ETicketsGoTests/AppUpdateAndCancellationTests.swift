import Foundation
import Testing
@testable import ETicketsGo

/// Port of apps/customer-mobile/src/services/__tests__/app-version.test.ts: safe by default.
@Suite("App version gate")
struct AppUpdatePolicyTests {
    let store = "https://apps.apple.com/app/id1"

    @Test("Below the minimum with the kill switch on, and the store has a version that meets it: blocked")
    func blocked() {
        let config = AppVersionConfig(minimumSupportedVersion: "1.2.0", latestVersion: "1.3.0", storeUrl: store, mandatoryEnabled: true, message: " Please update ")
        #expect(AppUpdatePolicy.decide(current: "1.1.9", config: config) == .blocked(storeURL: URL(string: store)!, message: "Please update"))
    }

    @Test("Never blocked when the store has nothing that meets the minimum, or the switch is off")
    func neverLockedOut() {
        let noStoreVersion = AppVersionConfig(minimumSupportedVersion: "2.0.0", latestVersion: "1.9.0", storeUrl: store, mandatoryEnabled: true)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: noStoreVersion) == .optional(latestVersion: "1.9.0", storeURL: URL(string: store)!, message: nil))
        let switchOff = AppVersionConfig(minimumSupportedVersion: "2.0.0", latestVersion: "2.0.0", storeUrl: store, mandatoryEnabled: false)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: switchOff) == .optional(latestVersion: "2.0.0", storeURL: URL(string: store)!, message: nil))
    }

    @Test("Anything unclear is no prompt at all")
    func unclear() {
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: AppVersionConfig()) == .none)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: AppVersionConfig(latestVersion: "2.0.0", storeUrl: "http://x.test")) == .none)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: AppVersionConfig(latestVersion: "2.0", storeUrl: store)) == .none)
        #expect(AppUpdatePolicy.decide(current: "1.0", config: AppVersionConfig(latestVersion: "2.0.0", storeUrl: store)) == .none)
        #expect(AppUpdatePolicy.decide(current: "2.0.0", config: AppVersionConfig(latestVersion: "2.0.0", storeUrl: store)) == .none)
    }

    @Test("\"Not now\" is remembered for that version only")
    func dismissed() {
        let config = AppVersionConfig(latestVersion: "1.1.0", storeUrl: store)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: config, dismissed: "1.1.0") == .none)
        #expect(AppUpdatePolicy.decide(current: "1.0.0", config: AppVersionConfig(latestVersion: "1.2.0", storeUrl: store), dismissed: "1.1.0") != .none)
    }

    @Test("Versions compare by number, not text")
    func compare() {
        #expect(AppUpdatePolicy.compare("1.10.0", "1.9.9")! > 0)
        #expect(AppUpdatePolicy.compare("1.0.0", "1.0.0") == 0)
        #expect(AppUpdatePolicy.compare("1.0.0-beta", "1.0.0") == nil)
    }

    @MainActor
    @Test("The checker asks the API, blocks, and a lifted kill switch releases at the next return")
    func checker() async {
        let defaults = UserDefaults(suiteName: "etg.update.test.\(UUID().uuidString)")!
        let box = ConfigBox(AppVersionConfig(minimumSupportedVersion: "1.1.0", latestVersion: "1.1.0", storeUrl: store, mandatoryEnabled: true))
        let checker = AppUpdateChecker(fetch: { await box.value }, currentVersion: "1.0.0", defaults: defaults)
        await checker.check(force: true)
        #expect(checker.isBlocked)
        await box.set(AppVersionConfig(minimumSupportedVersion: "1.0.0", latestVersion: "1.1.0", storeUrl: store, mandatoryEnabled: false))
        await checker.check()   // not forced: still re-asked, because blocked
        #expect(!checker.isBlocked)
        checker.dismissOptional()
        #expect(checker.decision == .none)
        #expect(defaults.string(forKey: "etg.update.dismissedVersion") == "1.1.0")
    }

    @MainActor
    @Test("MOCK never asks and never prompts")
    func mockSilent() async {
        let checker = AppUpdateChecker(fetch: nil, currentVersion: "0.0.1")
        await checker.check(force: true)
        #expect(checker.decision == .none)
    }
}

private actor ConfigBox {
    var value: AppVersionConfig
    init(_ value: AppVersionConfig) { self.value = value }
    func set(_ new: AppVersionConfig) { value = new }
}

@Suite("Cancelled show")
struct ShowCancellationTests {
    private func ticketJSON(_ extra: String) -> Data {
        Data("""
        {"id":"t1","serial":"ETG-1","status":"ACTIVE","holderName":null,"ticketType":"Normal",
         "event":{"title":"Show","slug":"show"},"startsAt":"2099-10-01T14:00:00.000Z",
         "qrToken":null,"qrDataUrl":null,"bookingId":"b1","bookingRef":"ETG-IN-2026-1",
         "experienceType":"EVENT","seatLabel":null,"venueName":null,"screenName":null,"cinemaName":null,
         "assignmentStatus":"UNASSIGNED","attendeeName":null,"ownedByViewer":true,"assignedToViewer":false\(extra)}
        """.utf8)
    }

    private func decode(_ data: Data) throws -> Ticket {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { d in
            let s = try d.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            return f.date(from: s)!
        }
        return try decoder.decode(Ticket.self, from: data)
    }

    @Test("A cancelled show's ticket says so and never draws a code; an older API changes nothing")
    func ticket() throws {
        let cancelled = try decode(ticketJSON(#","showCancellation":{"scope":"EVENT"}"#))
        #expect(TicketCodeView.presentation(for: cancelled) == .showCancelled("Event cancelled"))
        #expect(TicketCard.statusLabel(cancelled) == "Event cancelled")
        let older = try decode(ticketJSON(""))
        #expect(older.showCancellation == nil)
        #expect(TicketCodeView.presentation(for: older) != .showCancelled("Show cancelled"))
    }

    @Test("A value of an unexpected shape still reads as cancelled, never a failed list")
    func lenient() throws {
        let odd = try decode(ticketJSON(#","showCancellation":{"scope":7}"#))
        #expect(odd.showCancellation?.title == "Show cancelled")
    }

    @Test("Refund wording only for known states")
    func refund() {
        #expect(ShowCancellation(scope: "SHOW", refund: "in_progress").refundText == "Refund: In progress")
        #expect(ShowCancellation(scope: "SHOW", refund: "SOMETHING_NEW").refundText == nil)
        #expect(BookingStatusPill(status: "CONFIRMED", cancellation: ShowCancellation(scope: "SHOW")).cancellation?.title == "Show cancelled")
    }
}

@Suite("Online event join link")
struct OnlineAccessTests {
    private func decode(_ json: String) throws -> OnlineAccess {
        try JSONDecoder().decode(OnlineAccess.self, from: Data(json.utf8))
    }

    @Test("Only an https link is offered; instructions are trimmed")
    func httpsOnly() throws {
        let ok = try decode(#"{"joinUrl":"https://meet.example.com/abc","instructions":"  Code 123 "}"#)
        #expect(ok.joinURL?.host == "meet.example.com" && ok.howToJoin == "Code 123")
        #expect(try decode(#"{"joinUrl":"http://meet.example.com/abc"}"#).joinURL == nil)
        #expect(try decode(#"{"joinUrl":"javascript:alert(1)"}"#).joinURL == nil)
    }

    @Test("A malformed value never fails the booking")
    func lenient() throws {
        #expect(try decode(#"{"joinUrl":42}"#).joinURL == nil)
        #expect(try decode(#""nonsense""#).joinURL == nil)
    }
}

private actor FakeAccount {
    var ids: [String]
    var failing: Set<String> = []
    init(_ ids: [String]) { self.ids = ids }
    func list() -> [String] { ids }
    func save(_ id: String) throws {
        if failing.contains(id) { throw URLError(.notConnectedToInternet) }
        ids.removeAll { $0 == id }; ids.insert(id, at: 0)
    }
    func remove(_ id: String) throws {
        if failing.contains(id) { throw URLError(.notConnectedToInternet) }
        ids.removeAll { $0 == id }
    }
    func fail(_ id: String) { failing.insert(id) }
}

@MainActor
@Suite("Saved events on the account")
struct SavedEventsAccountTests {
    private func store(_ fake: FakeAccount, local: [String]) -> (SavedEventsStore, UserDefaults) {
        let defaults = UserDefaults(suiteName: "etg.saved.test.\(UUID().uuidString)")!
        defaults.set(local, forKey: "etg.savedEvents.qa")
        let account = SavedEventsAccount(
            list: { await fake.list() },
            save: { try await fake.save($0) },
            remove: { try await fake.remove($0) })
        return (SavedEventsStore(defaults: defaults, environment: .qa, account: account), defaults)
    }

    @Test("At sign-in this phone's hearts join the account once, newest first; the device copy is cleared")
    func merge() async {
        let fake = FakeAccount(["a1"])
        let (saved, defaults) = store(fake, local: ["p2", "p1", "a1"])
        #expect(saved.ids == ["p2", "p1", "a1"])
        await saved.signedIn()
        #expect(saved.ids == ["p2", "p1", "a1"])
        #expect(await fake.ids == ["p2", "p1", "a1"])
        #expect(defaults.stringArray(forKey: "etg.savedEvents.qa") == [])
        saved.signedOut()
        #expect(saved.ids.isEmpty)
    }

    @Test("Signed out while the merge is still running: the account's list never comes back to the phone")
    func signedOutDuringMerge() async {
        let defaults = UserDefaults(suiteName: "etg.saved.test.\(UUID().uuidString)")!
        defaults.set(["p1"], forKey: "etg.savedEvents.qa")
        let saves = FakeAccount([])
        // The account's list is slow to arrive; the customer signs out meanwhile.
        let account = SavedEventsAccount(
            list: { try await Task.sleep(for: .milliseconds(400)); return ["a1"] },
            save: { try await saves.save($0) },
            remove: { try await saves.remove($0) })
        let saved = SavedEventsStore(defaults: defaults, environment: .qa, account: account)
        let merge = Task { await saved.signedIn() }
        try? await Task.sleep(for: .milliseconds(100))
        saved.signedOut()
        await merge.value
        #expect(saved.ids == ["p1"])
        #expect(await saves.ids.isEmpty)
    }

    @Test("A heart that could not be saved stays on the phone to try again")
    func failedMergeKept() async {
        let fake = FakeAccount([])
        await fake.fail("p1")
        let (saved, defaults) = store(fake, local: ["p1", "p2"])
        await saved.signedIn()
        #expect(saved.ids == ["p2"])
        #expect(defaults.stringArray(forKey: "etg.savedEvents.qa") == ["p1"])
    }

    @Test("Signed in, a heart goes to the server, and comes back off if the server refuses")
    func toggle() async throws {
        let fake = FakeAccount([])
        let (saved, _) = store(fake, local: [])
        await saved.signedIn()
        #expect(saved.toggle("e1"))
        #expect(saved.isSaved("e1"))
        await saved.lastSync?.value
        #expect(await fake.ids == ["e1"])
        await fake.fail("e2")
        saved.toggle("e2")
        #expect(saved.isSaved("e2"))
        await saved.lastSync?.value
        #expect(!saved.isSaved("e2") && saved.isSaved("e1"))
        #expect(saved.lastError == "Couldn't save this event. Try again.")
    }

    @Test("Without an account connection (MOCK, or a build that may not write) hearts stay on the phone")
    func localOnly() async {
        let defaults = UserDefaults(suiteName: "etg.saved.test.\(UUID().uuidString)")!
        let saved = SavedEventsStore(defaults: defaults, environment: .mock)
        await saved.signedIn()
        saved.toggle("x")
        #expect(defaults.stringArray(forKey: "etg.savedEvents.mock") == ["x"])
    }
}

@Suite("Offline copy and Apple Wallet")
struct OfflineAndWalletTests {
    private func ticket(_ extra: String = "", qr: String = "null", token: String = "null") throws -> Ticket {
        let json = """
        {"id":"t1","serial":"ETG-1","status":"ACTIVE","holderName":null,"ticketType":"Normal",
         "event":{"title":"Show","slug":"show"},"startsAt":"2099-10-01T14:00:00.000Z",
         "qrToken":\(token),"qrDataUrl":\(qr),"bookingId":"b1","bookingRef":"ETG-IN-2026-1",
         "experienceType":"EVENT","seatLabel":null,"venueName":null,"screenName":null,"cinemaName":null,
         "assignmentStatus":"UNASSIGNED","attendeeName":null,"ownedByViewer":true,"assignedToViewer":false\(extra)}
        """
        return try JSONDecoder.etg.decode(Ticket.self, from: Data(json.utf8))
    }

    static let png = #""data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==""#

    @Test("A cancellation synced to the phone survives the offline copy: no code offline either")
    func offlineCancelled() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = FileOfflineTicketStore(directory: dir)
        let now = Date(timeIntervalSince1970: 4_000_000_000)
        try store.save([try ticket(#","showCancellation":{"scope":"SHOW"}"#)], userId: "u", now: now)
        let saved = try #require(store.load(userId: "u", now: now)?.tickets.first)
        #expect(saved.showCancellation?.scope == "SHOW" && saved.qrToken == nil)
        #expect(TicketCodeView.presentation(for: saved, now: now) == .showCancelled("Show cancelled"))
        try? FileManager.default.removeItem(at: dir)
    }

    @Test("Wallet is offered only for a showing code, a fresh copy, a server that signs and a phone that can add")
    func walletPolicy() throws {
        let live = try ticket(qr: Self.png, token: #""signed""#)
        #expect(TicketCodeView.presentation(for: live, now: Date(timeIntervalSince1970: 4_000_000_000)) == .code)
        #expect(AppleWalletPolicy.offers(live, serverCanSign: true, isSavedCopy: false, deviceCanAdd: true))
        #expect(!AppleWalletPolicy.offers(live, serverCanSign: false, isSavedCopy: false, deviceCanAdd: true))
        #expect(!AppleWalletPolicy.offers(live, serverCanSign: true, isSavedCopy: true, deviceCanAdd: true))
        #expect(!AppleWalletPolicy.offers(live, serverCanSign: true, isSavedCopy: false, deviceCanAdd: false))
        let cancelled = try ticket(#","showCancellation":{"scope":"EVENT"}"#, qr: Self.png, token: #""signed""#)
        #expect(!AppleWalletPolicy.offers(cancelled, serverCanSign: true, isSavedCopy: false, deviceCanAdd: true))
    }

    @Test("The server's provider list decides: 'unavailable' hides the button, 'sandbox' or 'configured' shows it")
    func providers() throws {
        let off = try JSONDecoder().decode(WalletProviders.self, from: Data(#"{"providers":[{"provider":"apple","status":"unavailable"},{"provider":"google","status":"configured"}]}"#.utf8))
        #expect(!off.appleCanIssue)
        let on = try JSONDecoder().decode(WalletProviders.self, from: Data(#"{"providers":[{"provider":"apple","status":"sandbox"}]}"#.utf8))
        #expect(on.appleCanIssue)
    }
}
