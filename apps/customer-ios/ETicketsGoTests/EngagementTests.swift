import Foundation
import Testing
@testable import ETicketsGo

private final class EngagementBundleToken {}

private let qaWrites = AppConfiguration(environment: .qa, apiBaseURL: URL(string: "https://api-qa.eticketsgo.com/api")!,
                                        allowsMutations: true, qaTestAccounts: ["approved@example.com"])
private let prodLocked = AppConfiguration(environment: .prod, apiBaseURL: URL(string: "https://api.eticketsgo.com/api")!,
                                          allowsMutations: true)

/// A signed-in QA account that is NOT on the approved list.
private struct UnapprovedToken: AccessTokenProviding {
    func accessToken() async -> String? { "test-token" }
    func refreshAfterUnauthorized(rejected: String) async -> Bool { false }
    func mayWriteInQA() async -> Bool { false }
}

private func signedInSession() -> AuthSession {
    AuthSession(store: InMemoryTokenStore(StoredSession(tokens: TokenPair(accessToken: "a", refreshToken: "r"), identity: "x", user: nil)),
                configuration: .mock) { _ in TokenPair(accessToken: "a2", refreshToken: "r2") }
}

private func signedOutSession() -> AuthSession {
    AuthSession(store: InMemoryTokenStore(), configuration: .mock) { _ in TokenPair(accessToken: "a2", refreshToken: "r2") }
}

private func freshDefaults() -> UserDefaults { UserDefaults(suiteName: "etg.tests.\(UUID().uuidString)")! }

@Suite("Event images (public-events.service.ts `images`)")
struct EventGalleryTests {
    @Test("The recorded QA event decodes its images[], with the full copy and focal point")
    func recordedImages() throws {
        let url = try #require(Bundle(for: EngagementBundleToken.self).url(forResource: "qa-event-detail", withExtension: "json"))
        let event = try JSONDecoder.etg.decode(EventDetail.self, from: Data(contentsOf: url))
        let images = try #require(event.images)
        #expect(images.count == 1)
        #expect(images[0].variants?.full?.hasSuffix("/full?v=e262ecb86cf2ca54") == true)
        #expect(images[0].focalPoint != nil)
        // One image: the page keeps the single cover.
        #expect(event.gallery.count == 1)
        let base = URL(string: "https://api-qa.eticketsgo.com/api")!
        #expect(images[0].imageURL(for: .full, base: base)?.absoluteString.hasPrefix("https://api-qa.eticketsgo.com/api/public/events/") == true)
        // Organizer fields the API sends on event detail decode (null here).
        #expect(event.organizer.logoUrl == nil && event.organizer.website == nil)
    }

    @Test("Without images[] (an older API) the gallery is the cover alone, or nothing")
    func fallback() throws {
        let events: [EventDetail] = try FixtureStore(dayShift: 0).load("event-details")
        let noPicture = try #require(events.first { $0.id == "evt-comedy" })
        #expect(noPicture.images == nil && noPicture.gallery.isEmpty)
    }

    @Test("The MOCK jazz night has three photos, shipped in the app")
    func mockGallery() throws {
        let events: [EventDetail] = try FixtureStore(dayShift: 0).load("event-details")
        let jazz = try #require(events.first { $0.id == "evt-jazz" })
        #expect(jazz.gallery.count == 3)
        for image in jazz.gallery {
            let url = try #require(image.imageURL(for: .banner, base: nil))
            #expect(url.isFileURL && FileManager.default.fileExists(atPath: url.path()))
        }
        #expect(jazz.organizer.description?.isEmpty == false)
        #expect(OrganizerLinks.url(jazz.organizer.website) != nil)
    }

    @Test("Asset paths: the API base plus the path; absolute URLs pass through; empty is nothing")
    func assetURLs() {
        let base = URL(string: "https://api.example.com/api")!
        #expect(APIAsset.url("/public/organizers/o1/logo?v=1", base: base)?.absoluteString == "https://api.example.com/api/public/organizers/o1/logo?v=1")
        #expect(APIAsset.url("https://cdn.example.com/a.png", base: base)?.absoluteString == "https://cdn.example.com/a.png")
        #expect(APIAsset.url("", base: base) == nil)
        #expect(APIAsset.url(nil, base: base) == nil)
        #expect(APIAsset.url("/x", base: nil) == nil)
    }
}

