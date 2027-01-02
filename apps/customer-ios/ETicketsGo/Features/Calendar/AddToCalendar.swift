import EventKit
import EventKitUI
import SwiftUI

/// What goes into the customer's calendar for a show: the website's .ics, made native
/// (web-kit utils.ts `buildIcsDataUrl`, used by the confirmation and ticket pages).
///
/// - The title is the event's; the start is the server's, kept in the venue's zone so the
///   calendar shows the venue's clock.
/// - The end is the session's end when the server sent one, else two hours after the start,
///   as on the website.
/// - The note is the website's ("Your ETicketsGo ticket ETG-…" / "Your ETicketsGo booking") and
///   the link is the event page.
struct CalendarEntry: Equatable, Identifiable, Sendable {
    let title: String
    let start: Date
    let end: Date
    let timeZone: TimeZone?
    let location: String?
    let url: URL?
    let notes: String

    var id: String { "\(title)|\(start.timeIntervalSince1970)" }

    static let defaultDuration: TimeInterval = 2 * 3_600

    static func ticket(_ ticket: Ticket, webHost: String?) -> CalendarEntry {
        let online = ticket.attendanceMode?.uppercased() == "ONLINE"
        return CalendarEntry(
            title: ticket.event.title, start: ticket.startsAt,
            end: end(start: ticket.startsAt, end: ticket.endsAt),
            timeZone: ticket.timezone.flatMap(TimeZone.init(identifier:)),
            location: online ? nil : (ticket.cinemaName ?? ticket.venueName),
            url: eventURL(slug: ticket.event.slug, webHost: webHost),
            notes: "Your ETicketsGo ticket \(ticket.serial)")
    }

    static func booking(_ booking: Booking, webHost: String?) -> CalendarEntry {
        CalendarEntry(
            title: booking.event.title, start: booking.eventSession.startsAt,
            end: end(start: booking.eventSession.startsAt, end: nil),
            timeZone: booking.timeZone.flatMap(TimeZone.init(identifier:)),
            location: nil,
            url: eventURL(slug: booking.event.slug, webHost: webHost),
            notes: "Your ETicketsGo booking")
    }

    /// https://<web host>/events/<slug>; MOCK has no web host and uses production's, as sharing does.
    static func eventURL(slug: String, webHost: String?) -> URL? {
        URL(string: "https://\(webHost ?? ClaimLink.fallbackHost)/events/\(CustomerAPI.escaped(slug))")
    }

    private static func end(start: Date, end: Date?) -> Date {
        if let end, end > start { return end }
        return start.addingTimeInterval(defaultDuration)
    }

    /// Whether it is still worth offering: not once the show is over.
    static func isWorthAdding(start: Date, end: Date?, now: Date = .now) -> Bool {
        now < Self.end(start: start, end: end)
    }
}

/// The system's own event editor, filled in. The customer reviews it and taps Add; nothing is
/// written without that. On iOS 17 and later the editor runs outside the app, so it needs no
/// calendar access and asks for none.
struct CalendarEventEditor: UIViewControllerRepresentable {
    let entry: CalendarEntry
    var onFinish: (EKEventEditViewAction) -> Void = { _ in }

    func makeCoordinator() -> Coordinator { Coordinator(onFinish: onFinish) }

    func makeUIViewController(context: Context) -> EKEventEditViewController {
        let store = EKEventStore()
        let event = EKEvent(eventStore: store)
        event.title = entry.title
        event.startDate = entry.start
        event.endDate = entry.end
        event.timeZone = entry.timeZone
        event.location = entry.location
        event.url = entry.url
        event.notes = entry.notes
        let controller = EKEventEditViewController()
        controller.eventStore = store
        controller.event = event
        controller.editViewDelegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: EKEventEditViewController, context: Context) {}

    final class Coordinator: NSObject, EKEventEditViewDelegate {
        let onFinish: (EKEventEditViewAction) -> Void
        init(onFinish: @escaping (EKEventEditViewAction) -> Void) { self.onFinish = onFinish }

        func eventEditViewController(_ controller: EKEventEditViewController, didCompleteWith action: EKEventEditViewAction) {
            onFinish(action)
        }
    }
}

/// "Add to Calendar", presenting the system editor as a sheet.
struct AddToCalendarButton: View {
    let entry: CalendarEntry
    @State private var presented: CalendarEntry?

    var body: some View {
        Button {
            presented = entry
        } label: {
            Label("Add to Calendar", systemImage: "calendar.badge.plus")
        }
        .buttonStyle(.etgSecondary)
        .accessibilityIdentifier("calendar.add")
        .sheet(item: $presented) { entry in
            CalendarEventEditor(entry: entry) { _ in presented = nil }
                .ignoresSafeArea()
        }
    }
}
