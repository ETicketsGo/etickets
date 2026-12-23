import Foundation

// Wire models for the customer API. Field names and optionality follow the API exactly,
// cross-checked against the zod schemas the Expo app validates with
// (apps/customer-mobile/src/features/**/schema.ts). They double as Phase 1's domain models;
// keep them in step with the API rather than reshaping them here.

/// A card's venue (public-events.service.ts `cardVenue`). `country` is the market's name and
/// can be null; `timezone` is the venue's IANA zone, which every time on the card is shown in.
struct Venue: Codable, Hashable, Sendable {
    let name: String
    let city: String
    let country: String?
    let timezone: String?
}

struct EventImageVariants: Codable, Hashable, Sendable {
    let thumb: String?
    let cardSmall: String?
    let card: String?
    let bannerSmall: String?
    let banner: String?

    enum CodingKeys: String, CodingKey {
        case thumb, card, banner
        case cardSmall = "card-sm"
        case bannerSmall = "banner-sm"
    }
}

enum EventImageUse: Sendable { case card, banner, thumb }

/// Events carry a picture as server paths. Same preference order as the Expo app
/// (features/events/event-image.ts): the cut for the use, then the original upload.
protocol HasEventImage {
    var imagePath: String? { get }
    var imageVariants: EventImageVariants? { get }
}

extension HasEventImage {
    func imageURL(for use: EventImageUse, base: URL?) -> URL? {
        let candidates: [String?] = switch use {
        case .card: [imageVariants?.card, imageVariants?.cardSmall]
        case .banner: [imageVariants?.banner, imageVariants?.bannerSmall]
        case .thumb: [imageVariants?.thumb, imageVariants?.cardSmall]
        }
        guard let path = (candidates + [imagePath]).compactMap({ $0 }).first(where: { !$0.isEmpty })
        else { return nil }
        if path.hasPrefix("http://") || path.hasPrefix("https://") { return URL(string: path) }
        guard let base else { return nil }
        return URL(string: base.absoluteString + (path.hasPrefix("/") ? path : "/" + path))
    }
}

struct EventSummary: Codable, Hashable, Identifiable, Sendable, HasEventImage {
    let id: String
    let title: String
    let slug: String
    let category: String
    let venue: Venue
    let organizer: String
    let nextSessionAt: Date?
    let fromPriceMinor: Int?
    let currency: String
    /// All-in price display (#785). `var` optionals so older JSON still decodes and
    /// memberwise inits keep working. See PriceDisplay in Formatting.swift.
    var priceDisplayMode: String? = nil
    var fromPriceIncludesFees: Bool? = nil
    var fromPriceWithheld: Bool? = nil
    let imagePath: String?
    let imageVariants: EventImageVariants?
}

struct MovieSummary: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let title: String
    let slug: String
    let posterUrl: String?
    let certificate: String?
    let language: String?
    let genres: [String]
    let runtimeMinutes: Int?
}

/// GET /public/discovery
struct DiscoveryFeed: Codable, Hashable, Sendable {
    let nowShowing: [MovieSummary]
    let trendingEvents: [EventSummary]
    let thisWeekend: [EventSummary]
    let categories: [String]
}

struct PageMeta: Codable, Hashable, Sendable {
    let page: Int
    let pageSize: Int
    let total: Int
    let totalPages: Int
}

/// The API's pagination envelope (packages/shared-types/src/api.ts).
struct Page<Item: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    let data: [Item]
    let meta: PageMeta
}

/// "Only N left" or "Filling fast", decided by the API from the organizer's setting. The app only
/// draws it: `available` is capped at one order and is not stock. kind is FEW_LEFT or FILLING_FAST.
struct AvailabilityBadge: Codable, Hashable, Sendable {
    let kind: String
    var count: Int? = nil

    /// The words for the badge, or nil for a kind this build does not know.
    var text: String? {
        switch kind {
        case "FEW_LEFT": return count.map { "Only \($0) left" }
        case "FILLING_FAST": return "Filling fast"
        default: return nil
        }
    }
}

