import Foundation

// Ticket transfer and attendee assignment (ADR-031 attendee identity, ADR-032 secure sharing).
//
// The contract, verified in apps/api:
// - attendees/attendees.controller.ts: POST /tickets/:id/attendee, /tickets/:id/invite,
//   /attendee-invites/:token/accept and /attendee-invites/:token/decline.
// - sharing/sharing.controller.ts: POST /tickets/:id/share, GET /tickets/:id/shares,
//   POST /shares/:id/revoke and the public POST /public/share/:token.
// - Bodies: packages/validation/src/attendee.ts and share.ts.
//
// The website uses exactly these (apps/customer-web/components/assign-attendee-dialog.tsx,
// share-dialog.tsx, app/[locale]/invite/[token] and share/[token]). Every rule the app applies
// before sending is the website's; the server re-checks all of them and its message is shown.

// MARK: - Wire models

/// POST /tickets/:id/attendee and /attendee-invites/:token/accept (`publicTicket`).
struct AttendeeTicket: Codable, Hashable, Sendable {
    let id: String
    let serial: String
    let status: String
    let assignmentStatus: String
    let attendeeName: String?
    let attendeeEmail: String?
    let seatLabel: String?
}

/// POST /tickets/:id/invite. `token` is the raw claim token: the owner may share the
/// /invite/<token> link themselves as well as the email the server sends.
struct InviteResult: Codable, Hashable, Sendable {
    let id: String
    let ticketId: String
    let email: String
    /// INVITE or TRANSFER.
    let kind: String
    let status: String
    let token: String
}

/// POST /tickets/:id/share.
struct ShareCreated: Codable, Hashable, Sendable {
    let id: String
    let token: String
    let shareUrl: String
    /// A PNG data URL of the share link, drawn by the server.
    let qrDataUrl: String?
    let permission: String
    let expiresAt: Date
    let maxOpens: Int?
}

/// One row of GET /tickets/:id/shares: every link to the ticket, attendee invites included
/// (they live in the same ledger).
struct ShareActivityRow: Codable, Hashable, Identifiable, Sendable {
    let id: String
    /// VIEW, GUEST or TRANSFER.
    let permission: String
    /// PENDING, ACCEPTED, DECLINED, REVOKED or EXPIRED (TicketInviteStatus).
    let status: String
    let email: String?
    let label: String?
    let openCount: Int
    let maxOpens: Int?
    let expiresAt: Date
    let lastOpenedAt: Date?
    let createdAt: Date

    var isPending: Bool { status.uppercased() == "PENDING" }
}

struct ShareActivity: Codable, Hashable, Sendable {
    let ticketId: String
    let shares: [ShareActivityRow]
}

/// POST /shares/:id/revoke.
struct ShareRevoked: Codable, Hashable, Sendable {
    let id: String
    let status: String
}

/// POST /attendee-invites/:token/decline.
struct InviteDeclined: Codable, Hashable, Sendable {
    let ticketId: String
    let status: String
}

/// POST /public/share/:token: what a link lets its recipient see and do.
struct ResolvedShare: Codable, Hashable, Sendable {
    struct Resource: Codable, Hashable, Sendable {
        let resourceType: String
        let title: String
        let subtitle: String?
        let status: String
        let reference: String?
        let ticketType: String?
        let attendeeName: String?
        let seatLabel: String?
        let venueName: String?
        let screenName: String?
        let cinemaName: String?
        let startsAt: Date?
        let endsAt: Date?
        /// The venue's (or cinema's) IANA zone for `startsAt`.
        var timeZone: String? = nil
    }

    let permission: String
    let resource: Resource
    let qrDataUrl: String?
    let canCheckIn: Bool
    /// True only for a TRANSFER link to a live ticket (ticket-shareable.resource.ts `canTransfer`).
    let canTransfer: Bool
    let canDownload: Bool
    let expiresAt: Date
    let remainingOpens: Int?
}

// MARK: - Request bodies

/// `assignAttendeeSchema`: name 1-120, email, optional phone (max 32).
struct AssignAttendeeBody: Codable, Equatable, Sendable {
    let name: String
    let email: String
    var phone: String?
}

