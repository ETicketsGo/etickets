import Foundation
import Observation

/// GET /users/me/saved-events (saved-events.controller.ts).
struct SavedEventsPage: Decodable, Sendable {
    let data: [SavedEventRow]
    var max: Int? = nil
}

struct SavedEventRow: Decodable, Sendable {
    let eventId: String
}

/// The account's saved events on the server. Nil in MOCK, and wherever this build may not write.
struct SavedEventsAccount: Sendable {
    let list: @Sendable () async throws -> [String]
    let save: @Sendable (String) async throws -> Void
    let remove: @Sendable (String) async throws -> Void

    static func remote(_ client: APIClient) -> SavedEventsAccount {
        SavedEventsAccount(
            list: { try await client.send(CustomerAPI.savedEvents()).data.map(\.eventId) },
            save: { _ = try await client.send(CustomerAPI.saveEvent($0)) },
            remove: { _ = try await client.send(CustomerAPI.unsaveEvent($0)) })
    }
}

/// Saved events: the heart on an event, as the website keeps them.
///
/// Signed out, on this device (customer-web lib/saved.ts): at most 50, newest first, ids only.
/// Signed in, on the account (users/me/saved-events, DISC-05), so the website, Android and this
/// app show the same list: at sign-in this phone's hearts are added to the account once and the
/// device copy is cleared, except any that could not be saved (customer-web lib/saved-merge.ts).
/// A heart changes at once and changes back if the server refuses.
///
/// Only ids are kept: the Saved list asks the catalogue for each event's current details
/// (`/public/events?ids=`), so a saved show never keeps an old price or date, and one no longer
/// on sale drops out (customer-web lib/use-live-events.ts `useSavedEvents`).
@MainActor
@Observable
final class SavedEventsStore {
    /// The website's device cap (lib/saved.ts), and the API's `ids` limit for one catalogue read.
    nonisolated static let limit = 50
    /// The account's cap (the API enforces it too).
    nonisolated static let accountLimit = 200

    /// What the heart and the Saved list show: the account's list when signed in, else this phone's.
    var ids: [String] { accountIds ?? localIds }
    /// Set when a save or removal could not reach the server (the heart was put back).
    var lastError: String?

    private var localIds: [String]
    private var accountIds: [String]?
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let key: String
    @ObservationIgnored private let account: SavedEventsAccount?
    /// The server call for the last heart changed while signed in (awaited by tests).
    @ObservationIgnored private(set) var lastSync: Task<Void, Never>?
    /// Bumped at every sign-in, sign-out and clear: a merge started for one session stops, and
    /// shows nothing, once that session is gone (it must not bring one account's list back to a
    /// signed-out phone, or save its hearts with the next account's token).
    @ObservationIgnored private var generation = 0

    init(defaults: UserDefaults = .standard, environment: AppEnvironment, account: SavedEventsAccount? = nil) {
        self.defaults = defaults
        key = "etg.savedEvents.\(environment.rawValue)"
        localIds = defaults.stringArray(forKey: key) ?? []
        self.account = account
    }

    func isSaved(_ id: String) -> Bool { ids.contains(id) }

    /// Saves or un-saves; returns whether the event is now saved (the server may still refuse).
    @discardableResult
    func toggle(_ id: String) -> Bool {
        let wanted = !isSaved(id)
        if var list = accountIds, let account {
            let previous = list
            list.removeAll { $0 == id }
            if wanted { list.insert(id, at: 0) }
            accountIds = Array(list.prefix(Self.accountLimit))
            lastError = nil
            lastSync = Task {
                do {
                    if wanted { try await account.save(id) } else { try await account.remove(id) }
                } catch {
                    // Put back only this event's heart: other changes since then stand.
                    if previous.contains(id) != (self.accountIds?.contains(id) ?? false) {
                        self.accountIds = self.restore(id, saved: previous.contains(id), in: self.accountIds ?? [])
                    }
                    self.lastError = wanted ? "Couldn't save this event. Try again." : "Couldn't remove this event. Try again."
                }
            }
            return wanted
        }
        localIds.removeAll { $0 == id }
        if wanted { localIds = Array(([id] + localIds).prefix(Self.limit)) }
        defaults.set(localIds, forKey: key)
        return wanted
    }

    private func restore(_ id: String, saved: Bool, in list: [String]) -> [String] {
        var list = list.filter { $0 != id }
        if saved { list.insert(id, at: 0) }
        return list
    }