struct TicketTypeOption: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    let priceMinor: Int
    /// The one-ticket total with every fee in it, sent in an all-in market (#785). Display only.
    var allInPriceMinor: Int? = nil
    let currency: String
    let maxPerOrder: Int
    let available: Int
    /// Optional: an older API does not send it, and then nothing is said about stock.
    var availabilityBadge: AvailabilityBadge? = nil
}

struct EventSession: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let startsAt: Date
    let endsAt: Date
    let status: String
    let seatBased: Bool?
    let ticketTypes: [TicketTypeOption]
    /// The most urgent badge among this date's tickets. Optional, as above.
    var availabilityBadge: AvailabilityBadge? = nil
    /// The zone this session is shown in: the cinema's for a screening, else the venue's.
    let timeZone: String?
}

/// GET /public/events/:slug
struct EventDetail: Codable, Hashable, Identifiable, Sendable, HasEventImage {
    struct DetailVenue: Codable, Hashable, Sendable {
        let id: String
        let name: String
        let city: String
        let country: String?
        let address: String?
    }

    struct Organizer: Codable, Hashable, Sendable {
        let id: String
        let name: String
    }

    let id: String
    let title: String
    let slug: String
    let experienceType: String
    let category: String
    let description: String?
    let refundPolicy: String?
    let feeMode: String
    /// "all_in" (the US) or "itemised"; absent means itemised (#785).
    var priceDisplayMode: String? = nil
    let venue: DetailVenue
    let organizer: Organizer
    let sessions: [EventSession]
    let imagePath: String?
    let imageVariants: EventImageVariants?
    /// The venue's zone (public-events.service.ts); sessions may carry their own.
    let timeZone: String?
    /// Whether the organiser takes payment at the venue (CASH reservations).
    var cashAccepted: Bool?
}

struct Movie: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let title: String
    let slug: String
    let synopsis: String?
    let runtimeMinutes: Int
    let certificate: String?
    let language: String
    let genres: [String]
    let releaseDate: String?
    let posterUrl: String?
    let trailerUrl: String?
    let cast: [String]
    let director: String?
}

struct MovieShow: Codable, Hashable, Identifiable, Sendable {
    struct ShowVenue: Codable, Hashable, Sendable {
        let id: String
        let name: String
        let city: String
        let country: String?
        /// Additive field proposed in PR #462; absent from older servers.
        let timezone: String?
    }

    struct Cinema: Codable, Hashable, Sendable {
        let id: String
        let name: String
        let brand: String?
        /// The only zone a show carries today (movies.service.ts); a show without a cinema has none.
        let timezone: String?
    }

    struct Screen: Codable, Hashable, Sendable {
        let id: String
        let name: String
    }

    let sessionId: String
    let eventId: String
    let eventSlug: String
    let startsAt: Date
    let endsAt: Date
    let venue: ShowVenue
    let cinema: Cinema?
    let screen: Screen?
    let format: String?
    let language: String
    let currency: String
    let fromPriceMinor: Int?
    var priceDisplayMode: String? = nil
    var fromPriceIncludesFees: Bool? = nil
    var fromPriceWithheld: Bool? = nil
    let seatingType: String
    let availability: String
    let seatsAvailable: Int?
    let seatsTotal: Int?
    /// The show's calendar date in the cinema's zone, when the API knows it.
    let localDate: String?

    var id: String { sessionId }
    /// The cinema's zone, else the venue's (general admission has no cinema).
    var timeZone: String? { cinema?.timezone ?? venue.timezone }
}

/// GET /public/movies/:slug/shows
struct MovieShows: Codable, Hashable, Sendable {
    let movie: Movie
    let shows: [MovieShow]
}

/// GET /tickets
struct Ticket: Codable, Hashable, Identifiable, Sendable {
    struct TicketEvent: Codable, Hashable, Sendable {
        let title: String
        let slug: String
    }

