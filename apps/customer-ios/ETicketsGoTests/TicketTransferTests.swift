import Foundation
import Testing
@testable import ETicketsGo

private let qaURL = URL(string: "https://api-qa.eticketsgo.com/api")!
/// The day the fixtures were written for: every fixture show is ahead of it.
private let authored = ISO8601DateFormatter().date(from: "2026-10-22T00:00:00Z")!

/// An approved QA test account.
private struct TransferWriter: AccessTokenProviding {
    func accessToken() async -> String? { "test-token" }
    func refreshAfterUnauthorized(rejected: String) async -> Bool { false }
    func mayWriteInQA() async -> Bool { true }
}

private func json(_ request: URLRequest) throws -> [String: String] {
    let object = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? [String: Any]
    return (object ?? [:]).compactMapValues { $0 as? String }
}

private func fixtureTicket(_ id: String) throws -> Ticket {
    try #require((try FixtureStore().load("tickets", as: [Ticket].self)).first { $0.id == id })
}

private func mockPair() async -> (MockTicketsRepository, MockTicketTransferRepository) {
    let session = await signedInSession()
    let store = MockTransferStore()
    let tickets = MockTicketsRepository(session: session, latency: .zero, transfers: store)
    return (tickets, MockTicketTransferRepository(tickets: tickets, store: store, session: session, latency: .zero))
}

private func serverMessage(_ body: () async throws -> Void) async -> String? {
    do { try await body(); return nil } catch let APIError.server(_, _, message, _) { return message } catch { return "\(error)" }
}

@Suite("Ticket transfer: requests")
struct TicketTransferRequestTests {
    let qa = AppConfiguration(environment: .qa, apiBaseURL: qaURL, allowsMutations: true, allowsBookingWrites: true)

    @Test("Assign, invite and share go to the website's endpoints with its bodies")
    func ownerRequests() async throws {
        let client = APIClient(configuration: qa, transport: StubTransport(), tokens: TransferWriter())

        let assign = try await client.makeRequest(CustomerAPI.assignAttendee(ticketId: "tkt 1", AssignAttendeeBody(name: "Asha Rao", email: "asha@example.com", phone: "+919876543210")))
        #expect(assign.httpMethod == "POST" && assign.url?.path() == "/api/tickets/tkt%201/attendee")
        #expect(try json(assign) == ["name": "Asha Rao", "email": "asha@example.com", "phone": "+919876543210"])
        #expect(assign.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")

        let invite = try await client.makeRequest(CustomerAPI.inviteAttendee(ticketId: "tkt-1", SendTicketModel.inviteBody(email: " Asha@Example.com ", name: "  ")))
        #expect(invite.url?.path() == "/api/tickets/tkt-1/invite")
        #expect(try json(invite) == ["email": "asha@example.com"], "an empty name is left out, as the website leaves it out")

        let share = try await client.makeRequest(CustomerAPI.createShare(ticketId: "tkt-1", CreateShareBody(permission: .transfer, expiry: .eventEnd)))
        #expect(share.url?.path() == "/api/tickets/tkt-1/share")
        #expect(try json(share) == ["permission": "TRANSFER", "expiry": "event_end"])

        let shares = try await client.makeRequest(CustomerAPI.shares(ticketId: "tkt-1"))
        #expect(shares.httpMethod == "GET" && shares.url?.path() == "/api/tickets/tkt-1/shares")
        let revoke = try await client.makeRequest(CustomerAPI.revokeShare(id: "shr-1"))
        #expect(revoke.httpMethod == "POST" && revoke.url?.path() == "/api/shares/shr-1/revoke" && revoke.httpBody == nil)
    }

