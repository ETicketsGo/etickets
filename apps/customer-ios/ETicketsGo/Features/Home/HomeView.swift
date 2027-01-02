import SwiftUI
import Observation

@MainActor
@Observable
final class HomeViewModel {
    private(set) var state: Loadable<DiscoveryFeed> = .idle
    private let catalog: any CatalogRepository

    init(catalog: any CatalogRepository) { self.catalog = catalog }

    private var loadedScope: MarketScope?

    /// A different city or market never shows the last one's shelves while it loads.
    func load(_ scope: MarketScope) async {
        if scope != loadedScope { state = .loading; loadedScope = scope }
        if state.value == nil { state = .loading }
        do {
            let feed = try await catalog.discovery(scope)
            guard scope == loadedScope else { return }
            state = .loaded(feed)
        } catch {
            guard scope == loadedScope else { return }
            // Keep showing what we had on a failed refresh; only an empty screen shows the error.
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }
}

/// Home, laid out as the storefront's phone home (customer-web, DESIGN-SYSTEM.md §5): the top
/// bar (wordmark + city, search below), a photo hero for the lead event with "Book tickets",
/// filter chips, then "Coming up" (a featured card and list rows) and "Now showing".
struct HomeView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @State private var model: HomeViewModel?

    @State private var viewportHeight: CGFloat = 800

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                if container.city.needsCountry {
                    CountryPromptView().padding(.top, ETGSpace.xl)
                } else if let model {
                    LoadableView(state: model.state, retry: { Task { await reload() } }) { feed in
                        sections(feed)
                    }
                }
            }
            .padding(.bottom, ETGSpace.xxl)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { viewportHeight = $0 }
        .etgScreenBackground()
        // The navigation bar is hidden here, so keep a paper strip behind the status bar:
        // content must not scroll visibly under the clock and Dynamic Island.
        .safeAreaInset(edge: .top, spacing: 0) {
            ETGColor.canvas.frame(height: 0).background(ETGColor.canvas.ignoresSafeArea(edges: .top))
        }
        .toolbar(.hidden, for: .navigationBar)
        .refreshable { await reload() }
        .task(id: container.city.scope) {
            if model == nil { model = HomeViewModel(catalog: container.catalog) }
            await reload()
        }
    }

    /// Waits (showing the loading state) until the market is known: never an unscoped feed.
    private func reload() async {
        guard let scope = container.city.scope else { return }
        await model?.load(scope)
    }

    // MARK: Top bar

    @Environment(\.dynamicTypeSize) private var typeSize

    private var header: some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            if typeSize.isAccessibilitySize {
                HStack(spacing: ETGSpace.sm) {
                    BrandMark()
                    EnvironmentBadge(environment: container.configuration.environment)
                }
                cityButton
            } else {
                HStack(spacing: ETGSpace.sm) {
                    BrandMark()
                    EnvironmentBadge(environment: container.configuration.environment)
                    Spacer(minLength: ETGSpace.sm)
                    cityButton
                }
            }
            Button { router.explore() } label: {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").font(.system(size: 17, weight: .medium))
                    Text("Search events, films, venues and artists").lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                }
                .font(ETGFont.control)
                .foregroundStyle(ETGColor.muted)
                .padding(.horizontal, 14)
                .padding(.vertical, ETGSpace.sm)
                .frame(minHeight: 46)
                .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.field))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search events, films, venues and artists")
            .accessibilityHint("Opens Explore")
        }
        .padding(.horizontal, ETGSpace.gutter)
        .padding(.top, ETGSpace.sm)
        .padding(.bottom, ETGSpace.md)
        .overlay(alignment: .bottom) { Rectangle().fill(ETGColor.rule).frame(height: 1) }
    }

    private var cityButton: some View {
        Button { container.city.isPresentingPicker = true } label: {
            HStack(spacing: 6) {
                Image(systemName: "mappin.and.ellipse").font(.system(size: 15, weight: .semibold))
                Text(container.city.chipLabel).font(ETGFont.headline).lineLimit(1)
            }
            .foregroundStyle(ETGColor.ink)
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(Capsule().fill(ETGColor.surface))
            .overlay(Capsule().strokeBorder(ETGColor.ruleStrong))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(container.city.needsCountry
            ? "Choose your country"
            : "Browsing \(container.city.label). Change city or country")
        .accessibilityIdentifier("home.city")
    }

    // MARK: Sections

    @ViewBuilder
    private func sections(_ feed: DiscoveryFeed) -> some View {
        let base = container.configuration.apiBaseURL
        let lead = feed.trendingEvents.first ?? feed.thisWeekend.first
        if let lead {
            NavigationLink(value: Route.event(slug: lead.slug)) {
                HomeHero(event: lead, imageBase: base, minHeight: min(500, max(360, viewportHeight - 300)))
            }
                .buttonStyle(.plain)
                .accessibilityIdentifier("home.hero")
        }
        // No categories means nothing on here: an "All" chip alone would lead nowhere new.
        if !feed.categories.isEmpty { chips(feed) }
        let comingUp = Self.comingUp(feed, excluding: lead)
        if !comingUp.isEmpty {
            VStack(alignment: .leading, spacing: ETGSpace.lg) {
                sectionTitle(container.city.market == nil ? "Coming up" : "Coming up in \(container.city.label)", seeAll: { router.explore() })
                if let first = comingUp.first {
                    NavigationLink(value: Route.event(slug: first.slug)) {
                        EventCard(event: first, imageBase: base, width: nil, featured: true)
                    }
                    .buttonStyle(.plain)
                    .saveEventMenu(first.id)
                    .padding(.horizontal, ETGSpace.gutter)
                }
                VStack(spacing: 0) {
                    ForEach(comingUp.dropFirst()) { event in
                        Rectangle().fill(ETGColor.rule).frame(height: 1)
                        NavigationLink(value: Route.event(slug: event.slug)) { EventRow(event: event, imageBase: base) }
                            .buttonStyle(.plain)
                            .saveEventMenu(event.id)
                    }
                }
                .padding(.horizontal, ETGSpace.gutter)
            }
            .padding(.top, ETGSpace.xl)
        }
        if !feed.nowShowing.isEmpty {
            VStack(alignment: .leading, spacing: ETGSpace.lg) {
                sectionTitle("Now showing", seeAll: { router.paths[router.selectedTab, default: []].append(.movies) })
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: ETGSpace.md) {
                        ForEach(feed.nowShowing) { movie in
                            NavigationLink(value: Route.movie(movie)) { MoviePosterCard(movie: movie, width: 140) }
                                .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, ETGSpace.gutter)
                }
            }
            .padding(.top, ETGSpace.section)
        }
        if lead == nil && feed.nowShowing.isEmpty {
            EmptyStateView(
                systemImage: "calendar",
                title: container.city.market == nil ? "Nothing on yet" : "Nothing on in \(container.city.label) yet",
                message: "New films and events will appear here as organizers publish them."
            ) {
                Button("Change city or country") { container.city.isPresentingPicker = true }
                    .buttonStyle(.etgSecondary)
                    .frame(maxWidth: 260)
                    .accessibilityIdentifier("home.changeCity")
            }
                .padding(.top, ETGSpace.xxl)
        }
    }

    /// Trending then this weekend, without repeats and without the hero's event.
    static func comingUp(_ feed: DiscoveryFeed, excluding lead: EventSummary?) -> [EventSummary] {
        var seen = Set([lead?.id].compactMap { $0 })
        return (feed.trendingEvents + feed.thisWeekend).filter { seen.insert($0.id).inserted }
    }

    private func chips(_ feed: DiscoveryFeed) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ETGSpace.sm) {
                FilterChip(title: "All", isSelected: true) { router.explore() }
                ForEach(feed.categories, id: \.self) { category in
                    FilterChip(title: Formatters.category(category), isSelected: false) {
                        router.explore(category: category)
                    }
                }
            }
            .padding(.horizontal, ETGSpace.gutter)
        }
        .padding(.top, ETGSpace.xl)
        .accessibilityLabel("Categories")
    }

    private func sectionTitle(_ title: String, seeAll: (() -> Void)?) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(ETGFont.section)
                .foregroundStyle(ETGColor.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: ETGSpace.sm)
            if let seeAll {
                Button("See all", action: seeAll)
                    .font(ETGFont.headline)
                    .foregroundStyle(ETGColor.ink)
                    .underline()
            }
        }
        .padding(.horizontal, ETGSpace.gutter)
    }
}