/// `inviteAttendeeSchema`: email, optional name and phone.
struct InviteAttendeeBody: Codable, Equatable, Sendable {
    let email: String
    var name: String?
    var phone: String?
}

/// `createShareSchema`. The app sends only what the website sends: permission and expiry.
struct CreateShareBody: Codable, Equatable, Sendable {
    let permission: SharePermission
    let expiry: ShareExpiry
}

enum SharePermission: String, Codable, CaseIterable, Identifiable, Sendable {
    case view = "VIEW", guest = "GUEST", transfer = "TRANSFER"

    var id: String { rawValue }

    /// The website's words (storefront.shareDialog.permission.*).
    var label: String {
        switch self {
        case .view: "View only"
        case .guest: "Guest access"
        case .transfer: "Transfer ownership"
        }
    }

    static func label(for raw: String) -> String {
        SharePermission(rawValue: raw.uppercased())?.label ?? raw
    }
}

/// `shareExpiryValues`, resolved by the server (event_end is the session's end).
enum ShareExpiry: String, Codable, CaseIterable, Identifiable, Sendable {
    case oneHour = "1h", sixHours = "6h", day = "24h", eventEnd = "event_end", never

    var id: String { rawValue }

    var label: String {
        switch self {
        case .oneHour: "1 hour"
        case .sixHours: "6 hours"
        case .day: "24 hours"
        case .eventEnd: "Until the event ends"
        case .never: "Never"
        }
    }
}

// MARK: - Endpoints

extension CustomerAPI {
    /// POST /tickets/:id/attendee - sets the holder directly (booking owner).
    static func assignAttendee(ticketId: String, _ body: AssignAttendeeBody) -> Endpoint<AttendeeTicket> {
        Endpoint(method: .post, path: "/tickets/\(escaped(ticketId))/attendee", body: try? JSONEncoder.etg.encode(body), requiresAuth: true)
    }

    /// POST /tickets/:id/invite - emails a claim link (booking owner).
    static func inviteAttendee(ticketId: String, _ body: InviteAttendeeBody) -> Endpoint<InviteResult> {
        Endpoint(method: .post, path: "/tickets/\(escaped(ticketId))/invite", body: try? JSONEncoder.etg.encode(body), requiresAuth: true)
    }

    /// POST /tickets/:id/share - a scoped, expiring, revocable link (current holder).
    static func createShare(ticketId: String, _ body: CreateShareBody) -> Endpoint<ShareCreated> {
        Endpoint(method: .post, path: "/tickets/\(escaped(ticketId))/share", body: try? JSONEncoder.etg.encode(body), requiresAuth: true)
    }

    /// GET /tickets/:id/shares - every link to the ticket and its activity (current holder).
    static func shares(ticketId: String) -> Endpoint<ShareActivity> {
        Endpoint(path: "/tickets/\(escaped(ticketId))/shares", requiresAuth: true)
    }

    /// POST /shares/:id/revoke
    static func revokeShare(id: String) -> Endpoint<ShareRevoked> {
        Endpoint(method: .post, path: "/shares/\(escaped(id))/revoke", requiresAuth: true)
    }

    /// POST /public/share/:token - public, but it counts an open and tells the owner, so it is
    /// treated as the write it is.
    static func resolveShare(token: String) -> Endpoint<ResolvedShare> {
        Endpoint(method: .post, path: "/public/share/\(escaped(token))")
    }

    /// POST /attendee-invites/:token/accept - takes the ticket; the server rotates its QR.
    static func acceptInvite(token: String) -> Endpoint<AttendeeTicket> {
        Endpoint(method: .post, path: "/attendee-invites/\(escaped(token))/accept", requiresAuth: true)
    }

    /// POST /attendee-invites/:token/decline
    static func declineInvite(token: String) -> Endpoint<InviteDeclined> {
        Endpoint(method: .post, path: "/attendee-invites/\(escaped(token))/decline", requiresAuth: true)
    }
}

// MARK: - Repository

/// Assigning, inviting, transferring and claiming tickets. Every call that changes anything
/// follows the booking-writes switch, like holds, payments and refunds.
protocol TicketTransferRepository: Sendable {
    func assign(ticketId: String, _ body: AssignAttendeeBody) async throws -> AttendeeTicket
    func invite(ticketId: String, _ body: InviteAttendeeBody) async throws -> InviteResult
    func createShare(ticketId: String, _ body: CreateShareBody) async throws -> ShareCreated
    func shares(ticketId: String) async throws -> ShareActivity
    func revokeShare(id: String) async throws
    func resolveShare(token: String) async throws -> ResolvedShare
    func accept(token: String) async throws -> AttendeeTicket
    func decline(token: String) async throws
}