@Suite("Following organizers (engagement.controller.ts me/following)")
struct FollowingTests {
    @Test("Requests: PUT and DELETE /me/following/:id with the source; GET the list and one status")
    func requests() async throws {
        let client = APIClient(configuration: qaWrites, transport: StubTransport(), tokens: WriterToken())
        let put = try await client.makeRequest(CustomerAPI.follow(organizationId: "org 1", source: .eventPage))
        #expect(put.httpMethod == "PUT" && put.url?.path() == "/api/me/following/org%201")
        let body = try #require(put.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: String])
        #expect(body == ["source": "EVENT_PAGE"])
        #expect(put.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")

        let delete = try await client.makeRequest(CustomerAPI.unfollow(organizationId: "org-1"))
        #expect(delete.httpMethod == "DELETE" && delete.url?.path() == "/api/me/following/org-1")

        let list = try await client.makeRequest(CustomerAPI.following())
        #expect(list.httpMethod == "GET" && list.url?.path() == "/api/me/following")
        #expect(list.url?.query()?.contains("pageSize=50") == true)

        let status = try await client.makeRequest(CustomerAPI.followStatus(organizationId: "org-1"))
        #expect(status.url?.path() == "/api/me/following/org-1")

        let profile = try await client.makeRequest(CustomerAPI.organizer(id: "org-1"))
        #expect(profile.url?.path() == "/api/public/organizers/org-1")
        #expect(profile.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test("Follow writes pass the same gate as other account writes: QA needs an approved account, PROD the launch")
    func writeGate() async throws {
        let unapproved = StubTransport(json: #"{"organizationId":"o1","following":true}"#)
        let repo = RemoteEngagementRepository(client: APIClient(configuration: qaWrites, transport: unapproved, tokens: UnapprovedToken()))
        await #expect(throws: APIError.mutationBlocked(.qa)) { _ = try await repo.follow(organizationId: "o1", source: .eventPage) }
        await #expect(throws: APIError.mutationBlocked(.qa)) { _ = try await repo.unfollow(organizationId: "o1") }
        #expect(unapproved.requests.isEmpty)
        // Reading is not a write.
        _ = try await repo.followStatus(organizationId: "o1")
        #expect(unapproved.requests.count == 1)

        let approved = StubTransport(json: #"{"organizationId":"o1","following":true,"followedAt":"2026-12-01T10:00:00.000Z"}"#)
        let ok = RemoteEngagementRepository(client: APIClient(configuration: qaWrites, transport: approved, tokens: WriterToken()))
        let status = try await ok.follow(organizationId: "o1", source: .organizerPage)
        #expect(status.following && approved.requests.count == 1)

        let prod = StubTransport()
        let locked = RemoteEngagementRepository(client: APIClient(configuration: prodLocked, transport: prod, tokens: WriterToken()))
        await #expect(throws: APIError.mutationBlocked(.prod)) { _ = try await locked.follow(organizationId: "o1", source: .eventPage) }
        #expect(prod.requests.isEmpty)
    }

    @Test("GET /me/following decodes as the service returns it")
    func decodeList() throws {
        let json = #"""
        {"items":[{"followedAt":"2026-12-01T10:00:00.000Z","organization":{"id":"o1","name":"Riverside Live","logoUrl":null,"verified":true,"memberSince":"2025-03-01T00:00:00.000Z","eventCount":3},"preferences":{"organizationId":"o1","newEvents":true,"emailUpdates":false}}],"total":1,"page":1,"pageSize":50}
        """#
        let list = try JSONDecoder.etg.decode(FollowingList.self, from: Data(json.utf8))
        #expect(list.total == 1 && list.items[0].organization.name == "Riverside Live")
        #expect(FollowingViewModel.since(list.items[0].organization).hasSuffix("3 live events"))
    }

    @Test("MOCK: following needs a session; follow, list and unfollow round-trip; unknown organizers are not found")
    func mockRoundTrip() async throws {
        let guest = MockEngagementRepository(session: signedOutSession(), fixtures: FixtureStore(dayShift: 0))
        await #expect(throws: APIError.unauthorized) { _ = try await guest.follow(organizationId: "org-evt-jazz", source: .eventPage) }

        let repo = await MockEngagementRepository(session: signedInSession(), fixtures: FixtureStore(dayShift: 0))
        #expect(try await repo.following().items.isEmpty)
        #expect(try await repo.follow(organizationId: "org-evt-jazz", source: .eventPage).following)
        #expect(try await repo.followStatus(organizationId: "org-evt-jazz").following)
        #expect(try await repo.following().items.map(\.organization.id) == ["org-evt-jazz"])
        #expect(try await repo.unfollow(organizationId: "org-evt-jazz").following == false)
        #expect(try await repo.following().items.isEmpty)
        await #expect(throws: APIError.server(status: 404, code: "NOT_FOUND", message: "Organizer not found.")) {
            _ = try await repo.follow(organizationId: "org-nobody", source: .eventPage)
        }
    }

    @Test("The follow button is optimistic and puts the old state back when the server refuses")
    @MainActor
    func optimisticRevert() async throws {
        let refused = RemoteEngagementRepository(client: APIClient(configuration: qaWrites, transport: StubTransport(), tokens: UnapprovedToken()))
        let store = FollowStore(repository: refused)
        await #expect(throws: APIError.mutationBlocked(.qa)) { try await store.set("o1", following: true, source: .eventPage) }
        #expect(store.isFollowing("o1") == nil)
        #expect(store.busy.isEmpty)

        let mock = FollowStore(repository: await MockEngagementRepository(session: signedInSession(), fixtures: FixtureStore(dayShift: 0)))
        try await mock.set("org-evt-jazz", following: true, source: .eventPage)
        #expect(mock.isFollowing("org-evt-jazz") == true)
        mock.reset()
        #expect(mock.isFollowing("org-evt-jazz") == nil)
    }
}

@Suite("Organizer profile (GET /public/organizers/:id)")
struct OrganizerProfileTests {
    @Test("Decodes the service's shape, events as browse cards")
    func decode() throws {
        let json = #"""
        {"id":"o1","name":"Riverside Live","verified":true,"memberSince":"2025-03-01T00:00:00.000Z","eventCount":1,"approved":true,
         "publishedEventCount":4,"followerCount":12,"description":"Open-air music.","logoUrl":"/public/organizers/o1/logo?v=ab",
         "coverImageUrl":null,"website":"riverside.example.com","contactEmail":"hi@example.com","contactPhone":"+919000000000",
         "twitterUrl":null,"instagramUrl":"https://instagram.com/riverside","facebookUrl":"javascript:alert(1)",
         "events":[{"id":"e1","contentLabel":null,"title":"Jazz","slug":"jazz","category":"live-music","typeLabel":null,
           "venue":{"name":"Lawn","city":"Hyderabad","country":"India","timezone":"Asia/Kolkata"},"organizer":"Riverside Live",
           "imagePath":null,"imageVariants":null,"nextSessionAt":"2026-12-20T14:00:00.000Z","fromPriceMinor":79900,"currency":"INR"}]}
        """#
        let org = try JSONDecoder.etg.decode(OrganizerProfile.self, from: Data(json.utf8))
        #expect(org.events.count == 1 && org.followerCount == 12)
        // Website given a scheme; the javascript: link is never offered.
        #expect(org.links.map(\.label) == ["Website", "Instagram"])
        #expect(org.links.first?.url.absoluteString == "https://riverside.example.com")
        #expect(OrganizerViewModel.since(org).hasSuffix("1 live event"))
    }

    @Test("MOCK profiles come from the event fixtures; an unknown id is not found")
    func mockProfile() async throws {
        let repo = MockEngagementRepository(session: signedOutSession(), fixtures: FixtureStore(dayShift: 0))
        let org = try await repo.organizer(id: "org-evt-jazz")
        #expect(org.name == "Riverside Live" && org.verified == true)
        #expect(org.events.map(\.id) == ["evt-jazz"])
        await #expect(throws: APIError.self) { _ = try await repo.organizer(id: "org-nobody") }
    }
}

@Suite("Saved events (customer-web lib/saved.ts, use-live-events.ts)")
@MainActor
struct SavedEventsTests {
    @Test("Toggle saves newest first, un-saves, keeps at most 50, and survives a relaunch")
    func toggle() {
        let defaults = freshDefaults()
        let store = SavedEventsStore(defaults: defaults, environment: .mock)
        #expect(store.toggle("a") && store.toggle("b"))
        #expect(store.ids == ["b", "a"])
        #expect(store.toggle("a") == false)
        #expect(store.ids == ["b"])
        for i in 0..<60 { store.toggle("e\(i)") }
        #expect(store.ids.count == SavedEventsStore.limit && store.ids.first == "e59")
        #expect(SavedEventsStore(defaults: defaults, environment: .mock).ids == store.ids)
        // Each environment keeps its own list: QA ids mean nothing to PROD.
        #expect(SavedEventsStore(defaults: defaults, environment: .qa).ids.isEmpty)
        store.clear()
        #expect(SavedEventsStore(defaults: defaults, environment: .mock).ids.isEmpty)
    }

    @Test("The list is asked for by id, in the order saved; anything not returned is counted, not shown")
    func resolve() async throws {
        let catalog = MockCatalogRepository(fixtures: FixtureStore(dayShift: 0), latency: .zero)
        let (events, gone) = try await SavedEventsStore.resolve(ids: ["evt-run", "evt-gone", "evt-jazz"], using: catalog)
        #expect(events.map(\.id) == ["evt-run", "evt-jazz"])
        #expect(gone == 1)
        #expect(SavedEventsViewModel.goneNote(gone) == "1 saved event is no longer on sale, so it is not shown.")
        #expect(SavedEventsViewModel.goneNote(0) == nil)
        let none = try await SavedEventsStore.resolve(ids: [], using: catalog)
        #expect(none.events.isEmpty && none.noLongerOnSale == 0)
    }

    @Test("The ids go to GET /public/events as one comma-separated `ids`")
    func idsQuery() async throws {
        let client = APIClient(configuration: qaWrites, transport: StubTransport())
        let request = try await client.makeRequest(CustomerAPI.events(EventQuery(ids: ["a", "b"], page: 1, pageSize: 2)))
        let items = URLComponents(url: try #require(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(items.first { $0.name == "ids" }?.value == "a,b")
        #expect(items.first { $0.name == "pageSize" }?.value == "2")
        let plain = try await client.makeRequest(CustomerAPI.events(EventQuery()))
        #expect(plain.url?.query()?.contains("ids") != true)
    }
}

@Suite("Capabilities (GET /capabilities)")
@MainActor
struct CapabilityTests {
    @Test("On unless the server says false; an older server without the flags keeps them on")
    func flags() throws {
        let flags = FeatureFlags()
        #expect(flags.savedEvents && flags.organizerProfiles)
        let off = try JSONDecoder.etg.decode(FeatureCapabilities.self, from: Data(#"{"savedEvents":false,"organizerProfiles":true,"phoneSignIn":true}"#.utf8))
        flags.apply(off)
        #expect(!flags.savedEvents && flags.organizerProfiles)
        flags.apply(try JSONDecoder.etg.decode(FeatureCapabilities.self, from: Data(#"{"apnsRegistration":false}"#.utf8)))
        #expect(flags.savedEvents && flags.organizerProfiles)
    }

    @Test("Read from the public /capabilities with no token")
    func request() async throws {
        let request = try await APIClient(configuration: qaWrites, transport: StubTransport()).makeRequest(CustomerAPI.capabilities())
        #expect(request.url?.path() == "/api/capabilities" && request.value(forHTTPHeaderField: "Authorization") == nil)
    }
}
