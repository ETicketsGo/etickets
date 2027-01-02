import Foundation
import Testing
@testable import ETicketsGo

/// `endsAt` on tickets (tickets.service.ts, additive Dec 2026). A ticket is current until its
/// session ends + 2 h; from an older server with no end, until 12 h after the start.
@Suite("Session end on tickets")
struct SessionEndTests {
    private static let start = ISO8601DateFormatter().date(from: "2026-11-01T18:00:00Z")!

    /// A wire-format ticket with the given end (nil = the key is absent, as from an older server).
    private func ticket(endsAt: String?, id: String = "tkt-end", absentKey: Bool = false) async throws -> Ticket {
        let base = try #require(try await MockTicketsRepository(session: await signedInSession(), latency: .zero).tickets().first { $0.id == "tkt-1" })
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        var dict = try #require(try JSONSerialization.jsonObject(with: encoder.encode(base)) as? [String: Any])
        dict["id"] = id
        dict["startsAt"] = "2026-11-01T18:00:00.000Z"
        dict.removeValue(forKey: "endsAt")
        if !absentKey { dict["endsAt"] = endsAt ?? NSNull() }
        return try JSONDecoder.etg.decode(Ticket.self, from: JSONSerialization.data(withJSONObject: dict))
    }

    @Test("endsAt decodes from the wire; absent or null decodes as nil")
    func decoding() async throws {
        let withEnd = try await ticket(endsAt: "2026-11-02T16:00:00.000Z")
        #expect(withEnd.endsAt == ISO8601DateFormatter().date(from: "2026-11-02T16:00:00Z"))
        #expect(try await ticket(endsAt: nil).endsAt == nil)
        #expect(try await ticket(endsAt: nil, absentKey: true).endsAt == nil)
    }

    @Test("With an end: a 22-hour session is still current in hour 20, and ends 2 h after its end")
    func longSession() async throws {
        let t = try await ticket(endsAt: "2026-11-02T16:00:00.000Z")  // 22 h after the start
        let hour20 = Self.start.addingTimeInterval(20 * 3600)
        #expect(OfflineTicketPolicy.isCurrent(t, now: hour20))
        #expect(TicketCodeView.presentation(for: t, now: hour20) == .code)  // beyond the old 12 h rule
        guard case let .tickets(upcoming, past, _) = MyTicketsViewModel.split([t], now: hour20) else {
            Issue.record("expected tickets"); return
        }
        #expect(upcoming.map(\.id) == ["tkt-end"] && past.isEmpty)
        #expect(OfflineTicketPolicy.keep([t], now: hour20).count == 1)

        let endPlus2 = Self.start.addingTimeInterval(24 * 3600)
        #expect(OfflineTicketPolicy.isCurrent(t, now: endPlus2))
        let after = endPlus2.addingTimeInterval(60)
        #expect(!OfflineTicketPolicy.isCurrent(t, now: after))
        #expect(TicketCodeView.presentation(for: t, now: after) == .ended)
        #expect(OfflineTicketPolicy.keep([t], now: after).isEmpty)
        guard case let .tickets(up2, past2, _) = MyTicketsViewModel.split([t], now: after) else {
            Issue.record("expected tickets"); return
        }
        #expect(up2.isEmpty && past2.map(\.id) == ["tkt-end"])
    }

    @Test("With an end: a short show moves to past 2 h after it ends, not 12 h after it starts")
    func shortSession() async throws {
        let t = try await ticket(endsAt: "2026-11-01T20:00:00.000Z")  // a 2-hour show
        #expect(OfflineTicketPolicy.isCurrent(t, now: Self.start.addingTimeInterval(4 * 3600)))
        let fiveHours = Self.start.addingTimeInterval(5 * 3600)
        #expect(!OfflineTicketPolicy.isCurrent(t, now: fiveHours))
        #expect(TicketCodeView.presentation(for: t, now: fiveHours) == .ended)
    }

    @Test("Without an end (older server): the 12-hour rule after the start still applies")
    func fallback() async throws {
        for t in [try await ticket(endsAt: nil), try await ticket(endsAt: nil, absentKey: true)] {
            #expect(OfflineTicketPolicy.currentUntil(t) == Self.start.addingTimeInterval(12 * 3600))
            #expect(OfflineTicketPolicy.isCurrent(t, now: Self.start.addingTimeInterval(11 * 3600)))
            #expect(!OfflineTicketPolicy.isCurrent(t, now: Self.start.addingTimeInterval(13 * 3600)))
            #expect(TicketCodeView.presentation(for: t, now: Self.start.addingTimeInterval(13 * 3600)) == .ended)
            #expect(OfflineTicketPolicy.keep([t], now: Self.start.addingTimeInterval(13 * 3600)).isEmpty)
        }
    }

    @Test("An end before the start is not believed; the fallback is used")
    func endBeforeStart() async throws {
        let t = try await ticket(endsAt: "2026-11-01T10:00:00.000Z")
        #expect(OfflineTicketPolicy.currentUntil(t) == Self.start.addingTimeInterval(12 * 3600))
    }

    @Test("The offline copy keeps endsAt, and a copy saved before endsAt existed still loads")
    func offlineRoundTrip() async throws {
        let store = FileOfflineTicketStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("etg-end-\(UUID().uuidString)"))
        defer { store.clear() }
        let t = try await ticket(endsAt: "2026-11-02T16:00:00.000Z")
        let hour20 = Self.start.addingTimeInterval(20 * 3600)
        try store.save([t], userId: "usr-demo", now: hour20)
        let loaded = try #require(store.load(userId: "usr-demo", now: hour20))
        #expect(loaded.tickets.first?.endsAt == t.endsAt)

        // An old file: same shape, no endsAt key.
        let data = try JSONEncoder().encode(loaded)
        var dict = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        var tickets = try #require(dict["tickets"] as? [[String: Any]])
        tickets[0].removeValue(forKey: "endsAt")
        dict["tickets"] = tickets
        let old = try JSONDecoder().decode(CachedWallet.self, from: JSONSerialization.data(withJSONObject: dict))
        #expect(old.tickets.first?.endsAt == nil)
    }
}
