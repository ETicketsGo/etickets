import Foundation
import Observation

/// Saved events: the heart on an event, as the website keeps them (customer-web lib/saved.ts).
///
/// On this device, not the account: the website keeps them in the browser's storage, and the API
/// has no saved-events endpoint, so there is nothing on the server to write to and no sign-in is
/// needed. Like the website, at most 50, newest first, and only the ids are kept - the Saved
/// list asks the catalogue for each event's current details (`/public/events?ids=`), so a saved
/// show never keeps an old price or date, and one no longer on sale drops out
/// (customer-web lib/use-live-events.ts `useSavedEvents`).
@MainActor
@Observable
final class SavedEventsStore {
    /// The website's cap (lib/saved.ts), and the API's `ids` limit.
    nonisolated static let limit = 50

    private(set) var ids: [String]
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let key: String

    init(defaults: UserDefaults = .standard, environment: AppEnvironment) {
        self.defaults = defaults
        key = "etg.savedEvents.\(environment.rawValue)"
        ids = defaults.stringArray(forKey: key) ?? []
    }

    func isSaved(_ id: String) -> Bool { ids.contains(id) }

    /// Saves or un-saves; returns whether the event is now saved.
    @discardableResult
    func toggle(_ id: String) -> Bool {
        if isSaved(id) {
            ids.removeAll { $0 == id }
        } else {
            ids = Array(([id] + ids).prefix(Self.limit))
        }
        defaults.set(ids, forKey: key)
        return isSaved(id)
    }

    func remove(_ id: String) {
        guard isSaved(id) else { return }
        toggle(id)
    }

    func clear() {
        ids = []
        defaults.removeObject(forKey: key)
    }

    /// The saved events as they are now, in the order saved, and how many no longer came back.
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
