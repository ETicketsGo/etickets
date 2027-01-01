import SwiftUI
import Observation

@MainActor
@Observable
final class MoviesViewModel {
    private(set) var state: Loadable<[MovieSummary]> = .idle
    private let catalog: any CatalogRepository

    init(catalog: any CatalogRepository) { self.catalog = catalog }

    /// The "now showing" list from /public/discovery — the one movie listing whose response
    /// contract the inventory confirmed. (GET /public/movies exists; its shape is unverified.)
    /// Scoped to the customer's city or market, like Home.
    private var loadedScope: MarketScope?

    func load(_ scope: MarketScope) async {
        if scope != loadedScope { state = .loading; loadedScope = scope }
        if state.value == nil { state = .loading }
        do {
            let films = try await catalog.discovery(scope).nowShowing
            guard scope == loadedScope else { return }
            state = .loaded(films)
        } catch {
            guard scope == loadedScope else { return }
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }
}

struct MoviesView: View {
    @Environment(AppContainer.self) private var container
    @State private var model: MoviesViewModel?

    private let columns = [GridItem(.flexible(), spacing: ETGSpace.lg), GridItem(.flexible(), spacing: ETGSpace.lg)]

    var body: some View {
        ScrollView {
            if container.city.needsCountry {
                CountryPromptView()
            } else if let model {
                LoadableView(state: model.state, retry: { Task { await reload() } }) { movies in
                    if movies.isEmpty {
                        EmptyStateView(systemImage: "film", title: "No movies showing",
                                       message: "Check back soon for new releases.")
                    } else {
                        LazyVGrid(columns: columns, alignment: .leading, spacing: ETGSpace.xl) {
                            ForEach(movies) { movie in
                                NavigationLink(value: Route.movie(movie)) { MoviePosterCard(movie: movie, width: nil) }
                                    .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, ETGSpace.gutter)
                        .padding(.vertical, ETGSpace.md)
                    }
                }
            }
        }
        .etgScreenBackground()
        .navigationTitle("Movies")
        .refreshable { await reload() }
        .task(id: container.city.scope) {
            if model == nil { model = MoviesViewModel(catalog: container.catalog) }
            await reload()
        }
    }

    private func reload() async {
        guard let scope = container.city.scope else { return }
        await model?.load(scope)
    }
}

// MARK: - Movie detail and showtimes

extension MovieSummary {
    init(_ movie: Movie) {
        self.init(id: movie.id, title: movie.title, slug: movie.slug, posterUrl: movie.posterUrl,
                  certificate: movie.certificate, language: movie.language, genres: movie.genres,
                  runtimeMinutes: movie.runtimeMinutes)
    }
}

/// A movie opened from a shared link: loads it by slug, then shows the usual detail screen.
struct MovieLinkView: View {
    let slug: String
    @Environment(AppContainer.self) private var container
    @State private var state: Loadable<MovieSummary> = .idle

    var body: some View {
        LoadableView(state: state, retry: { Task { await load() } }) { movie in
            MovieDetailView(movie: movie)
        }
        .task { if state.value == nil { await load() } }
    }

    private func load() async {
        state = .loading
        do {
            state = .loaded(MovieSummary(try await container.catalog.movieShows(slug: slug).movie))
        } catch {
            state = .failed(error.userMessage)
        }
    }
}

@MainActor
@Observable
final class MovieDetailViewModel {
    let summary: MovieSummary
    private(set) var state: Loadable<MovieShows> = .idle
    private let catalog: any CatalogRepository

    init(summary: MovieSummary, catalog: any CatalogRepository) {
        self.summary = summary
        self.catalog = catalog
    }

    private var loadedScope: MarketScope?