    let id: String
    let serial: String
    let status: String
    let holderName: String?
    let ticketType: String
    let event: TicketEvent
    let startsAt: Date
    /// Optional on purpose: tickets.service.ts withholds the presentable value from a viewer
    /// who may see a ticket but not present it.
    var qrToken: String?
    /// The server-rendered code (PNG data URL). The only thing the app shows at the gate: the
    /// server decides what is presentable (it may be a vendor barcode), so the app never
    /// builds a code from the token itself.
    let qrDataUrl: String?
    let bookingId: String
    let bookingRef: String?
    let experienceType: String
    let seatLabel: String?
    let venueName: String?
    let screenName: String?
    let cinemaName: String?
    let assignmentStatus: String
    let attendeeName: String?
    let ownedByViewer: Bool
    let assignedToViewer: Bool
    /// The zone the ticket's time is printed in (tickets.service.ts `showTimezone`).
    let timezone: String?
    /// A third-party gate code that replaces ours, and its symbology. When the format is not
    /// QR the server sends no qrDataUrl; rendering other symbologies is a later phase.
    let vendorBarcode: String?
    let vendorBarcodeFormat: String?
    /// Never sent by the API. Set only on the offline copy, which drops `qrToken`, to remember
    /// whether the server let this viewer present the ticket when it was saved.
    var cachedPresentable: Bool?

    /// Whether this viewer may present the ticket at the gate. The server withholds `qrToken`
    /// (null) from a viewer who may see a ticket but not use it, e.g. the buyer of a ticket
    /// they transferred. Missing or empty counts as withheld.
    var isPresentable: Bool {
        if let token = qrToken { return !token.isEmpty }
        return cachedPresentable ?? false
    }

    /// The copy kept for offline use: the signed credential removed, the server-rendered
    /// image (which is all the screen shows) and the presentability decision kept.
    func offlineCopy() -> Ticket {
        var copy = self
        copy.cachedPresentable = isPresentable
        copy.qrToken = nil
        return copy
    }
}

/// GET /bookings (paginated) and GET /bookings/:id — the fields the Expo app validates
/// (apps/customer-mobile/src/features/bookings/schema.ts `bookingSchema`).
struct Booking: Codable, Hashable, Identifiable, Sendable {
    struct BookingEvent: Codable, Hashable, Sendable {
        let title: String
        let slug: String
    }

    struct BookingSession: Codable, Hashable, Sendable {
        let startsAt: Date
    }

    struct Counts: Codable, Hashable, Sendable {
        let tickets: Int
    }

    let id: String
    let eventId: String
    let eventSessionId: String
    let reference: String?
    let buyerName: String
    let buyerEmail: String
    let status: String
    let currency: String
    let subtotalMinor: Int
    let bookingFeeMinor: Int
    let paymentFeeMinor: Int
    let discountMinor: Int
    let customerFeeMinor: Int
    let totalMinor: Int
    let holdExpiresAt: Date?
    let confirmedAt: Date?
    let cancelledAt: Date?
    let createdAt: Date
    let event: BookingEvent
    let eventSession: BookingSession
    let counts: Counts?

    enum CodingKeys: String, CodingKey {
        case id, eventId, eventSessionId, reference, buyerName, buyerEmail, status, currency
        case subtotalMinor, bookingFeeMinor, paymentFeeMinor, discountMinor, customerFeeMinor, totalMinor
        case holdExpiresAt, confirmedAt, cancelledAt, createdAt, event, eventSession
        case counts = "_count"
    }

    var ticketCount: Int { counts?.tickets ?? 0 }
}

/// GET /auth/me — `AuthenticatedUser` in packages/shared-types/src/api.ts.
struct AuthenticatedUser: Codable, Hashable, Sendable {
    let id: String
    /// `nil` for an account made with a phone number and no email yet: /auth/me never sends
    /// the placeholder address such accounts have on the server (auth.controller.ts).
    let email: String?
    let fullName: String
    let roles: [String]
    let organizationId: String?
}
