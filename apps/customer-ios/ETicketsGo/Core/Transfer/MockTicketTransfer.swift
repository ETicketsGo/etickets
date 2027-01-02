import Foundation

/// MOCK: the attendee and sharing ledger, in memory for the life of the app. It answers the way
/// apps/api does (attendees.service.ts, sharing.service.ts), with the server's own messages, so
/// the screens can be exercised without a network. Nothing here is a real ticket.
actor MockTransferStore {
    /// Links that arrive from "someone else" in MOCK, for trying the recipient's side.
    static let demoTransferToken = "mock-transfer-gift"
    static let demoInviteToken = "mock-invite-gift"

    struct Attendee: Sendable, Equatable {
        var status: String
        var name: String?
        var email: String?
    }

    private struct Link: Sendable {
        let token: String
        let ticketId: String
        var row: ShareActivityRow
    }

    private enum IncomingKind: Sendable { case share, invite }
    private struct Incoming: Sendable {
        let kind: IncomingKind
        var status: String
        let expiresAt: Date
    }

    private var attendees: [String: Attendee] = [:]
    private var links: [Link] = []
    private var incoming: [String: Incoming]
    private(set) var received: [Ticket] = []
    private var sequence = 0

    init(now: Date = .now) {
        incoming = [
            Self.demoTransferToken: Incoming(kind: .share, status: "PENDING", expiresAt: now.addingTimeInterval(7 * 86_400)),
            Self.demoInviteToken: Incoming(kind: .invite, status: "PENDING", expiresAt: now.addingTimeInterval(7 * 86_400)),
        ]
    }

    /// The tickets as the wallet would return them after this run's changes.
    func apply(to tickets: [Ticket]) -> [Ticket] {
        received + tickets.map { ticket in
            guard let attendee = attendees[ticket.id] else { return ticket }
            var copy = ticket
            copy.assignmentStatus = attendee.status
            copy.attendeeName = attendee.name
            if attendee.status == "ASSIGNED" || attendee.status == "INVITED" { copy.holderName = attendee.name ?? copy.holderName }
            return copy
        }
    }

    // MARK: owner

    /// `assign`: sets the holder directly.
    func assign(_ ticket: Ticket, _ body: AssignAttendeeBody) -> AttendeeTicket {
        attendees[ticket.id] = Attendee(status: "ASSIGNED", name: body.name, email: body.email)
        return AttendeeTicket(id: ticket.id, serial: ticket.serial, status: ticket.status, assignmentStatus: "ASSIGNED",
                              attendeeName: body.name, attendeeEmail: body.email, seatLabel: ticket.seatLabel)
    }

    /// `createInvite`: supersedes every pending link to the ticket, then records one pending
    /// invitation (the ledger's default permission is TRANSFER, so it can be accepted).
    func invite(_ ticket: Ticket, _ body: InviteAttendeeBody, now: Date = .now) -> InviteResult {
        revokePending(ticketId: ticket.id, now: now)
        let token = newToken()
        let id = "inv-mock-\(sequence)"
        links.append(Link(token: token, ticketId: ticket.id, row: ShareActivityRow(
            id: id, permission: "TRANSFER", status: "PENDING", email: body.email, label: nil, openCount: 0, maxOpens: nil,
            expiresAt: now.addingTimeInterval(7 * 86_400), lastOpenedAt: nil, createdAt: now)))
        let previous = attendees[ticket.id]
        attendees[ticket.id] = Attendee(status: "INVITED", name: body.name ?? previous?.name ?? ticket.holderName, email: body.email)
        return InviteResult(id: id, ticketId: ticket.id, email: body.email, kind: "INVITE", status: "PENDING", token: token)
    }

    /// `createShare`.
    func share(_ ticket: Ticket, _ body: CreateShareBody, now: Date = .now) -> ShareCreated {
        let token = newToken()
        let id = "shr-mock-\(sequence)"
        let expires: Date = switch body.expiry {
        case .oneHour: now.addingTimeInterval(3_600)
        case .sixHours: now.addingTimeInterval(6 * 3_600)
        case .day: now.addingTimeInterval(24 * 3_600)
        case .eventEnd: ticket.endsAt ?? now.addingTimeInterval(24 * 3_600)
        case .never: now.addingTimeInterval(100 * 365 * 86_400)
        }
        links.append(Link(token: token, ticketId: ticket.id, row: ShareActivityRow(
            id: id, permission: body.permission.rawValue, status: "PENDING", email: nil, label: nil, openCount: 0, maxOpens: nil,
            expiresAt: expires, lastOpenedAt: nil, createdAt: now)))
        let url = "https://\(ClaimLink.fallbackHost)/share/\(token)"
        return ShareCreated(id: id, token: token, shareUrl: url, qrDataUrl: MockCommerceServer.qrDataURL(url),
                            permission: body.permission.rawValue, expiresAt: expires, maxOpens: nil)
    }

    /// `activityForTicket`: newest first.
    func activity(ticketId: String) -> ShareActivity {
        ShareActivity(ticketId: ticketId, shares: links.filter { $0.ticketId == ticketId }.map(\.row).sorted { $0.createdAt > $1.createdAt })
    }

    /// The ticket a share belongs to, for the owner check.
    func ticketId(ofShare id: String) -> String? {
        links.first { $0.row.id == id }?.ticketId
    }

    func revoke(shareId: String, now: Date = .now) {
        for index in links.indices where links[index].row.id == shareId {
            links[index].row = links[index].row.with(status: "REVOKED")
        }
    }

    // MARK: recipient

    /// `resolveShare`, with the server's refusals in its words.
    func resolve(token: String, template: Ticket, now: Date = .now) throws -> ResolvedShare {
        guard let link = incoming[token], link.kind == .share, link.status != "DECLINED" else {
            throw APIError.server(status: 404, code: "NOT_FOUND", message: "This link is not valid.")
        }
        if link.status == "REVOKED" { throw APIError.server(status: 409, code: "CONFLICT", message: "This share has been revoked.") }
        if link.status == "ACCEPTED" { throw APIError.server(status: 409, code: "CONFLICT", message: "This ticket has already been claimed.") }
        if link.expiresAt <= now { throw APIError.server(status: 409, code: "CONFLICT", message: "This share has expired.") }
        let live = template.status.uppercased() == "ACTIVE"
        return ResolvedShare(
            permission: "TRANSFER",
            resource: .init(resourceType: "TICKET", title: template.event.title, subtitle: template.ticketType, status: template.status,
                            reference: template.bookingRef, ticketType: template.ticketType, attendeeName: template.holderName,
                            seatLabel: template.seatLabel, venueName: template.venueName, screenName: template.screenName,
                            cinemaName: template.cinemaName, startsAt: template.startsAt, endsAt: template.endsAt, timeZone: template.timezone),
            qrDataUrl: nil, canCheckIn: false, canTransfer: live, canDownload: false, expiresAt: link.expiresAt, remainingOpens: nil)
    }

    /// `accept`: the ticket joins the recipient's wallet with a fresh code. A second accept, or an
    /// accept after a decline, is refused as the server refuses it.
    func accept(token: String, template: Ticket, user: AuthenticatedUser?, now: Date = .now) throws -> AttendeeTicket {
        let link = try pending(token, now: now)
        incoming[token]?.status = "ACCEPTED"
        sequence += 1
        let serial = "ETG-GIFT-\(String(format: "%04d", sequence))"
        let name = user?.fullName ?? "You"
        let ticket = Ticket(
            id: "tkt-gift-\(sequence)", serial: serial, status: "ACTIVE", holderName: name, ticketType: template.ticketType,
            event: template.event, startsAt: template.startsAt, endsAt: template.endsAt, qrToken: "MOCK.\(serial)",
            qrDataUrl: MockCommerceServer.qrDataURL("MOCK.\(serial)"), bookingId: "bkg-gift", bookingRef: template.bookingRef,
            experienceType: template.experienceType, seatLabel: template.seatLabel, venueName: template.venueName,
            attendanceMode: template.attendanceMode, screenName: template.screenName, cinemaName: template.cinemaName,
            assignmentStatus: "ACCEPTED", attendeeName: name, ownedByViewer: link.kind == .share, assignedToViewer: true,
            transferred: link.kind == .share, timezone: template.timezone, vendorBarcode: nil, vendorBarcodeFormat: nil)
        received.append(ticket)
        return AttendeeTicket(id: ticket.id, serial: serial, status: "ACTIVE", assignmentStatus: "ACCEPTED",
                              attendeeName: name, attendeeEmail: user?.email, seatLabel: ticket.seatLabel)
    }

    func decline(token: String, now: Date = .now) throws {
        _ = try pending(token, now: now)
        incoming[token]?.status = "DECLINED"
    }

    /// `resolveInvite`: only a PENDING, unexpired invitation.
    private func pending(_ token: String, now: Date) throws -> Incoming {
        guard let link = incoming[token], link.status == "PENDING" else {
            throw APIError.server(status: 404, code: "NOT_FOUND", message: "This invitation is no longer valid.")
        }
        if link.expiresAt <= now { throw APIError.server(status: 409, code: "CONFLICT", message: "This invitation has expired.") }
        return link
    }

    private func revokePending(ticketId: String, now: Date) {
        for index in links.indices where links[index].ticketId == ticketId && links[index].row.isPending {
            links[index].row = links[index].row.with(status: "REVOKED")
        }
    }

    private func newToken() -> String {
        sequence += 1
        return "mock\(sequence)-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(20).lowercased()
    }
}

