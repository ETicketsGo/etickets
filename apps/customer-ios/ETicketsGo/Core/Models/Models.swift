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
    /// The whole picture, uncropped (event-images.ts `full`): the full-screen viewer's copy.
    var full: String? = nil

    enum CodingKeys: String, CodingKey {
        case thumb, card, banner, full
        case cardSmall = "card-sm"
        case bannerSmall = "banner-sm"
    }
}

enum EventImageUse: Sendable { case card, banner, thumb, full }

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
        case .full: [imageVariants?.full]
        }
        return APIAsset.url((candidates + [imagePath]).compactMap { $0 }.first { !$0.isEmpty }, base: base)
    }
}

/// A picture the API names by path (event images, organizer logos): `apiAssetUrl` on the
/// website (web-kit api.ts) - the API base plus the path; an absolute URL passes through.
/// `bundle:<file>` is the MOCK fixtures' own pictures, shipped in the app (no network in MOCK).
enum APIAsset {
    static func url(_ path: String?, base: URL?, bundle: Bundle = .main) -> URL? {
        guard let path, !path.isEmpty else { return nil }
        if path.hasPrefix("http://") || path.hasPrefix("https://") { return URL(string: path) }
        if path.hasPrefix("bundle:") {
            let file = String(path.dropFirst("bundle:".count)) as NSString
            return bundle.url(forResource: file.deletingPathExtension, withExtension: file.pathExtension)
        }
        guard let base else { return nil }
        return URL(string: base.absoluteString + (path.hasPrefix("/") ? path : "/" + path))
    }
}

/// One of an event's pictures (event-image.ts `eventImagesView`), cover first.
struct EventImage: Codable, Hashable, Identifiable, Sendable, HasEventImage {
    struct FocalPoint: Codable, Hashable, Sendable {
        let x: Double
        let y: Double
    }

    let id: String
    let path: String
    let variants: EventImageVariants?
    var focalPoint: FocalPoint? = nil

    var imagePath: String? { path }
    var imageVariants: EventImageVariants? { variants }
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
    /// IN_PERSON, ONLINE or HYBRID. An ONLINE event's venue is a placeholder.
    var attendanceMode: String? = nil
    /// DEMO or TEST outside production (common/content-label.ts); always null in production.
    var contentLabel: String? = nil

    var isOnline: Bool { attendanceMode?.uppercased() == "ONLINE" }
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
    /// ON_SALE, NOT_YET or CLOSED (public-events.service.ts `ticketSaleWindow`). Absent = on sale.
    var saleState: String? = nil
    var salesStartAt: Date? = nil

    var isOnSale: Bool { saleState == nil || saleState?.uppercased() == "ON_SALE" }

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
    /// When sales close; after the start for events that sell while they run (sales-window.ts).
    var salesCloseAt: Date? = nil
    var started: Bool? = nil

    /// Started, and tickets can still be bought (customer-mobile sales-window.ts `isRunningOnSale`).
    func isRunningOnSale(now: Date = .now) -> Bool {
        startsAt <= now && now < (salesCloseAt ?? startsAt)
    }