    func remove(_ id: String) {
        guard isSaved(id) else { return }
        toggle(id)
    }

    /// Signed in: read the account's list and add this phone's hearts to it once. A failure to
    /// read leaves the device list showing; nothing is lost.
    func signedIn() async {
        generation += 1
        let mine = generation
        guard let account, let onAccount = try? await account.list(), generation == mine else { return }
        var ids = onAccount
        var room = max(0, Self.accountLimit - onAccount.count)
        var keep: [String] = []
        // Oldest first, so the newest heart ends up newest on the account too.
        for id in NSOrderedSet(array: localIds).array.compactMap({ $0 as? String }).reversed() {
            if ids.contains(id) { continue }
            guard room > 0 else { keep.insert(id, at: 0); continue }
            guard generation == mine else { return }
            do {
                try await account.save(id)
                ids.insert(id, at: 0)
                room -= 1
            } catch {
                keep.insert(id, at: 0)
            }
        }
        guard generation == mine else { return }
        localIds = keep
        defaults.set(keep, forKey: key)
        accountIds = ids
    }

    /// Signed out: the account's list is not this phone's to show.
    func signedOut() {
        generation += 1
        accountIds = nil
        lastError = nil
    }

    func clear() {
        generation += 1
        localIds = []
        accountIds = nil
        defaults.removeObject(forKey: key)
    }

    /// The saved events as they are now, in the order saved, and how many no longer came back.
    /// One catalogue read holds 50: an account with more shows its 50 newest.
    nonisolated static func resolve(ids: [String], using catalog: any CatalogRepository) async throws
        -> (events: [EventSummary], noLongerOnSale: Int) {
        let wanted = Array(ids.prefix(limit))
        // An empty `ids=` would be the whole catalogue (use-live-events.ts): ask nothing.
        guard !wanted.isEmpty else { return ([], 0) }
        let page = try await catalog.events(EventQuery(ids: wanted, page: 1, pageSize: wanted.count))
        let byId = Dictionary(page.data.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let events = wanted.compactMap { byId[$0] }
        return (events, wanted.count - events.count)
    }
}

/// Whether this account follows each organizer it has looked at, shared by the event page, the
/// organizer screen and Account > Following so they agree. Optimistic, and honest about failing
/// (follow-button.tsx): the button changes at once and changes back if the server refuses.
@MainActor
@Observable
final class FollowStore {
    private(set) var following: [String: Bool] = [:]
    private(set) var busy: Set<String> = []
    @ObservationIgnored private let repository: any EngagementRepository

    init(repository: any EngagementRepository) {
        self.repository = repository
    }

    func isFollowing(_ organizationId: String) -> Bool? { following[organizationId] }

    /// Asks the server; a failure leaves what was known.
    func refresh(_ organizationId: String) async {
        if let status = try? await repository.followStatus(organizationId: organizationId) {
            following[organizationId] = status.following
        }
    }

    /// Follows or unfollows. Throws the server's refusal after putting the old state back.
    func set(_ organizationId: String, following wanted: Bool, source: FollowSource) async throws {
        guard !busy.contains(organizationId) else { return }
        let previous = following[organizationId]
        busy.insert(organizationId)
        following[organizationId] = wanted
        defer { busy.remove(organizationId) }
        do {
            let status = wanted
                ? try await repository.follow(organizationId: organizationId, source: source)
                : try await repository.unfollow(organizationId: organizationId)
            following[organizationId] = status.following
        } catch {
            following[organizationId] = previous
            throw error
        }
    }

    func noteUnfollowed(_ organizationId: String) { following[organizationId] = false }

    /// Signed out: nothing is known about anyone's follows.
    func reset() {
        following = [:]
        busy = []
    }
}

/// GET /capabilities, read once at launch. Until it answers, and when it can't be reached, the
/// features stay on, as their defaults are (features.ts); only the server saying false hides one.
@MainActor
@Observable
final class FeatureFlags {
    private(set) var savedEvents = true
    private(set) var organizerProfiles = true

    func apply(_ capabilities: FeatureCapabilities) {
        savedEvents = capabilities.savedEvents ?? true
        organizerProfiles = capabilities.organizerProfiles ?? true
    }

    func load(from repository: any EngagementRepository) async {
        if let capabilities = try? await repository.capabilities() { apply(capabilities) }
    }
}