extension ShareActivityRow {
    func with(status: String) -> ShareActivityRow {
        ShareActivityRow(id: id, permission: permission, status: status, email: email, label: label, openCount: openCount,
                         maxOpens: maxOpens, expiresAt: expiresAt, lastOpenedAt: lastOpenedAt, createdAt: createdAt)
    }
}

/// MOCK transfer repository: the rules the server checks before it changes anything
/// (`loadManageableTicket`, `assertAssignable`, `createShare`), then the store above.
struct MockTicketTransferRepository: TicketTransferRepository {
    let tickets: MockTicketsRepository
    let store: MockTransferStore
    let session: AuthSession
    var latency: Duration = .milliseconds(350)
    /// The ticket a demo link hands over: the first fixture ticket, as somebody else's.
    var templateId = "tkt-1"

    func assign(ticketId: String, _ body: AssignAttendeeBody) async throws -> AttendeeTicket {
        let ticket = try await manageable(ticketId)
        return await store.assign(ticket, body)
    }

    func invite(ticketId: String, _ body: InviteAttendeeBody) async throws -> InviteResult {
        let ticket = try await manageable(ticketId)
        return await store.invite(ticket, body)
    }

    func createShare(ticketId: String, _ body: CreateShareBody) async throws -> ShareCreated {
        let ticket = try await tickets.ticket(id: ticketId)
        guard ticket.ownedByViewer else {
            throw APIError.server(status: 403, code: "FORBIDDEN", message: "Only the owner can share this.")
        }
        if body.permission != .view, ticket.status.uppercased() != "ACTIVE" {
            throw APIError.server(status: 409, code: "CONFLICT", message: "This item can no longer be shared for guest access or transfer.")
        }
        return await store.share(ticket, body)
    }

