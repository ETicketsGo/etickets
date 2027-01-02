import Foundation

/// Organizer profiles and following them, as the website does (organizers/[id],
/// components/follow-button.tsx, account/following).
///
/// Follows are the account's, on the server (engagement.controller.ts `me/following`). The
/// writes are ordinary `APIClient` requests, so they pass the same gate as every other account
/// write (a profile edit, the SMS switch): blocked in MOCK's network layer (MOCK answers here
/// instead), allowed in QA only for an approved test account in a build that permits writes,
/// and blocked in PROD until the launch is approved.
protocol EngagementRepository: Sendable {
    func organizer(id: String) async throws -> OrganizerProfile
    func followStatus(organizationId: String) async throws -> FollowStatus
    func follow(organizationId: String, source: FollowSource) async throws -> FollowStatus
    func unfollow(organizationId: String) async throws -> FollowStatus
    func following() async throws -> FollowingList
    func capabilities() async throws -> FeatureCapabilities
}

struct RemoteEngagementRepository: EngagementRepository {
    let client: APIClient

    func organizer(id: String) async throws -> OrganizerProfile { try await client.send(CustomerAPI.organizer(id: id)) }
    func followStatus(organizationId: String) async throws -> FollowStatus {
        try await client.send(CustomerAPI.followStatus(organizationId: organizationId))
    }
    func follow(organizationId: String, source: FollowSource) async throws -> FollowStatus {
        try await client.send(CustomerAPI.follow(organizationId: organizationId, source: source))
    }
    func unfollow(organizationId: String) async throws -> FollowStatus {
        try await client.send(CustomerAPI.unfollow(organizationId: organizationId))
    }
    /// The first 50, as the website's Following page asks for.
    func following() async throws -> FollowingList { try await client.send(CustomerAPI.following()) }
    func capabilities() async throws -> FeatureCapabilities { try await client.send(CustomerAPI.capabilities()) }
}

/// MOCK: profiles made from the fixtures, follows in memory for the life of the app. Like the
/// API, following needs a session, and an organizer with no profile is "not found".
actor MockEngagementRepository: EngagementRepository {
    private let session: AuthSession
    private let fixtures: FixtureStore
    private let latency: Duration
    private let flags: FeatureCapabilities
    private var follows: [String: Date] = [:]

    init(session: AuthSession, fixtures: FixtureStore = FixtureStore(), latency: Duration = .zero,
         capabilities: FeatureCapabilities = FeatureCapabilities(savedEvents: true, organizerProfiles: true)) {
        self.session = session
        self.fixtures = fixtures
        self.latency = latency
        self.flags = capabilities
    }

    /// The organizer as the event fixtures describe them, with their events from the browse list.
    func organizer(id: String) async throws -> OrganizerProfile {
        try await wait()
        let details: [EventDetail] = try fixtures.load("event-details")
        guard let source = details.first(where: { $0.organizer.id == id }) else { throw Self.notFound }
        let theirs = Set(details.filter { $0.organizer.id == id }.map(\.id))
        let cards: [EventSummary] = try fixtures.load("events")
        let events = cards.filter { theirs.contains($0.id) }
        let org = source.organizer
        return OrganizerProfile(
            id: org.id, name: org.name, verified: org.verified ?? false,
            memberSince: FixtureStore.authoredOn.addingTimeInterval(-400 * 86_400),
            eventCount: events.count, followerCount: 120 + (follows[id] == nil ? 0 : 1),
            description: org.description, logoUrl: org.logoUrl, website: org.website,
            instagramUrl: org.instagramUrl, events: events)
    }

    func followStatus(organizationId: String) async throws -> FollowStatus {
        try await signedIn()
        return FollowStatus(organizationId: organizationId, following: follows[organizationId] != nil,
                            followedAt: follows[organizationId])
    }

    func follow(organizationId: String, source: FollowSource) async throws -> FollowStatus {
        try await signedIn()
        _ = try await organizer(id: organizationId)
        let at = follows[organizationId] ?? .now
        follows[organizationId] = at
        return FollowStatus(organizationId: organizationId, following: true, followedAt: at)
    }

    func unfollow(organizationId: String) async throws -> FollowStatus {
        try await signedIn()
        follows[organizationId] = nil
        return FollowStatus(organizationId: organizationId, following: false)
    }

    func following() async throws -> FollowingList {
        try await signedIn()
        var items: [FollowingList.Item] = []
        for (id, at) in follows.sorted(by: { $0.value > $1.value }) {
            guard let org = try? await organizer(id: id) else { continue }
            items.append(FollowingList.Item(followedAt: at, organization: .init(
                id: org.id, name: org.name, logoUrl: org.logoUrl, verified: org.verified,
                memberSince: org.memberSince, eventCount: org.eventCount)))
        }
        return FollowingList(items: items, total: items.count)
    }

    func capabilities() async throws -> FeatureCapabilities { flags }

    private static let notFound = APIError.server(status: 404, code: "NOT_FOUND", message: "Organizer not found.")

    private func wait() async throws {
        if latency > .zero { try await Task.sleep(for: latency) }
    }

    private func signedIn() async throws {
        try await wait()
        guard await session.accessToken() != nil else { throw APIError.unauthorized }
    }
}