    @Test("Claiming uses the invitation routes; opening a share link sends no token")
    func recipientRequests() async throws {
        let client = APIClient(configuration: qa, transport: StubTransport(), tokens: TransferWriter())
        let accept = try await client.makeRequest(CustomerAPI.acceptInvite(token: "abc_DEF-123"))
        #expect(accept.httpMethod == "POST" && accept.url?.path() == "/api/attendee-invites/abc_DEF-123/accept")
        #expect(accept.value(forHTTPHeaderField: "Authorization") == "Bearer test-token")
        let decline = try await client.makeRequest(CustomerAPI.declineInvite(token: "abc"))
        #expect(decline.url?.path() == "/api/attendee-invites/abc/decline")
        let resolve = try await client.makeRequest(CustomerAPI.resolveShare(token: "abc"))
        #expect(resolve.httpMethod == "POST" && resolve.url?.path() == "/api/public/share/abc")
        #expect(resolve.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test("Every change follows the booking-writes switch and sends nothing when it is off; reading links does not")
    func writesSwitch() async throws {
        let off = AppConfiguration(environment: .qa, apiBaseURL: qaURL, allowsMutations: true)
        let transport = StubTransport(json: #"{"ticketId":"tkt-1","shares":[]}"#)
        let repo = RemoteTicketTransferRepository(client: APIClient(configuration: off, transport: transport, tokens: TransferWriter()))
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.assign(ticketId: "t", AssignAttendeeBody(name: "A", email: "a@b.co")) }
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.invite(ticketId: "t", InviteAttendeeBody(email: "a@b.co")) }
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.createShare(ticketId: "t", CreateShareBody(permission: .transfer, expiry: .day)) }
        await #expect(throws: BookingError.writesDisabled) { try await repo.revokeShare(id: "s") }
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.resolveShare(token: "x") }
        await #expect(throws: BookingError.writesDisabled) { _ = try await repo.accept(token: "x") }
        await #expect(throws: BookingError.writesDisabled) { try await repo.decline(token: "x") }
        #expect(transport.requests.isEmpty)
        #expect(try await repo.shares(ticketId: "tkt-1").shares.isEmpty)
        #expect(transport.requests.count == 1)
        #expect(BookingError.writesDisabled.transferMessage.contains("website"))
    }

    @Test("PROD refuses them before anything is sent, even with booking writes asked for")
    func prodBlocked() async throws {
        let prod = AppConfiguration(environment: .prod, apiBaseURL: URL(string: "https://api.eticketsgo.com/api")!, allowsMutations: true, allowsBookingWrites: true)
        let transport = StubTransport()
        let client = APIClient(configuration: prod, transport: transport, tokens: TransferWriter())
        await #expect(throws: BookingError.writesDisabled) { _ = try await RemoteTicketTransferRepository(client: client).accept(token: "x") }
        await #expect(throws: APIError.mutationBlocked(.prod)) { _ = try await client.send(CustomerAPI.acceptInvite(token: "x")) }
        #expect(transport.requests.isEmpty)
    }

    @Test("QA writes need an approved test account")
    func qaAccount() async {
        let transport = StubTransport()
        let client = APIClient(configuration: qa, transport: transport, tokens: FixedToken())
        await #expect(throws: APIError.mutationBlocked(.qa)) {
            _ = try await RemoteTicketTransferRepository(client: client).invite(ticketId: "t", InviteAttendeeBody(email: "a@b.co"))
        }
        #expect(transport.requests.isEmpty)
    }

    @Test("Server responses decode")
    func decoding() throws {
        let share = try JSONDecoder.etg.decode(ShareCreated.self, from: Data(#"{"id":"s1","token":"tok","shareUrl":"https://qa.eticketsgo.com/share/tok","qrDataUrl":"data:image/png;base64,AA==","permission":"TRANSFER","expiresAt":"2026-10-23T00:00:00.000Z","maxOpens":null}"#.utf8))
        #expect(share.permission == "TRANSFER" && share.maxOpens == nil)
        let activity = try JSONDecoder.etg.decode(ShareActivity.self, from: Data(#"{"ticketId":"t","shares":[{"id":"s1","permission":"TRANSFER","status":"PENDING","email":null,"label":null,"openCount":2,"maxOpens":null,"expiresAt":"2026-10-23T00:00:00.000Z","lastOpenedAt":null,"createdAt":"2026-10-22T00:00:00.000Z"}]}"#.utf8))
        #expect(activity.shares.first?.isPending == true && activity.shares.first?.openCount == 2)
        let resolved = try JSONDecoder.etg.decode(ResolvedShare.self, from: Data(#"{"permission":"TRANSFER","resource":{"resourceType":"TICKET","title":"Show","subtitle":"GA","status":"ACTIVE","reference":"ETG-1","ticketType":"GA","attendeeName":null,"seatLabel":null,"venueName":"Hall","screenName":null,"cinemaName":null,"startsAt":"2026-11-01T14:00:00.000Z","endsAt":"2026-11-01T17:00:00.000Z","timeZone":"Asia/Kolkata"},"qrDataUrl":null,"canCheckIn":false,"canTransfer":true,"canDownload":false,"expiresAt":"2026-10-23T00:00:00.000Z","remainingOpens":null}"#.utf8))
        #expect(resolved.canTransfer && resolved.resource.timeZone == "Asia/Kolkata")
        let invite = try JSONDecoder.etg.decode(InviteResult.self, from: Data(#"{"id":"i","ticketId":"t","email":"a@b.co","kind":"INVITE","status":"PENDING","token":"tok"}"#.utf8))
        #expect(ClaimLink.inviteURL(token: invite.token, webHost: "qa.eticketsgo.com")?.absoluteString == "https://qa.eticketsgo.com/invite/tok")
        // An older wallet response has no `transferred`.
        #expect(try fixtureTicket("tkt-1").transferred == nil)
    }
}

@Suite("Ticket transfer: the website's rules")
struct TicketTransferRuleTests {
    @Test("Assign needs the holder and an ACTIVE ticket; transfer also a show that hasn't ended and a ticket not given away")
    func availability() throws {
        var ticket = try fixtureTicket("tkt-1")
        #expect(TicketTransferRules.canAssign(ticket))
        #expect(TicketTransferRules.canTransfer(ticket, now: authored))
        // Ended three hours after the start (web-kit event-timing liveGraceMin = 180).
        #expect(TicketTransferRules.canTransfer(ticket, now: ticket.startsAt.addingTimeInterval(179 * 60)))
        #expect(!TicketTransferRules.canTransfer(ticket, now: ticket.startsAt.addingTimeInterval(180 * 60)))
        ticket.transferred = true
        #expect(TicketTransferRules.canAssign(ticket) && !TicketTransferRules.canTransfer(ticket, now: authored))
        ticket.transferred = nil
        ticket.ownedByViewer = false
        #expect(!TicketTransferRules.canAssign(ticket) && !TicketTransferRules.canTransfer(ticket, now: authored))
        #expect(TicketTransferRules.assignBlockedReason(ticket) == "Only the booking owner can assign this ticket.")
        #expect(TicketTransferRules.assignBlockedReason(try fixtureTicket("tkt-6")) == "This ticket can no longer be reassigned.")
        #expect(TicketTransferRules.assignBlockedReason(try fixtureTicket("tkt-1")) == nil)
    }

    @Test("Who it's with, as the website says it")
    func attendeeLine() throws {
        var ticket = try fixtureTicket("tkt-1")
        #expect(TicketTransferRules.attendeeLine(ticket) == "Not yet assigned")
        ticket.assignmentStatus = "INVITED"; ticket.attendeeName = "Asha"
        #expect(TicketTransferRules.attendeeLine(ticket) == "Invitation sent to Asha")
        ticket.assignmentStatus = "ACCEPTED"
        #expect(TicketTransferRules.attendeeLine(ticket) == "Claimed by Asha")
        ticket.assignmentStatus = "ASSIGNED"; ticket.attendeeName = nil
        #expect(TicketTransferRules.attendeeLine(ticket) == "Assigned to an attendee")
        ticket.assignmentStatus = "DECLINED"
        #expect(TicketTransferRules.attendeeLine(ticket) == "Invitation declined - reassign when ready")
        ticket.ownedByViewer = false; ticket.assignedToViewer = true; ticket.assignmentStatus = "ACCEPTED"
        #expect(TicketTransferRules.attendeeLine(ticket) == "This ticket is yours")
        ticket.assignedToViewer = false; ticket.assignmentStatus = "UNASSIGNED"
        #expect(TicketTransferRules.attendeeLine(ticket) == nil)
    }

    @Test("Email, name and phone checks match the website's form")
    func fields() {
        #expect(TicketTransferRules.isValidEmail("asha@example.com"))
        #expect(!TicketTransferRules.isValidEmail("asha@example"))
        #expect(!TicketTransferRules.isValidEmail("asha example@x.co"))
        #expect(TicketTransferRules.phone("") == .none)
        #expect(TicketTransferRules.phone("+91 98765-43210") == .valid("+919876543210"))
        #expect(TicketTransferRules.phone("98765 43210") == .invalid)
        #expect(SendTicketModel.assignBody(name: " ", email: "a@b.co", phone: "") == nil, "Assign needs a name")
        #expect(SendTicketModel.assignBody(name: "A", email: "a@b.co", phone: "123") == nil)
        #expect(SendTicketModel.assignBody(name: String(repeating: "x", count: 121), email: "a@b.co", phone: "") == nil)
        #expect(SendTicketModel.assignBody(name: " Asha ", email: "A@B.co", phone: "") == AssignAttendeeBody(name: "Asha", email: "a@b.co"))
    }

    @Test("Only the ways the ticket can go today are offered")
    @MainActor
    func modes() throws {
        let repo = UnavailableTicketTransferRepository()
        #expect(SendTicketModel(ticket: try fixtureTicket("tkt-1"), repository: repo, webHost: nil, now: authored).modes == [.invite, .assign, .transfer])
        var given = try fixtureTicket("tkt-1"); given.transferred = true
        #expect(SendTicketModel(ticket: given, repository: repo, webHost: nil, now: authored).modes == [.invite, .assign])
        #expect(SendTicketModel(ticket: try fixtureTicket("tkt-6"), repository: repo, webHost: nil, now: authored).modes.isEmpty)
        let invite = SendTicketModel(ticket: try fixtureTicket("tkt-1"), repository: repo, webHost: nil, now: authored)
        #expect(!invite.canSubmit)
        invite.email = "asha@example.com"
        #expect(invite.canSubmit)
        invite.mode = .assign
        #expect(!invite.canSubmit, "Assign needs a name")
        invite.name = "Asha"
        invite.phone = "12"
        #expect(!invite.canSubmit && invite.fieldProblem != nil)
    }

    @Test("Claim links: /invite/ and /share/ on the site's own address, with or without a locale")
    func claimLinks() {
        let host = "qa.eticketsgo.com"
        #expect(ClaimLink.parse(URL(string: "https://qa.eticketsgo.com/invite/abc_DEF-1")!, webHost: host) == ClaimLink(kind: .invite, token: "abc_DEF-1"))
        #expect(ClaimLink.parse(URL(string: "https://qa.eticketsgo.com/fr-CA/share/tok")!, webHost: host) == ClaimLink(kind: .share, token: "tok"))
        #expect(ClaimLink.parse(URL(string: "https://evil.example/share/tok")!, webHost: host) == nil)
        #expect(ClaimLink.parse(URL(string: "http://qa.eticketsgo.com/share/tok")!, webHost: host) == nil)
        #expect(ClaimLink.parse(URL(string: "https://qa.eticketsgo.com/events/tok")!, webHost: host) == nil)
        #expect(ClaimLink.parse(URL(string: "https://qa.eticketsgo.com/share/a.b")!, webHost: host) == nil)
        #expect(ClaimLink.parse(text: "  https://eticketsgo.com/share/tok\n", webHost: nil)?.kind == .share)
    }
}

@Suite("Ticket transfer: MOCK server")
struct MockTicketTransferTests {
    @Test("Inviting marks the ticket INVITED, lists one pending link, and a second invite supersedes the first")
    func invite() async throws {
        let (tickets, transfers) = await mockPair()
        let first = try await transfers.invite(ticketId: "tkt-1", InviteAttendeeBody(email: "asha@example.com", name: "Asha"))
        #expect(first.kind == "INVITE" && !first.token.isEmpty)
        let ticket = try await tickets.ticket(id: "tkt-1")
        #expect(ticket.assignmentStatus == "INVITED" && TicketTransferRules.attendeeLine(ticket) == "Invitation sent to Asha")
        _ = try await transfers.invite(ticketId: "tkt-1", InviteAttendeeBody(email: "ravi@example.com"))
        let rows = try await transfers.shares(ticketId: "tkt-1").shares
        #expect(rows.filter(\.isPending).map(\.email) == ["ravi@example.com"])
        #expect(rows.first { $0.id == first.id }?.status == "REVOKED")
    }

    @Test("A transfer link can be revoked; assigning sets the holder")
    func shareAndAssign() async throws {
        let (tickets, transfers) = await mockPair()
        let share = try await transfers.createShare(ticketId: "tkt-2", CreateShareBody(permission: .transfer, expiry: .day))
        #expect(share.permission == "TRANSFER" && share.shareUrl.contains("/share/\(share.token)"))
        try await transfers.revokeShare(id: share.id)
        #expect(try await transfers.shares(ticketId: "tkt-2").shares.allSatisfy { !$0.isPending })
        _ = try await transfers.assign(ticketId: "tkt-2", AssignAttendeeBody(name: "Ravi", email: "ravi@example.com"))
        #expect(TicketTransferRules.attendeeLine(try await tickets.ticket(id: "tkt-2")) == "Assigned to Ravi")
        #expect(await serverMessage { try await transfers.revokeShare(id: "nope") } == "Share not found.")
    }

    @Test("The server's refusals, in its words")
    func refusals() async throws {
        let (_, transfers) = await mockPair()
        #expect(await serverMessage { _ = try await transfers.invite(ticketId: "tkt-6", InviteAttendeeBody(email: "a@b.co")) } == "A refunded ticket cannot be reassigned.")
        #expect(await serverMessage { _ = try await transfers.createShare(ticketId: "tkt-6", CreateShareBody(permission: .transfer, expiry: .day)) }
                == "This item can no longer be shared for guest access or transfer.")
    }

    @Test("A received transfer: open, accept into the wallet, and never twice")
    func receive() async throws {
        let (tickets, transfers) = await mockPair()
        let token = MockTransferStore.demoTransferToken
        let resolved = try await transfers.resolveShare(token: token)
        #expect(resolved.canTransfer && resolved.permission == "TRANSFER")
        let before = try await tickets.tickets().count
        let accepted = try await transfers.accept(token: token)
        #expect(accepted.assignmentStatus == "ACCEPTED")
        let wallet = try await tickets.tickets()
        #expect(wallet.count == before + 1)
        let gift = try #require(wallet.first { $0.id == accepted.id })
        #expect(gift.isPresentable && gift.ownedByViewer)
        #expect(await serverMessage { _ = try await transfers.accept(token: token) } == "This invitation is no longer valid.")
        #expect(await serverMessage { _ = try await transfers.resolveShare(token: token) } == "This ticket has already been claimed.")
    }

    @Test("A declined invitation can't then be accepted")
    func decline() async throws {
        let (_, transfers) = await mockPair()
        try await transfers.decline(token: MockTransferStore.demoInviteToken)
        #expect(await serverMessage { _ = try await transfers.accept(token: MockTransferStore.demoInviteToken) } == "This invitation is no longer valid.")
        #expect(await serverMessage { _ = try await transfers.accept(token: "unknown") } == "This invitation is no longer valid.")
    }

    @Test("Claiming needs a signed-in account")
    func signedOut() async throws {
        let session = AuthSession(store: InMemoryTokenStore(), configuration: .mock) { _ in TokenPair(accessToken: "a", refreshToken: "r") }
        let store = MockTransferStore()
        let repo = MockTicketTransferRepository(tickets: MockTicketsRepository(session: session, latency: .zero, transfers: store),
                                                store: store, session: session, latency: .zero)
        await #expect(throws: APIError.unauthorized) { _ = try await repo.accept(token: MockTransferStore.demoTransferToken) }
    }

    @Test("The send sheet's model: invite shows a shareable link and the pending row; errors are the server's")
    @MainActor
    func sendModel() async throws {
        let (_, transfers) = await mockPair()
        let model = SendTicketModel(ticket: try fixtureTicket("tkt-1"), repository: transfers, webHost: "qa.eticketsgo.com", now: authored)
        model.email = "asha@example.com"
        #expect(await model.submit() == false)
        guard case let .invited(email, link) = model.outcome else { Issue.record("no invitation"); return }
        #expect(email == "asha@example.com" && link?.absoluteString.hasPrefix("https://qa.eticketsgo.com/invite/") == true)
        #expect(model.links.value?.count == 1)
        await model.revoke(try #require(model.links.value?.first))
        #expect(model.links.value?.isEmpty == true)

        let refused = SendTicketModel(ticket: try fixtureTicket("tkt-1"), repository: UnavailableTicketTransferRepository(), webHost: nil, now: authored)
        refused.email = "asha@example.com"
        await refused.submit()
        #expect(refused.error == BookingError.writesDisabled.transferMessage)
    }

    @Test("The claim model accepts a pasted link and reports a bad one")
    @MainActor
    func claimModel() async throws {
        let (_, transfers) = await mockPair()
        let model = ClaimTicketModel(link: nil, repository: transfers, webHost: nil)
        model.pasted = "https://example.com/share/x"
        await model.usePasted()
        #expect(model.phase == .entry && model.error != nil)
        model.pasted = "https://eticketsgo.com/share/\(MockTransferStore.demoTransferToken)"
        await model.usePasted()
        guard case .share = model.phase else { Issue.record("not resolved: \(model.phase)"); return }
        await model.accept()
        #expect(model.phase == .accepted)
    }
}

@Suite("Add to Calendar")
struct CalendarEntryTests {
    @Test("A ticket: the venue's zone, the session's end or two hours, the event page and the website's note")
    func ticket() throws {
        var ticket = try fixtureTicket("tkt-3")
        let entry = CalendarEntry.ticket(ticket, webHost: "qa.eticketsgo.com")
        #expect(entry.title == "The Long Monsoon")
        #expect(entry.start == ticket.startsAt && entry.end == ticket.startsAt.addingTimeInterval(7_200))
        #expect(entry.timeZone?.identifier == "Asia/Kolkata")
        #expect(entry.location == "Galaxy Cinemas Banjara Hills")
        #expect(entry.url?.absoluteString == "https://qa.eticketsgo.com/events/the-long-monsoon-galaxy-cinemas-hyderabad")
        #expect(entry.notes == "Your ETicketsGo ticket ETG-9F4C-0001")
        ticket.endsAt = ticket.startsAt.addingTimeInterval(9_000)
        #expect(CalendarEntry.ticket(ticket, webHost: nil).end == ticket.startsAt.addingTimeInterval(9_000))
        #expect(CalendarEntry.ticket(ticket, webHost: nil).url?.host() == "eticketsgo.com")
        ticket.attendanceMode = "ONLINE"
        #expect(CalendarEntry.ticket(ticket, webHost: nil).location == nil)
    }

    @Test("A booking: the website's confirmation note, in the booking's zone")
    func booking() throws {
        let booking = try #require((try FixtureStore().load("bookings", as: [Booking].self)).first { $0.id == "bkg-1" })
        let entry = CalendarEntry.booking(booking, webHost: nil)
        #expect(entry.title == booking.event.title && entry.start == booking.eventSession.startsAt)
        #expect(entry.end == booking.eventSession.startsAt.addingTimeInterval(7_200))
        #expect(entry.notes == "Your ETicketsGo booking")
        #expect(entry.timeZone?.identifier == booking.timeZone)
    }

    @Test("Offered for live tickets to shows that haven't ended")
    func offered() throws {
        let valid = try fixtureTicket("tkt-1")
        #expect(TicketDetailView.offersCalendar(valid, now: authored))
        #expect(!TicketDetailView.offersCalendar(valid, now: valid.startsAt.addingTimeInterval(3 * 3_600)))
        #expect(!TicketDetailView.offersCalendar(try fixtureTicket("tkt-6"), now: authored))
        #expect(!TicketDetailView.offersCalendar(try fixtureTicket("tkt-5"), now: authored))
    }

    @Test("The app says why it would write to the calendar")
    func usageDescription() throws {
        let plist = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Config/Info.plist")
        let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any]
        let text = try #require(info?["NSCalendarsWriteOnlyAccessUsageDescription"] as? String)
        #expect(!text.isEmpty)
        #expect(Bundle.main.object(forInfoDictionaryKey: "NSCalendarsWriteOnlyAccessUsageDescription") as? String == text)
    }
}