    func shares(ticketId: String) async throws -> ShareActivity {
        let ticket = try await tickets.ticket(id: ticketId)
        guard ticket.ownedByViewer else { throw APIError.server(status: 403, code: "FORBIDDEN", message: "Not your ticket.") }
        return await store.activity(ticketId: ticketId)
    }

    func revokeShare(id: String) async throws {
        try await signedIn()
        guard let ticketId = await store.ticketId(ofShare: id) else {
            throw APIError.server(status: 404, code: "NOT_FOUND", message: "Share not found.")
        }
        guard try await tickets.ticket(id: ticketId).ownedByViewer else {
            throw APIError.server(status: 403, code: "FORBIDDEN", message: "Not your share.")
        }
        await store.revoke(shareId: id)
    }

    func resolveShare(token: String) async throws -> ResolvedShare {
        try await simulatedDelay()
        return try await store.resolve(token: token, template: template())
    }

    func accept(token: String) async throws -> AttendeeTicket {
        try await signedIn()
        let user = await session.current?.user
        return try await store.accept(token: token, template: template(), user: user)
    }

    func decline(token: String) async throws {
        try await signedIn()
        try await store.decline(token: token)
    }

    private func manageable(_ ticketId: String) async throws -> Ticket {
        let ticket = try await tickets.ticket(id: ticketId)
        guard ticket.ownedByViewer else {
            throw APIError.server(status: 403, code: "FORBIDDEN", message: ticket.transferred == true
                ? "This ticket has been transferred. Only its new holder can manage it."
                : "Only the booking owner can manage attendees.")
        }
        guard ticket.status.uppercased() == "ACTIVE" else {
            throw APIError.server(status: 409, code: "CONFLICT", message: "A \(ticket.status.lowercased()) ticket cannot be reassigned.")
        }
        return ticket
    }

    private func template() throws -> Ticket {
        let all: [Ticket] = try tickets.fixtures.load("tickets")
        guard let ticket = all.first(where: { $0.id == templateId }) else { throw MockError.notFound(templateId) }
        return ticket
    }

    private func signedIn() async throws {
        try await simulatedDelay()
        guard await session.accessToken() != nil else { throw APIError.unauthorized }
    }

    private func simulatedDelay() async throws {
        if latency > .zero { try await Task.sleep(for: latency) }
    }
}