struct RemoteTicketTransferRepository: TicketTransferRepository {
    let client: APIClient

    func assign(ticketId: String, _ body: AssignAttendeeBody) async throws -> AttendeeTicket {
        try requireWrites()
        return try await client.send(CustomerAPI.assignAttendee(ticketId: ticketId, body))
    }

    func invite(ticketId: String, _ body: InviteAttendeeBody) async throws -> InviteResult {
        try requireWrites()
        return try await client.send(CustomerAPI.inviteAttendee(ticketId: ticketId, body))
    }

    func createShare(ticketId: String, _ body: CreateShareBody) async throws -> ShareCreated {
        try requireWrites()
        return try await client.send(CustomerAPI.createShare(ticketId: ticketId, body))
    }

    func shares(ticketId: String) async throws -> ShareActivity {
        try await client.send(CustomerAPI.shares(ticketId: ticketId))
    }

    func revokeShare(id: String) async throws {
        try requireWrites()
        _ = try await client.send(CustomerAPI.revokeShare(id: id))
    }

    func resolveShare(token: String) async throws -> ResolvedShare {
        try requireWrites()
        return try await client.send(CustomerAPI.resolveShare(token: token))
    }

    func accept(token: String) async throws -> AttendeeTicket {
        try requireWrites()
        return try await client.send(CustomerAPI.acceptInvite(token: token))
    }

    func decline(token: String) async throws {
        try requireWrites()
        _ = try await client.send(CustomerAPI.declineInvite(token: token))
    }

    private func requireWrites() throws {
        guard client.configuration.bookingWritesPermitted else { throw BookingError.writesDisabled }
    }
}

// MARK: - Rules (the website's, mirrored)

enum TicketTransferRules {
    /// A show counts as ended three hours after it starts (web-kit event-timing.ts,
    /// `liveGraceMin: 180`), which is when the website stops offering a transfer.
    static let liveGrace: TimeInterval = 180 * 60

    /// The website's `canAssign` (account/bookings/[bookingId]/tickets/page.tsx): the viewer
    /// holds the ticket and it is ACTIVE. The server's `loadManageableTicket` + `assertAssignable`.
    static func canAssign(_ ticket: Ticket) -> Bool {
        ticket.ownedByViewer && ticket.status.uppercased() == "ACTIVE"
    }

    /// The website's `isTransferable`: held, ACTIVE, not already transferred away, and the show
    /// has not ended.
    static func canTransfer(_ ticket: Ticket, now: Date = .now) -> Bool {
        canAssign(ticket) && ticket.transferred != true && now < ticket.startsAt.addingTimeInterval(liveGrace)
    }

    /// Why the ticket can't be assigned, in the website's words (`assignOwnerOnly`,
    /// `assignClosed`); nil when it can.
    static func assignBlockedReason(_ ticket: Ticket) -> String? {
        if canAssign(ticket) { return nil }
        return ticket.status.uppercased() == "ACTIVE"
            ? "Only the booking owner can assign this ticket."
            : "This ticket can no longer be reassigned."
    }

    /// The website's `attendeeLine`: who the ticket is with, from the viewer's side.
    static func attendeeLine(_ ticket: Ticket) -> String? {
        let status = ticket.assignmentStatus.uppercased()
        if status.isEmpty || status == "UNASSIGNED" { return ticket.ownedByViewer ? "Not yet assigned" : nil }
        if ticket.assignedToViewer && !ticket.ownedByViewer { return "This ticket is yours" }
        let name = ticket.attendeeName.flatMap { $0.isEmpty ? nil : $0 } ?? "an attendee"
        switch status {
        case "INVITED": return "Invitation sent to \(name)"
        case "ACCEPTED": return "Claimed by \(name)"
        case "ASSIGNED": return "Assigned to \(name)"
        case "DECLINED": return "Invitation declined - reassign when ready"
        default: return nil
        }
    }

