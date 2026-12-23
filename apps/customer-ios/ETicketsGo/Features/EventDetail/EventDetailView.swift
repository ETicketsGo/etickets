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
    /// In an all-in market (#785) this is the cheapest ticket's all-in price, or nil when it has none.
    nonisolated static func lowestPrice(_ event: EventDetail) -> (minor: Int, currency: String)? {
        PriceDisplay.fromTicket(event.sessions.flatMap(\.ticketTypes), mode: event.priceDisplayMode)
    }

    nonisolated static func upcomingSessions(_ event: EventDetail, now: Date = .now) -> [EventSession] {
        event.sessions.filter { $0.endsAt > now }.sorted { $0.startsAt < $1.startsAt }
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
                    Label("\(event.venue.name), \(event.venue.city)", systemImage: "mappin.and.ellipse")
                    if let address = event.venue.address {
                        Text(address).padding(.leading, 28)
                    }
                    if let maps = Self.mapsURL(event) {
                        Link(destination: maps) {
                            Text("Open in Maps").font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink).underline()
                        }
                        .padding(.leading, 28)
                    }
                    Label("By \(event.organizer.name)", systemImage: "person.2")
                }
                .font(ETGFont.subheadline)
                .foregroundStyle(ETGColor.inkSecondary)

                if let description = event.description, !description.isEmpty {
                    detailSection("About") {
                        Text(description).font(ETGFont.body).foregroundStyle(ETGColor.inkSecondary)
                    }
                }

                detailSection("Dates and tickets") {
                    if sessions.isEmpty {
                        Text("No upcoming dates.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                    }
                    ForEach(sessions) { session in SessionCard(session: session, timeZone: session.timeZone ?? event.timeZone, priceMode: event.priceDisplayMode) }
                    if PriceDisplay.isAllIn(event.priceDisplayMode) {
                        Text(PriceDisplay.allInNote).font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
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
               let price = PriceDisplay.eventFromText(minor: lowest.minor, currency: lowest.currency, mode: event.priceDisplayMode) {
                Text(price).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
            }
            if sessions.isEmpty || sessions.allSatisfy({ $0.ticketTypes.allSatisfy { $0.available == 0 } }) {
                Button(sessions.isEmpty ? "No upcoming dates" : "Sold out") {}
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

struct SessionCard: View {
    let session: EventSession
    var timeZone: String?
    var priceMode: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            let when = Formatters.dayAndTime(session.startsAt, timeZone: timeZone)
            HStack {
                Text(when.day).font(ETGFont.headline)
                Text(when.time).font(ETGFont.headline.monospacedDigit()).foregroundStyle(ETGColor.muted)
                Spacer()
                if let badge = session.availabilityBadge?.text { Pill(text: badge) }
                if session.seatBased == true { Pill(text: "Reserved seating") }
            }
            .foregroundStyle(ETGColor.ink)
            ForEach(session.ticketTypes) { type in
                HStack {
                    Text(type.name).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    Spacer()
                    if type.available == 0 {
                        Text("Sold out").font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.critical)
                    } else {
                        Text(PriceDisplay.ticketText(type, mode: priceMode))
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