/// The lead event on a stage band: the photo under a scrim, the category as a gold eyebrow,
/// the title in the hero face, date, place and organizer, then "Book tickets" and the price.
struct HomeHero: View {
    let event: EventSummary
    var imageBase: URL?
    /// At least this tall: 500pt on a modern iPhone, less on a small one so "Book tickets" is
    /// on screen above the tab bar without scrolling (iPhone SE: 667pt tall).
    var minHeight: CGFloat = 500

    var body: some View {
        // The text sets the height (at least 500pt, as the website's phone hero); the photo and
        // its scrim fill behind it, so large text grows the band instead of spilling out of it.
        content
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .bottomLeading)
            .background {
                ZStack {
                    ArtworkView(url: event.imageURL(for: .banner, base: imageBase), title: "", category: nil, compact: true)
                    scrim
                }
            }
            .clipped()
            .accessibilityElement(children: .combine)
            .accessibilityHint("Opens event details")
    }

    private var scrim: some View {
            LinearGradient(
                stops: [.init(color: ETGStage.canvas.opacity(0.15), location: 0),
                        .init(color: ETGStage.canvas.opacity(0.55), location: 0.45),
                        .init(color: ETGStage.canvas.opacity(0.95), location: 1)],
                startPoint: .top, endPoint: .bottom)
    }

    private var content: some View {
            VStack(alignment: .leading, spacing: ETGSpace.md) {
                HStack(spacing: ETGSpace.sm) {
                    Eyebrow(text: [Formatters.category(event.category), event.isOnline ? nil : event.venue.city]
                        .compactMap { $0 }.joined(separator: " / "), onStage: true)
                    if let label = ContentLabelBadge.text(for: event.contentLabel) {
                        Text(label).font(ETGFont.eyebrow).foregroundStyle(ETGStage.inkSecondary)
                            .padding(.horizontal, 8).padding(.vertical, 3)
                            .overlay(Capsule().strokeBorder(ETGStage.rule))
                    }
                }
                Text(event.title)
                    .font(ETGFont.hero)
                    .foregroundStyle(ETGStage.ink)
                    .lineLimit(3)
                    .minimumScaleFactor(0.75)
                VStack(alignment: .leading, spacing: 6) {
                    if let date = event.nextSessionAt {
                        let when = Formatters.dayAndTime(date, timeZone: event.venue.timezone)
                        (Text(when.day).font(ETGFont.headline) + Text("  " + when.time).font(ETGFont.body))
                            .foregroundStyle(ETGStage.ink)
                    }
                    if event.isOnline {
                        Text("Online").font(ETGFont.headline).foregroundStyle(ETGStage.ink)
                    } else {
                        (Text(event.venue.name).font(ETGFont.headline).foregroundStyle(ETGStage.ink)
                            + Text("  " + event.venue.city).font(ETGFont.body).foregroundStyle(ETGStage.inkSecondary))
                    }
                    Text("By \(event.organizer)").font(ETGFont.body).foregroundStyle(ETGStage.muted)
                }
                AdaptiveStack(spacing: ETGSpace.lg) {
                    Text("Book tickets")
                        .font(ETGFont.headline)
                        .padding(.horizontal, ETGSpace.xl)
                        .frame(minHeight: 48)
                        .foregroundStyle(ETGStage.onAction)
                        .background(ETGStage.action, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                    if InAppPurchasePolicy.showsPrice(event) {
                        FromPrice(event: event, onStage: true)
                    }
                }
                .padding(.top, ETGSpace.sm)
            }
            .padding(.horizontal, ETGSpace.gutter)
            .padding(.top, ETGSpace.xxl)
            .padding(.bottom, ETGSpace.xl)
    }
}

#Preview {
    NavigationStack { HomeView() }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}
