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
    /// Tiers the app may not sell (paid tiers of an online event) are left out, so no price is
    /// shown for something that can't be bought here. In an all-in market (#785) this is the
    /// cheapest ticket's all-in price, or nil when it has none.
    nonisolated static func lowestPrice(_ event: EventDetail) -> (minor: Int, currency: String)? {
        PriceDisplay.fromTicket(event.sessions.flatMap(\.ticketTypes).filter { InAppPurchasePolicy.sellable($0, in: event) },
                                mode: event.priceDisplayMode)
    }

    /// Dates still on sale: not yet started, or running with sales open (sell during the event).
    nonisolated static func upcomingSessions(_ event: EventDetail, now: Date = .now) -> [EventSession] {
        event.sessions.filter { $0.salesOpen(now: now) }.sorted { $0.startsAt < $1.startsAt }
    }
}

struct EventDetailView: View {
    let slug: String
    @Environment(\.dynamicTypeSize) private var typeSize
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
        .toolbar {
            // The event's page on the website, which also opens this screen through the app's
            // universal link.
            if let event = model?.state.value, let url = Self.shareURL(event, webHost: container.configuration.webHost) {
                ToolbarItem(placement: .primaryAction) {
                    ShareLink(item: url, subject: Text(event.title)) {
                        Label("Share", systemImage: "square.and.arrow.up")
                    }
                    .accessibilityIdentifier("event.share")
                }
            }
            // The website's heart: saved on this phone, signed in or not.
            if let event = model?.state.value, container.features.savedEvents {
                ToolbarItem(placement: .primaryAction) {
                    SaveEventToolbarButton(eventId: event.id, title: event.title)
                }
            }
        }
        .task {
            if model == nil { model = EventDetailViewModel(slug: slug, catalog: container.catalog) }
            if model?.state.value == nil { await model?.load() }
        }
    }

    private func content(_ event: EventDetail) -> some View {
        let sessions = EventDetailViewModel.upcomingSessions(event)
        let first = sessions.first
        let zone = first?.timeZone ?? event.timeZone
        return ScrollView {
            VStack(alignment: .leading, spacing: ETGSpace.xl) {
                // No picture: start with the title, never an empty dark box.
                if !event.gallery.isEmpty {
                    EventGallery(event: event, base: container.configuration.apiBaseURL)
                }

                header(event)

                if let first { facts(event, session: first, zone: zone, count: sessions.count) }

                if InAppPurchasePolicy.withholdsTiers(event), event.ended != true {
                    StatusCard(symbol: "globe", title: InAppPurchasePolicy.onlineUnavailableTitle,
                               message: InAppPurchasePolicy.nothingSellable(event)
                                   ? InAppPurchasePolicy.onlineUnavailableMessage : InAppPurchasePolicy.onlineFreeOnlyMessage)
                        .accessibilityIdentifier("event.onlineNotSold")
                }
                if event.ended == true {
                    StatusCard(symbol: "calendar.badge.checkmark", title: "This event has ended",
                               message: event.endedAt.map { "It ended on \(Formatters.dayAndTime($0, timeZone: event.timeZone).day). Browse what's on next." }
                                   ?? "Browse what's on next.")
                } else if event.paidSalesBlocked {
                    StatusCard(symbol: "creditcard", title: Self.paidNotOnSaleTitle, message: Self.paidNotOnSaleMessage)
                }

                if let description = event.description, !description.isEmpty {
                    detailSection("About this event") {
                        Text(description).font(ETGFont.body).foregroundStyle(ETGColor.inkSecondary)
                            .lineSpacing(4)
                    }
                }

                if let artists = event.artists, !artists.isEmpty {
                    detailSection("Artists") {
                        ForEach(artists, id: \.self) { artist in ArtistRow(artist: artist) }
                    }
                }

                if !event.isOnline { venue(event) }
                organizer(event)

                detailSection("Dates and tickets") {
                    if sessions.isEmpty {
                        Text(event.ended == true ? "This event has ended." : "No upcoming dates.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                    }
                    ForEach(sessions) { session in SessionCard(session: session, timeZone: session.timeZone ?? event.timeZone, event: event) }
                    if PriceDisplay.isAllIn(event.priceDisplayMode) {
                        Text(PriceDisplay.allInNote).font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                }

                if let policy = event.refundPolicy, !policy.isEmpty {
                    detailSection("Refund policy") {
                        Text(policy).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    }
                }

                if !event.terms.isEmpty {
                    detailSection("Terms and conditions") {
                        Text("Set by \(event.organizer.name). By booking, you agree to these terms.")
                            .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                        ForEach(Array(event.terms.enumerated()), id: \.offset) { index, term in
                            HStack(alignment: .firstTextBaseline, spacing: ETGSpace.sm) {
                                Text("\(index + 1).").monospacedDigit().foregroundStyle(ETGColor.muted)
                                Text(term).foregroundStyle(ETGColor.inkSecondary)
                            }
                            .font(ETGFont.subheadline)
                            .accessibilityElement(children: .combine)
                        }
                    }
                    .accessibilityIdentifier("event.terms")
                }
            }
            .padding(.horizontal, ETGSpace.gutter)
            .padding(.top, ETGSpace.md)
            .padding(.bottom, ETGSpace.xxl)
        }
        // safeAreaInset keeps the bar above the home indicator and lets the scroll content
        // end above it, so nothing hides behind the bar.
        .safeAreaInset(edge: .bottom) { bookingBar(event) }
    }

    /// Category and any content label, then the title in the display face: left-aligned, as an
    /// iPhone detail screen reads. The one Book tickets action lives in the sticky bar.
    private func header(_ event: EventDetail) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            HStack(spacing: ETGSpace.sm) {
                Eyebrow(text: Formatters.category(event.category))
                ContentLabelBadge(label: event.contentLabel)
            }
            Text(event.title)
                .font(ETGFont.display)
                .foregroundStyle(ETGColor.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The key facts as icon rows (date, time and duration, place), the native detail pattern.
    private func facts(_ event: EventDetail, session: EventSession, zone: String?, count: Int) -> some View {
        let when = Formatters.dayAndTime(session.startsAt, timeZone: zone)
        let more = count > 1 ? " · \(count - 1) more date\(count == 2 ? "" : "s")" : ""
        return VStack(alignment: .leading, spacing: 0) {
            factRow("calendar", Self.longDay(session.startsAt, zone: zone), detail: more.isEmpty ? nil : String(more.dropFirst(3)))
            Divider().overlay(ETGColor.rule).padding(.leading, 44)
            factRow("clock", when.time, detail: Self.duration(session))
            Divider().overlay(ETGColor.rule).padding(.leading, 44)
            if event.isOnline {
                factRow("globe", "Online event", detail: nil)
            } else {
                factRow("mappin.and.ellipse", event.venue.name, detail: event.venue.city)
            }
        }
        .padding(.horizontal, ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
    }

    private func factRow(_ symbol: String, _ title: String, detail: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: ETGSpace.md) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(ETGColor.goldText)
                .frame(width: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                if let detail { Text(detail).font(ETGFont.caption).foregroundStyle(ETGColor.inkSecondary) }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, ETGSpace.md)
        .accessibilityElement(children: .combine)
    }

    private func venue(_ event: EventDetail) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            Text("VENUE").font(ETGFont.eyebrow).tracking(1).foregroundStyle(ETGColor.muted)
            Text(event.venue.name).font(ETGFont.card).foregroundStyle(ETGColor.ink)
            Text(Self.venueAddress(event))
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
            if let maps = Self.mapsURL(event) {
                Link(destination: maps) {
                    Label("Get directions", systemImage: "arrow.triangle.turn.up.right.diamond")
                        .font(ETGFont.headline)
                        .foregroundStyle(ETGColor.ink)
                        .padding(.horizontal, ETGSpace.lg)
                        .frame(minHeight: 44)
                        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                        .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.ruleStrong))
                }
                .padding(.top, ETGSpace.xs)
                .accessibilityHint("Opens Maps")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func organizer(_ event: EventDetail) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            Text("ORGANIZER").font(ETGFont.eyebrow).tracking(1).foregroundStyle(ETGColor.muted)
            // The name opens their profile (organizers/[id]); Follow sits beside it.
            AdaptiveStack(spacing: ETGSpace.md) {
                if container.features.organizerProfiles {
                    NavigationLink(value: Route.organizer(id: event.organizer.id)) {
                        organizerIdentity(event.organizer, chevron: true)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the organizer's page")
                    .accessibilityIdentifier("event.organizer")
                } else {
                    organizerIdentity(event.organizer, chevron: false)
                }
                if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
                FollowButton(organizationId: event.organizer.id, organizationName: event.organizer.name, source: .eventPage)
            }
            if let seller = event.organizer.seller {
                Text("Sold by \(seller.line)").font(ETGFont.caption).foregroundStyle(ETGColor.muted)
            }
            if let age = event.ageLimit, age > 0 {
                Label(Self.ageLimitText(age), systemImage: "person.crop.circle.badge.checkmark")
                    .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    .accessibilityLabel("Audience: \(Self.ageLimitText(age))")
                    .accessibilityIdentifier("event.ageLimit")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func organizerIdentity(_ organizer: EventDetail.Organizer, chevron: Bool) -> some View {
        HStack(spacing: ETGSpace.md) {
            OrganizerLogo(name: organizer.name, logoPath: organizer.logoUrl, size: 40)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(organizer.name).font(ETGFont.card).foregroundStyle(ETGColor.ink)
                        .multilineTextAlignment(.leading)
                    if chevron {
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                            .foregroundStyle(ETGColor.muted).accessibilityHidden(true)
                    }
                }
                if organizer.verified == true { VerifiedOrganizerBadge() }
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// The website's sticky bar: the price on the left, Book tickets on the right.
    private func bookingBar(_ event: EventDetail) -> some View {
        let sessions = EventDetailViewModel.upcomingSessions(event)
        // Price beside the button, or above a full-width button at accessibility text sizes.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: ETGSpace.sm))
            : AnyLayout(HStackLayout(spacing: ETGSpace.md))
        return layout {
            if let lowest = EventDetailViewModel.lowestPrice(event), Self.canBook(event, sessions: sessions) {
                FromPrice(minor: lowest.minor, currency: lowest.currency,
                          includesFees: PriceDisplay.isAllIn(event.priceDisplayMode))
            }
            if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
            if !Self.canBook(event, sessions: sessions) {
                Button(Self.unavailableTitle(event, sessions: sessions)) {}
                    .buttonStyle(.etgPrimary)
                    .disabled(true)
                    .accessibilityIdentifier("event.notBuyable")
            } else {
                NavigationLink(value: Route.selectTickets(event, sessionId: nil)) {
                    Text("Book tickets")
                        .font(ETGFont.headline)
                        .padding(.horizontal, ETGSpace.xl)
                        .frame(maxWidth: typeSize.isAccessibilitySize ? .infinity : nil, minHeight: 48)
                        .foregroundStyle(ETGColor.onAction)
                        .background(ETGColor.action, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("event.getTickets")
            }
        }
        .padding(.horizontal, ETGSpace.gutter)
        .padding(.top, ETGSpace.md)
        .padding(.bottom, ETGSpace.sm)
        .background(ETGColor.surface.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Rectangle().fill(ETGColor.rule).frame(height: 1) }
    }

    /// The address, with the city added only when the address doesn't already name it.
    nonisolated static func venueAddress(_ event: EventDetail) -> String {
        guard let address = event.venue.address, !address.isEmpty else { return event.venue.city }
        return address.localizedCaseInsensitiveContains(event.venue.city) ? address : "\(address), \(event.venue.city)"
    }

    nonisolated static func canBook(_ event: EventDetail, sessions: [EventSession]) -> Bool {
        !sessions.isEmpty && !sessions.allSatisfy { $0.ticketTypes.allSatisfy { !buyable($0, event) } }
    }

    /// "Saturday 9 January" in the venue's zone.
    nonisolated static func longDay(_ date: Date, zone: String?) -> String {
        var style = Date.FormatStyle.dateTime.weekday(.wide).day().month(.wide)
        style.timeZone = Formatters.venueZone(zone)
        style.locale = Locale(identifier: "en_GB")
        return date.formatted(style)
    }

    /// "1 hour", "2 hours 30 minutes".
    nonisolated static func duration(_ session: EventSession) -> String? {
        let seconds = session.endsAt.timeIntervalSince(session.startsAt)
        guard seconds > 0 else { return nil }
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = seconds >= 86_400 ? [.day, .hour] : [.hour, .minute]
        formatter.unitsStyle = .full
        formatter.maximumUnitCount = 2
        return formatter.string(from: seconds)
    }

    nonisolated static func initials(_ name: String) -> String {
        name.split(separator: " ").prefix(2).compactMap { $0.first.map(String.init) }.joined().uppercased()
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

    /// A tier that can be put in the basket now: on sale, not sold out, (for paid tiers)
    /// payable, and one the app may sell under the App Store rules (InAppPurchasePolicy).
    nonisolated static func buyable(_ type: TicketTypeOption, _ event: EventDetail) -> Bool {
        type.available > 0 && type.isOnSale && !(type.priceMinor > 0 && event.paidSalesBlocked)
            && InAppPurchasePolicy.sellable(type, in: event)
    }

    /// The disabled booking button's words when nothing can be bought.
    nonisolated static func unavailableTitle(_ event: EventDetail, sessions: [EventSession]) -> String {
        if event.ended == true { return "Event ended" }
        if sessions.isEmpty { return "No upcoming dates" }
        if InAppPurchasePolicy.nothingSellable(event) { return InAppPurchasePolicy.onlineUnavailableTitle }
        if sessions.allSatisfy({ $0.ticketTypes.allSatisfy { $0.available == 0 } }) { return "Sold out" }
        return "Not on sale"
    }

    /// https://<web host>/events/<slug>; the MOCK build has no web host and uses production's.
    nonisolated static func shareURL(_ event: EventDetail, webHost: String?) -> URL? {
        let slug = event.slug.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? event.slug
        return URL(string: "https://\(webHost ?? "eticketsgo.com")/events/\(slug)")
    }

    /// "18+", as the website and Android say it.
    nonisolated static func ageLimitText(_ age: Int) -> String { "Age limit: \(age)+" }

    /// Why a tier can't be bought, or nil when it can.
    nonisolated static func unavailableReason(_ type: TicketTypeOption, _ event: EventDetail, timeZone: String?) -> String? {
        if !InAppPurchasePolicy.sellable(type, in: event) { return InAppPurchasePolicy.tierUnavailable }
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

/// One performer: initials, name, role and bio (as the website's artists card).
struct ArtistRow: View {
    let artist: EventDetail.Artist

    var body: some View {
        HStack(alignment: .top, spacing: ETGSpace.md) {
            Text(ProfileFormat.initials(artist.name))
                .font(ETGFont.subheadline.weight(.bold))
                .foregroundStyle(ETGColor.ink)
                .frame(width: 44, height: 44)
                .background(ETGColor.sunken, in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(artist.name).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                if let role = artist.role, !role.isEmpty {
                    Text(role).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                }
                if let bio = artist.bio, !bio.isEmpty {
                    Text(bio).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct SessionCard: View {
    let session: EventSession
    var timeZone: String?
    var event: EventDetail?
    @Environment(\.dynamicTypeSize) private var typeSize
    var priceMode: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            let when = Formatters.dayAndTime(session.startsAt, timeZone: timeZone)
            AdaptiveStack {
                Text(when.day).font(ETGFont.headline)
                Text(when.time).font(ETGFont.headline.monospacedDigit()).foregroundStyle(ETGColor.muted)
                if !typeSize.isAccessibilitySize { Spacer() }
                if let badge = session.availabilityBadge?.text { Pill(text: badge) }
                if session.seatBased == true { Pill(text: "Reserved seating") }
            }
            .foregroundStyle(ETGColor.ink)
            if session.isRunningOnSale(), let close = session.salesCloseAt {
                Text("Started at \(Formatters.time(session.startsAt, timeZone: timeZone)) · tickets on sale until \(Formatters.time(close, timeZone: timeZone))")
                    .font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.goldText)
            }
            ForEach(session.ticketTypes) { type in
                AdaptiveStack {
                    Text(type.name).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    if !typeSize.isAccessibilitySize { Spacer() }
                    if let reason = event.flatMap({ EventDetailView.unavailableReason(type, $0, timeZone: timeZone) })
                        ?? (type.available == 0 ? "Sold out" : nil) {
                        Text(reason).font(ETGFont.caption.weight(.semibold)).foregroundStyle(type.available == 0 ? ETGColor.critical : ETGColor.muted)
                    } else {
                        Text(PriceDisplay.ticketText(type, mode: priceMode ?? event?.priceDisplayMode))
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