    /// The website's check before it enables Send (assign-attendee-dialog.tsx `emailValid`).
    static func isValidEmail(_ email: String) -> Bool {
        email.trimmingCharacters(in: .whitespaces).range(of: #"^[^@\s]+@[^@\s]+\.[^@\s]+$"#, options: .regularExpression) != nil
    }

    /// An optional phone number, as the website sends it: E.164 ("+919876543210"), or nothing.
    /// Spaces, dashes and brackets are dropped. Returns nil for an empty field; throws away
    /// anything that isn't a full international number.
    enum Phone: Equatable { case none, valid(String), invalid }

    static func phone(_ raw: String) -> Phone {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return .none }
        let compact = trimmed.filter { !" -().".contains($0) }
        guard compact.range(of: #"^\+[1-9][0-9]{6,14}$"#, options: .regularExpression) != nil else { return .invalid }
        return .valid(compact)
    }

    static let nameLimit = 120
}

/// The link a recipient is sent: `https://<site>/invite/<token>` (an attendee invitation,
/// assign-attendee-dialog.tsx) or `https://<site>/share/<token>` (a share link, sharing.service.ts
/// `shareLink`). A locale prefix (/fr-CA) is allowed. Anything else is not a claim link.
struct ClaimLink: Equatable, Identifiable, Sendable {
    enum Kind: Equatable, Sendable { case invite, share }

    let kind: Kind
    let token: String

    var id: String { token }

    /// The address MOCK builds use, which have no web host of their own (as EventDetailView does).
    static let fallbackHost = "eticketsgo.com"

    static func parse(_ url: URL, webHost: String?) -> ClaimLink? {
        let host = webHost ?? fallbackHost
        guard url.scheme == "https", url.host()?.lowercased() == host.lowercased() else { return nil }
        var parts = url.pathComponents.filter { $0 != "/" }
        if let first = parts.first, first.range(of: #"^[a-z]{2}(-[A-Z]{2})?$"#, options: .regularExpression) != nil {
            parts.removeFirst()
        }
        guard parts.count == 2, isToken(parts[1]) else { return nil }
        switch parts[0] {
        case "invite": return ClaimLink(kind: .invite, token: parts[1])
        case "share": return ClaimLink(kind: .share, token: parts[1])
        default: return nil
        }
    }

    /// Pasted text: a link, with or without surrounding spaces.
    static func parse(text: String, webHost: String?) -> ClaimLink? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed) else { return nil }
        return parse(url, webHost: webHost)
    }

    /// The link the owner shares for an invitation (the website builds the same one).
    static func inviteURL(token: String, webHost: String?) -> URL? {
        URL(string: "https://\(webHost ?? fallbackHost)/invite/\(CustomerAPI.escaped(token))")
    }

    /// Raw tokens are base64url (attendees.service.ts `newToken`).
    private static func isToken(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 128 && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }
}

extension Error {
    /// For the transfer screens: the server's own words, or plainly that this build can't send.
    var transferMessage: String {
        if let booking = self as? BookingError, booking == .writesDisabled {
            return "Sending and claiming tickets isn't available in the app yet. You can do it on the ETicketsGo website."
        }
        return userMessage
    }
}

/// For a container built without a transfer repository (tests): every call is refused as a
/// disabled write, never sent anywhere.
struct UnavailableTicketTransferRepository: TicketTransferRepository {
    func assign(ticketId: String, _ body: AssignAttendeeBody) async throws -> AttendeeTicket { throw BookingError.writesDisabled }
    func invite(ticketId: String, _ body: InviteAttendeeBody) async throws -> InviteResult { throw BookingError.writesDisabled }
    func createShare(ticketId: String, _ body: CreateShareBody) async throws -> ShareCreated { throw BookingError.writesDisabled }
    func shares(ticketId: String) async throws -> ShareActivity { ShareActivity(ticketId: ticketId, shares: []) }
    func revokeShare(id: String) async throws { throw BookingError.writesDisabled }
    func resolveShare(token: String) async throws -> ResolvedShare { throw BookingError.writesDisabled }
    func accept(token: String) async throws -> AttendeeTicket { throw BookingError.writesDisabled }
    func decline(token: String) async throws { throw BookingError.writesDisabled }
}
