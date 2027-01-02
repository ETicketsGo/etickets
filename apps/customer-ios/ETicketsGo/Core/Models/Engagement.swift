import Foundation

// Organizer profiles, following and the feature switches that govern them. Wire models, as in
// Models.swift: field names and optionality follow the API.

/// GET /public/organizers/:id (public-events.service.ts `organizer`). Only an approved organizer
/// has one; anything else answers 404, the same as an id that never existed.
struct OrganizerProfile: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    var verified: Bool? = nil
    var memberSince: Date? = nil
    /// Their PUBLISHED events, the length of `events` (at most 24).
    var eventCount: Int? = nil
    /// A count only: who follows an organizer is never part of a public response.
    var followerCount: Int? = nil
    var description: String? = nil
    /// Paths on the API (or older absolute URLs); see `APIAsset`.
    var logoUrl: String? = nil
    var coverImageUrl: String? = nil
    var website: String? = nil
    var contactEmail: String? = nil
    var contactPhone: String? = nil
    var twitterUrl: String? = nil
    var instagramUrl: String? = nil
    var facebookUrl: String? = nil
    /// Their published events as browse cards, newest published first.
    let events: [EventSummary]

    /// The links the website lists under the profile, in its order, the ones given only.
    var links: [OrganizerLink] {
        [("Website", website), ("X", twitterUrl), ("Instagram", instagramUrl), ("Facebook", facebookUrl)]
            .compactMap { label, value in OrganizerLinks.url(value).map { OrganizerLink(label: label, url: $0) } }
    }
}

struct OrganizerLink: Hashable, Sendable {
    let label: String
    let url: URL
}

enum OrganizerLinks {
    /// An organizer-typed link as something Safari can open: http(s) only, "www.x.com" given a
    /// scheme. Anything else (mailto:, javascript:, junk) is not offered.
    static func url(_ raw: String?) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let text = raw.contains("://") ? raw : "https://\(raw)"
        guard let url = URL(string: text), let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http", url.host()?.contains(".") == true
        else { return nil }
        return url
    }
}

/// Where a follow was made (organizer-follow.service.ts FOLLOW_SOURCES).
enum FollowSource: String, Codable, Sendable {
    case organizerPage = "ORGANIZER_PAGE"
    case eventPage = "EVENT_PAGE"
}

/// GET, PUT and DELETE /me/following/:organizationId.
struct FollowStatus: Codable, Hashable, Sendable {
    let organizationId: String
    let following: Bool
    var followedAt: Date? = nil
}

/// GET /me/following: organizers I follow, newest first; suspended ones are not listed.
struct FollowingList: Codable, Hashable, Sendable {
    struct Item: Codable, Hashable, Sendable, Identifiable {
        struct Organization: Codable, Hashable, Sendable {
            let id: String
            let name: String
            var logoUrl: String? = nil
            var verified: Bool? = nil
            var memberSince: Date? = nil
            var eventCount: Int? = nil
        }

        let followedAt: Date?
        let organization: Organization
        var id: String { organization.id }
    }

    let items: [Item]
    let total: Int
}

/// PUT /me/following/:id body (engagement.controller.ts `followSchema`).
struct FollowBody: Encodable, Sendable {
    let source: FollowSource
}

/// GET /capabilities (discovery/capabilities.controller.ts): the flags read here. Each is on by
/// default (packages/shared-types features.ts FEATURE_DEFAULTS), so absent means on; only an
/// explicit false hides a feature.
struct FeatureCapabilities: Decodable, Sendable, Equatable {
    var savedEvents: Bool? = nil
    var organizerProfiles: Bool? = nil
}