    /// Screenings in the customer's city, or their market when no city is chosen (as the
    /// website does): never another country's screenings in another currency.
    func load(_ scope: MarketScope) async {
        if scope != loadedScope { state = .loading; loadedScope = scope }
        if state.value == nil { state = .loading }
        do {
            let shows = try await catalog.movieShows(slug: summary.slug, scope: scope)
            guard scope == loadedScope else { return }
            state = .loaded(shows)
        } catch {
            guard scope == loadedScope else { return }
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// Shows grouped by their calendar day in the cinema's zone (a 10:30 PM IST show is that
    /// day's last show even for a customer reading in another zone), in order.
    nonisolated static func days(_ shows: [MovieShow], deviceZone: TimeZone = .current) -> [(day: Date, shows: [MovieShow])] {
        Dictionary(grouping: shows) { show in
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = Formatters.venueZone(show.timeZone, deviceZone: deviceZone)
            return calendar.startOfDay(for: show.startsAt)
        }
        .map { (day: $0.key, shows: $0.value.sorted { $0.startsAt < $1.startsAt }) }
        .sorted { $0.day < $1.day }
    }
}

struct MovieDetailView: View {
    let movie: MovieSummary
    @Environment(AppContainer.self) private var container
    @State private var model: MovieDetailViewModel?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: ETGSpace.lg) {
                HStack(alignment: .top, spacing: ETGSpace.lg) {
                    ArtworkView(url: movie.posterUrl.flatMap(URL.init(string:)), title: movie.title, systemImage: "film")
                        .frame(width: 120, height: 180)
                        .clipShape(RoundedRectangle(cornerRadius: ETGRadius.control))
                    VStack(alignment: .leading, spacing: ETGSpace.sm) {
                        Text(movie.title).font(ETGFont.title).foregroundStyle(ETGColor.ink)
                        HStack {
                            if let certificate = movie.certificate { Pill(text: certificate) }
                            if let runtime = Formatters.runtime(movie.runtimeMinutes) {
                                Text(runtime).foregroundStyle(ETGColor.muted)
                            }
                        }
                        .font(ETGFont.subheadline)
                        if !movie.genres.isEmpty {
                            Text(movie.genres.joined(separator: " · ")).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                        }
                    }
                }
                .padding(.horizontal, ETGSpace.gutter)

                if container.city.needsCountry {
                    CountryPromptView()
                } else if let model {
                    LoadableView(state: model.state, retry: { Task { if let scope = container.city.scope { await model.load(scope) } } }) { shows in
                        showtimes(shows)
                    }
                }
            }
            .padding(.vertical, ETGSpace.md)
        }
        .etgScreenBackground()
        .navigationTitle(movie.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: container.city.scope) {
            if model == nil { model = MovieDetailViewModel(summary: movie, catalog: container.catalog) }
            guard let scope = container.city.scope else { return }
            await model?.load(scope)
        }
    }

    @ViewBuilder
    private func showtimes(_ data: MovieShows) -> some View {
        if let synopsis = data.movie.synopsis {
            Text(synopsis)
                .font(ETGFont.body)
                .foregroundStyle(ETGColor.inkSecondary)
                .padding(.horizontal, ETGSpace.gutter)
        }
        SectionHeader(title: "Showtimes")
        if data.shows.isEmpty {
            EmptyStateView(systemImage: "calendar.badge.clock", title: "No upcoming shows",
                           message: "Showtimes appear here when cinemas schedule them.")
        }
        ForEach(MovieDetailViewModel.days(data.shows), id: \.day) { group in
            VStack(alignment: .leading, spacing: ETGSpace.sm) {
                HStack(alignment: .firstTextBaseline) {
                    Text(Formatters.dayAndTime(group.day, timeZone: group.shows.first?.timeZone).day)
                        .font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                    Spacer()
                    if let note = Formatters.zoneNote(group.shows.first?.timeZone, at: group.day) {
                        Text(note).font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                }
                ForEach(group.shows) { show in
                    NavigationLink(value: Route.event(slug: show.eventSlug)) { ShowtimeRow(show: show) }
                        .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, ETGSpace.gutter)
        }
    }
}

struct ShowtimeRow: View {
    let show: MovieShow

    var body: some View {
        HStack(spacing: ETGSpace.md) {
            Text(Formatters.time(show.startsAt, timeZone: show.timeZone, namingZone: false))
                .font(ETGFont.headline.monospacedDigit())
                .foregroundStyle(ETGColor.ink)
                .frame(minWidth: 72, alignment: .leading)
            VStack(alignment: .leading, spacing: 2) {
                Text(show.cinema?.name ?? show.venue.name).font(ETGFont.subheadline.weight(.semibold))
                Text([show.screen?.name, show.format, show.language].compactMap { $0 }.joined(separator: " · "))
                    .font(ETGFont.caption)
                    .foregroundStyle(ETGColor.muted)
            }
            .foregroundStyle(ETGColor.ink)
            Spacer()
            if let price = PriceDisplay.listingText(minor: show.fromPriceMinor, currency: show.currency, mode: show.priceDisplayMode, includesFees: show.fromPriceIncludesFees, withheld: show.fromPriceWithheld) {
                Text(price).font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.inkSecondary)
            }
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(ETGColor.muted)
        }
        .padding(ETGSpace.md)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.rule))
        .accessibilityElement(children: .combine)
    }
}

#Preview("Movies") {
    NavigationStack { MoviesView() }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}
