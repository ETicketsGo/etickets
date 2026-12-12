import SwiftUI
import Observation

@MainActor
@Observable
final class EventDetailViewModel {
    let slug: String
    private(set) var state: Loadable<EventDetail> = .idle
    private let catalog: any CatalogRepository

    init(slug: String, catalog: any CatalogRepository) {
        self.slug = slug
        self.catalog = catalog
    }

    func load() async {
        if state.value == nil { state = .loading }
        do {
            state = .loaded(try await catalog.event(slug: slug))
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// Cheapest ticket across the event's sessions, for the summary line. Display only —
    /// the price charged is always the server's quote.
    nonisolated static func lowestPrice(_ event: EventDetail) -> (minor: Int, currency: String)? {
        event.sessions.flatMap(\.ticketTypes).min { $0.priceMinor < $1.priceMinor }
            .map { ($0.priceMinor, $0.currency) }
    }

    /// Dates still on sale: not yet started, or running with sales open (sell during the event).
    nonisolated static func upcomingSessions(_ event: EventDetail, now: Date = .now) -> [EventSession] {
        event.sessions.filter { $0.salesOpen(now: now) }.sorted { $0.startsAt < $1.startsAt }
    }
}

struct EventDetailView: View {
    let slug: String
    @Environment(AppContainer.self) private var container
    @State private var model: EventDetailViewModel?

    var body: some View {
        Group {
            if let model {
                LoadableView(state: model.state, retry: { Task { await model.load() } }) { event in
                    content(event)
                }
            } else {
                LoadingStateView()
            }
        }
        .etgScreenBackground()
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if model == nil { model = EventDetailViewModel(slug: slug, catalog: container.catalog) }
            if model?.state.value == nil { await model?.load() }
        }
    }

    private func content(_ event: EventDetail) -> some View {
        let sessions = EventDetailViewModel.upcomingSessions(event)
        return ScrollView {
            VStack(alignment: .leading, spacing: ETGSpace.xl) {
                ArtworkView(
                    url: event.imageURL(for: .banner, base: container.configuration.apiBaseURL),
                    title: event.title,
                    systemImage: CategorySymbol.name(for: event.category))
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: ETGRadius.card))

                VStack(alignment: .leading, spacing: ETGSpace.sm) {
                    Eyebrow(text: Formatters.category(event.category))
                    Text(event.title).font(ETGFont.title).foregroundStyle(ETGColor.ink)
                        .accessibilityAddTraits(.isHeader)
                    if event.isOnline {
                        Label("Online event", systemImage: "globe")
                    } else {
                        Label("\(event.venue.name), \(event.venue.city)", systemImage: "mappin.and.ellipse")
                    }
                    if !event.isOnline, let address = event.venue.address {
                        Text(address).padding(.leading, 28)
                    }
                    if !event.isOnline, let maps = Self.mapsURL(event) {
                        Link(destination: maps) {
                            Text("Open in Maps").font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink).underline()
                        }
                        .padding(.leading, 28)
                    }
                    Label("By \(event.organizer.name)", systemImage: "person.2")
                    if let seller = event.organizer.seller {
                        Text("Sold by \(seller.line)").font(ETGFont.caption).padding(.leading, 28)
                    }
                }
                .font(ETGFont.subheadline)
                .foregroundStyle(ETGColor.inkSecondary)

                if let description = event.description, !description.isEmpty {
                    detailSection("About") {
                        Text(description).font(ETGFont.body).foregroundStyle(ETGColor.inkSecondary)
                    }
                }

                if event.ended == true {
                    StatusCard(symbol: "calendar.badge.checkmark", title: "This event has ended",
                               message: event.endedAt.map { "It ended on \(Formatters.dayAndTime($0, timeZone: event.timeZone).day). Browse what's on next." }
                                   ?? "Browse what's on next.")
                } else if event.paidSalesBlocked {
                    StatusCard(symbol: "creditcard", title: Self.paidNotOnSaleTitle, message: Self.paidNotOnSaleMessage)
                }

                detailSection("Dates and tickets") {
                    if sessions.isEmpty {
                        Text(event.ended == true ? "This event has ended." : "No upcoming dates.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                    }
                    ForEach(sessions) { session in SessionCard(session: session, timeZone: session.timeZone ?? event.timeZone, event: event) }
                }

                if let policy = event.refundPolicy, !policy.isEmpty {
                    detailSection("Refund policy") {
                        Text(policy).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                    }
                }
            }
            .padding(.horizontal, ETGSpace.gutter)
            .padding(.vertical, ETGSpace.md)
        }
        // safeAreaInset keeps the bar above the home indicator and lets the scroll content
        // end above it, so nothing hides behind the bar.
        .safeAreaInset(edge: .bottom) { bookingBar(event) }
    }