    /// Whether tickets can still be bought at all.
    func salesOpen(now: Date = .now) -> Bool {
        endsAt > now && (startsAt > now || isRunningOnSale(now: now))
    }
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
        /// Set by ETicketsGo after checking the organizer (organization.verified).
        var verified: Bool? = nil
        /// A path on the API (or an older absolute URL); see `APIAsset`.
        var logoUrl: String? = nil
        var description: String? = nil
        var website: String? = nil
        var instagramUrl: String? = nil
        /// The legal seller, shown before payment. Nil until the organizer is approved with a legal name.
        var seller: Seller? = nil
    }

    /// A performer as the page lists them (public-events.service.ts `publicArtists`).
    struct Artist: Codable, Hashable, Sendable {
        let name: String
        var role: String? = nil
        var bio: String? = nil
    }

    struct Seller: Codable, Hashable, Sendable {
        let legalName: String
        let city: String?
        let region: String?
        let country: String?

        var line: String {
            ([legalName] + [city, region, country].compactMap { $0 }.filter { !$0.isEmpty }).joined(separator: ", ")
        }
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
    /// Every picture the organizer gave, cover first (public-events.service.ts `images`).
    /// Absent from an API that predates galleries.
    var images: [EventImage]? = nil
    /// The venue's zone (public-events.service.ts); sessions may carry their own.
    let timeZone: String?
    /// Whether the organiser takes payment at the venue (CASH reservations).
    var cashAccepted: Bool?
    var attendanceMode: String? = nil
    /// False while paid tickets can't be paid for yet (organizer finishing payment setup).
    var paidSalesReady: Bool? = nil
    /// True for an event whose dates are all over; `sessions` is then empty.
    var ended: Bool? = nil
    var endedAt: Date? = nil
    /// DEMO or TEST outside production (common/content-label.ts); always null in production.
    var contentLabel: String? = nil
    /// The youngest age admitted, in years: 16 means "16+". Null when the organizer hasn't said.
    var ageLimit: Int? = nil
    /// The organizer's terms, one per line (shown as a numbered list, as on the website).
    var termsAndConditions: String? = nil
    var artists: [Artist]? = nil

    var isOnline: Bool { attendanceMode?.uppercased() == "ONLINE" }

    /// What the page's picture area shows, as the website's event page does: every image, or
    /// just the cover from an API that predates galleries, or nothing.
    var gallery: [EventImage] {
        if let images, !images.isEmpty { return images }
        guard let imagePath, !imagePath.isEmpty else { return [] }
        return [EventImage(id: "cover", path: imagePath, variants: imageVariants)]
    }
    var paidSalesBlocked: Bool { paidSalesReady == false }

    /// The terms as separate points: blank lines dropped, leading list markers ("1.", "-", "•")
    /// removed, since the screen numbers them itself.
    var terms: [String] {
        (termsAndConditions ?? "").split(whereSeparator: \.isNewline).map { line in
            line.trimmingCharacters(in: .whitespaces)
                .replacingOccurrences(of: #"^(\d+[.)]|[-•*])\s*"#, with: "", options: .regularExpression)
        }
        .filter { !$0.isEmpty }
    }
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
    var holderName: String?
    let ticketType: String
    let event: TicketEvent
    let startsAt: Date
    /// When the session ends (tickets.service.ts, additive Dec 2026). Nil from an older server
    /// and in offline copies saved before it, in which case the app falls back to a fixed
    /// window after the start (`OfflineTicketPolicy`).
    var endsAt: Date? = nil
    /// Optional on purpose: tickets.service.ts withholds the presentable value from a viewer
    /// who may see a ticket but not present it.
    var qrToken: String?
    /// The server-rendered code (PNG data URL). The only thing the app shows at the gate: the
    /// server decides what is presentable (it may be a vendor barcode), so the app never
    /// builds a code from the token itself.
    let qrDataUrl: String?
    /// Set when the show (or the whole event) was cancelled: the ticket cannot be used and the
    /// API sends no code for it. Absent on older APIs and in offline copies saved before it.
    var showCancellation: ShowCancellation? = nil
    let bookingId: String
    let bookingRef: String?
    let experienceType: String
    let seatLabel: String?
    let venueName: String?
    var attendanceMode: String? = nil
    let screenName: String?
    let cinemaName: String?
    /// UNASSIGNED, ASSIGNED, INVITED, ACCEPTED or DECLINED (ADR-031, attendees.service.ts).
    var assignmentStatus: String
    var attendeeName: String?
    /// Whether the viewer is the ticket's CURRENT holder (tickets.service.ts `ownedByViewer`):
    /// only they may assign, invite or transfer it.
    var ownedByViewer: Bool
    var assignedToViewer: Bool
    /// True once an accepted TRANSFER moved the ticket away from its buyer (tickets.service.ts
    /// `transferred`). Absent from an older server and from offline copies saved before it.
    var transferred: Bool? = nil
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
        /// IN_PERSON, ONLINE or HYBRID (booking detail only).
        var attendanceMode: String? = nil
        /// The organizer's refund terms (booking detail only). The server's defaults apply when absent.
        var refundsEnabled: Bool? = nil
        var refundCutoffHours: Int? = nil
        var refundPolicy: String? = nil
    }

    /// The payment row, when the API includes it: SUCCEEDED, REFUNDED, PARTIALLY_REFUNDED, …
    struct PaymentState: Codable, Hashable, Sendable {
        let status: String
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
    /// ONLINE or CASH (pay at the venue). Older responses omit it.
    var paymentMethod: String? = nil
    var taxMinor: Int? = nil
    /// The venue's IANA zone (bookings.service.ts `bookingTimeZone`); the start time is shown in it.
    var timeZone: String? = nil
    var payment: PaymentState? = nil
    /// The booking's stored tax lines and all-in fees (detail only), for the same breakdown as checkout.
    var taxLines: [TaxLine]? = nil
    var customerFeeInclusiveMinor: Int? = nil
    /// A payment that reached the server after this booking ended (restored, or refunded). Absent
    /// from an older API and from the list endpoint.
    var latePayment: LatePayment? = nil
    /// Set when the show (or the whole event) was cancelled. The booking stays CONFIRMED until
    /// the refund runs, so this is the only sign of it. Absent on older APIs.
    var showCancellation: ShowCancellation? = nil
    /// The join link of an online or hybrid event, for whoever holds the booking (detail only;
    /// bookings.controller.ts `withOnlineAccess`). Nil when there is none or it is not https.
    var onlineAccess: OnlineAccess? = nil
    /// What was ordered (detail only): ticket, add-on and bundle lines.
    var items: [OrderLine]? = nil

    enum CodingKeys: String, CodingKey {
        case id, eventId, eventSessionId, reference, buyerName, buyerEmail, status, currency, showCancellation, onlineAccess, items
        case subtotalMinor, bookingFeeMinor, paymentFeeMinor, discountMinor, customerFeeMinor, totalMinor
        case holdExpiresAt, confirmedAt, cancelledAt, createdAt, event, eventSession, latePayment
        case counts = "_count"
        case paymentMethod, taxMinor, timeZone, payment, taxLines, customerFeeInclusiveMinor
    }

    var ticketCount: Int { counts?.tickets ?? 0 }

    var isPayAtVenue: Bool { paymentMethod?.uppercased() == "CASH" }

    /// "Paid" only when money has actually moved, as on Android (bookings/schema.ts `amountLabel`).
    var amountLabel: String {
        if totalMinor <= 0 { return "Total" }
        let moved: Set<String> = ["SUCCEEDED", "REFUNDED", "PARTIALLY_REFUNDED"]
        if let payment { return moved.contains(payment.status.uppercased()) ? "Total paid" : "Total" }
        if isPayAtVenue { return "To pay at the venue" }
        return ["CONFIRMED", "REFUNDED", "PARTIALLY_REFUNDED"].contains(status.uppercased()) ? "Total paid" : "Total"
    }
}

/// One issued document for a booking (GET /receipts/booking/:id; receipts.service.ts
/// `listForBooking`). The amounts are the frozen document's, never recomputed.
struct ReceiptSummary: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let number: String
    /// RECEIPT, TAX_INVOICE or CREDIT_NOTE (Prisma `ReceiptKind`).
    let kind: String
    let issuedAt: Date
    let currency: String
    let totalMinor: Int
    var taxMinor: Int? = nil

    var kindLabel: String {
        switch kind.uppercased() {
        case "RECEIPT": "Receipt"
        case "TAX_INVOICE", "INVOICE": "Tax invoice"
        case "CREDIT_NOTE": "Credit note"
        default: Formatters.category(kind.lowercased())
        }
    }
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

/// The API's `showCancellation` (packages/shared-types show-cancellation.ts): the show or the
/// whole event was cancelled, and (on bookings) where the refund stands. Never fatal to decode:
/// a value of an unexpected shape still means "cancelled", with the generic wording.
struct ShowCancellation: Codable, Hashable, Sendable {
    /// SHOW or EVENT.
    var scope: String
    /// NOT_STARTED, REQUESTED, IN_PROGRESS, REFUNDED or NOT_DUE (bookings only).
    var refund: String? = nil

    init(scope: String, refund: String? = nil) {
        self.scope = scope
        self.refund = refund
    }

    init(from decoder: any Decoder) throws {
        let container = try? decoder.container(keyedBy: CodingKeys.self)
        scope = (try? container?.decodeIfPresent(String.self, forKey: .scope)) ?? "SHOW"
        refund = try? container?.decodeIfPresent(String.self, forKey: .refund)
    }

    /// "Show cancelled" or "Event cancelled".
    var title: String { scope.uppercased() == "EVENT" ? "Event cancelled" : "Show cancelled" }

    static let noEntry = "This ticket cannot be used. The organizer cancelled it, so there is no entry with it."

    /// "Refund: In progress", or nil for a state this build does not know.
    var refundText: String? {
        let words: [String: String] = [
            "NOT_STARTED": "Not started yet",
            "REQUESTED": "Requested, waiting for the organizer",
            "IN_PROGRESS": "In progress",
            "REFUNDED": "Refunded",
            "NOT_DUE": "Nothing to refund, nothing was paid",
        ]
        return refund.flatMap { words[$0.uppercased()] }.map { "Refund: \($0)" }
    }
}

/// How a ticket holder joins an online event. Decoding never fails the booking: every field is
/// read leniently, and only an https link is ever offered (`joinURL`).
struct OnlineAccess: Codable, Hashable, Sendable {
    var joinUrl: String? = nil
    var instructions: String? = nil

    init(joinUrl: String?, instructions: String? = nil) {
        self.joinUrl = joinUrl
        self.instructions = instructions
    }

    init(from decoder: any Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        joinUrl = try? c?.decodeIfPresent(String.self, forKey: .joinUrl)
        instructions = try? c?.decodeIfPresent(String.self, forKey: .instructions)
    }

    /// The link, or nil unless it is a well-formed https address.
    var joinURL: URL? {
        guard let raw = joinUrl?.trimmingCharacters(in: .whitespaces), raw.lowercased().hasPrefix("https://"),
              let url = URL(string: raw), url.host != nil else { return nil }
        return url
    }

    var howToJoin: String? {
        let text = instructions?.trimmingCharacters(in: .whitespacesAndNewlines)
        return text?.isEmpty == false ? text : nil
    }
}

/// One line of a booking's order (GET /bookings/:id `items`). Every field but the quantity is
/// optional, so a line of a kind this build doesn't know never fails the booking.
struct OrderLine: Codable, Hashable, Sendable {
    struct Named: Codable, Hashable, Sendable { let name: String }

    /// TICKET, ADDON or BUNDLE.
    var kind: String? = nil
    let quantity: Int
    var label: String? = nil
    var ticketType: Named? = nil
    var addOn: Named? = nil
    var bundle: Named? = nil

    /// Its own label, else whatever it is an instance of.
    var name: String { label ?? ticketType?.name ?? addOn?.name ?? bundle?.name ?? "" }
}

extension Booking {
    /// The add-ons on a booking, by name and quantity, as Android and the website list them.
    /// The breakdown's first line for this order ("Tickets and add-ons" etc.).
    var itemsLabel: String { ExtrasPricing.itemsLabel(hasAddOns: !addOnLines.isEmpty, hasBundles: !bundleLines.isEmpty) }

    var addOnLines: [(name: String, quantity: Int)] {
        (items ?? []).filter { $0.kind?.uppercased() == "ADDON" || ($0.kind == nil && $0.addOn != nil) }
            .map { ($0.name.isEmpty ? "Add-on" : $0.name, $0.quantity) }
    }

    var bundleLines: [(name: String, quantity: Int)] {
        (items ?? []).filter { $0.kind?.uppercased() == "BUNDLE" || ($0.kind == nil && $0.bundle != nil) }
            .map { ($0.name.isEmpty ? "Bundle" : $0.name, $0.quantity) }
    }
}