    private func bookingBar(_ event: EventDetail) -> some View {
        let sessions = EventDetailViewModel.upcomingSessions(event)
        return VStack(spacing: ETGSpace.sm) {
            if let lowest = EventDetailViewModel.lowestPrice(event),
               let price = Formatters.fromPrice(minor: lowest.minor, currency: lowest.currency) {
                Text(price).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
            }
            if sessions.isEmpty || sessions.allSatisfy({ $0.ticketTypes.allSatisfy { !Self.buyable($0, event) } }) {
                Button(event.ended == true ? "Event ended" : sessions.isEmpty ? "No upcoming dates"
                       : sessions.allSatisfy({ $0.ticketTypes.allSatisfy { $0.available == 0 } }) ? "Sold out" : "Not on sale") {}
                    .buttonStyle(.etgPrimary)
                    .disabled(true)
            } else {
                NavigationLink(value: Route.selectTickets(event, sessionId: nil)) {
                    Text("Get tickets")
                }
                .buttonStyle(.etgPrimary)
                .accessibilityIdentifier("event.getTickets")
            }
        }
        .padding(.horizontal, ETGSpace.gutter)
        .padding(.top, ETGSpace.md)
        .padding(.bottom, ETGSpace.sm)
        .background(ETGColor.surface.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Rectangle().fill(ETGColor.rule).frame(height: 1) }
    }

    static func mapsURL(_ event: EventDetail) -> URL? {
        let query = [event.venue.name, event.venue.address, event.venue.city].compactMap { $0 }.joined(separator: ", ")
        var components = URLComponents(string: "https://maps.apple.com/")
        components?.queryItems = [URLQueryItem(name: "q", value: query)]
        return components?.url
    }

    private func detailSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text(title).font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
            content()
        }
    }
}

extension EventDetailView {
    /// Said before anybody pays, as on web and Android (sales-window.ts STARTED_NO_REFUND).
    nonisolated static let startedNoRefund =
        "This event has already started. Tickets bought now cannot be cancelled for a refund."
    nonisolated static let paidNotOnSaleTitle = "Paid tickets are not on sale yet"
    nonisolated static let paidNotOnSaleMessage =
        "The organizer is finishing payment setup. Check back soon. Free tickets, if any, can still be booked."

    /// A tier that can be put in the basket now: on sale, not sold out, and (for paid tiers)
    /// payable — the server refuses the rest, so they aren't offered.
    nonisolated static func buyable(_ type: TicketTypeOption, _ event: EventDetail) -> Bool {
        type.available > 0 && type.isOnSale && !(type.priceMinor > 0 && event.paidSalesBlocked)
    }

    /// Why a tier can't be bought, or nil when it can.
    nonisolated static func unavailableReason(_ type: TicketTypeOption, _ event: EventDetail, timeZone: String?) -> String? {
        switch type.saleState?.uppercased() {
        case "NOT_YET":
            if let start = type.salesStartAt {
                let when = Formatters.dayAndTime(start, timeZone: timeZone)
                return "On sale \(when.day), \(when.time)"
            }
            return "Not on sale yet"
        case "CLOSED": return "Sales closed"
        default: break
        }
        if type.available == 0 { return "Sold out" }
        if type.priceMinor > 0, event.paidSalesBlocked { return "Not on sale yet" }
        return nil
    }
}

struct SessionCard: View {
    let session: EventSession
    var timeZone: String?
    var event: EventDetail?

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            let when = Formatters.dayAndTime(session.startsAt, timeZone: timeZone)
            HStack {
                Text(when.day).font(ETGFont.headline)
                Text(when.time).font(ETGFont.headline.monospacedDigit()).foregroundStyle(ETGColor.muted)
                Spacer()
                if session.seatBased == true { Pill(text: "Reserved seating") }
            }
            .foregroundStyle(ETGColor.ink)
            if session.isRunningOnSale(), let close = session.salesCloseAt {
                Text("Started at \(Formatters.time(session.startsAt, timeZone: timeZone)) · tickets on sale until \(Formatters.time(close, timeZone: timeZone))")
                    .font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.goldText)
            }
            ForEach(session.ticketTypes) { type in
                HStack {
                    Text(type.name).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    Spacer()
                    if let reason = event.flatMap({ EventDetailView.unavailableReason(type, $0, timeZone: timeZone) })
                        ?? (type.available == 0 ? "Sold out" : nil) {
                        Text(reason).font(ETGFont.caption.weight(.semibold)).foregroundStyle(type.available == 0 ? ETGColor.critical : ETGColor.muted)
                    } else {
                        Text(type.priceMinor == 0 ? "Free" : Formatters.money(minor: type.priceMinor, currency: type.currency))
                            .font(ETGFont.subheadline.weight(.semibold))
                            .foregroundStyle(ETGColor.ink)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
    }
}

#Preview {
    NavigationStack { EventDetailView(slug: "monsoon-jazz-nights-hyderabad") }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}
