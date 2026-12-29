import SwiftUI

/// An event or movie picture in a fixed-shape box. With no picture, the website's fallback
/// (DESIGN-SYSTEM.md §6, `EventArtwork`): the title set in the display face on the stage tone,
/// the category as an eyebrow and a short gold rule. Never a letter on a colour square.
struct ArtworkView: View {
    let url: URL?
    let title: String
    var systemImage = "sparkles"
    var category: String? = nil
    /// Small boxes (list thumbnails) show only the rule, not the title.
    var compact = false

    var body: some View {
        // The placeholder sets the box; the photo is laid over it, so a picture's own size can
        // never widen the layout (scaledToFill would otherwise push the page off screen).
        placeholder
            .overlay {
                if let url {
                    AsyncImage(url: url, transaction: Transaction(animation: .easeOut(duration: 0.2))) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFill()
                        }
                    }
                }
            }
            .clipped()
            .accessibilityHidden(true)
    }

    /// The title is printed beside every artwork already (card, row, page header), so the
    /// fallback carries only the category and the gold rule — the title is never shown twice.
    /// `showsTitle` is for the rare box with no title next to it.
    var showsTitle = false

    private var placeholder: some View {
        ZStack(alignment: .bottomLeading) {
            ETGStage.canvas.frame(maxWidth: .infinity, maxHeight: .infinity)
            if compact {
                Capsule().fill(ETGColor.gold).frame(width: 18, height: 3)
                    .padding(ETGSpace.md)
            } else {
                VStack(alignment: .leading, spacing: ETGSpace.sm) {
                    if let category, !category.isEmpty {
                        Eyebrow(text: Formatters.category(category), onStage: true)
                    }
                    if showsTitle {
                        Text(title)
                            .font(ETGFont.featured)
                            .foregroundStyle(ETGStage.ink)
                            .lineLimit(3)
                            .minimumScaleFactor(0.7)
                    }
                    Capsule().fill(ETGColor.gold).frame(width: 28, height: 3)
                }
                .padding(ETGSpace.lg)
            }
        }
    }
}

enum CategorySymbol {
    static func name(for category: String) -> String {
        switch category.lowercased() {
        case let c where c.contains("music") || c.contains("concert"): "music.note"
        case let c where c.contains("comedy"): "theatermasks"
        case let c where c.contains("theatre") || c.contains("theater"): "theatermask.and.paintbrush"
        case let c where c.contains("sport"): "sportscourt"
        case let c where c.contains("food"): "fork.knife"
        case let c where c.contains("workshop") || c.contains("art"): "paintpalette"
        case let c where c.contains("movie") || c.contains("cinema") || c.contains("film"): "film"
        default: "sparkles"
        }
    }
}

/// The storefront card (DESIGN-SYSTEM.md §4): picture 4:3 on top, then eyebrow (category) and
/// any content label, the title, one meta line (date, venue) and "From" + price. No border: the
/// photo is the edge. `featured` is the larger first card of a section.
struct EventCard: View {
    let event: EventSummary
    var imageBase: URL?
    var width: CGFloat? = 280
    var featured = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let url = event.imageURL(for: .card, base: imageBase)
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            ArtworkView(
                url: url,
                title: event.title,
                category: event.category)
                // A full-width featured card with no picture keeps a slim band, not a 4:3 dark
                // box the height of a small phone's screen. Row cards keep 4:3 so a row lines up.
                .aspectRatio(featured && url == nil ? 3 : 4 / 3, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: ETGRadius.card))
                .padding(.bottom, ETGSpace.xs)
            HStack(spacing: ETGSpace.sm) {
                Eyebrow(text: Formatters.category(event.category))
                ContentLabelBadge(label: event.contentLabel)
            }
            Text(event.title)
                .font(featured ? ETGFont.featured : ETGFont.card)
                .foregroundStyle(ETGColor.ink)
                .lineLimit(typeSize.isAccessibilitySize ? 4 : (featured ? 3 : 2))
            Text(EventCard.meta(event))
                .font(ETGFont.caption)
                .foregroundStyle(ETGColor.inkSecondary)
                .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
            if InAppPurchasePolicy.showsPrice(event) {
                FromPrice(event: event)
            }
        }
        .frame(width: width, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens event details")
    }

    /// "Sun 14 Mar, 9:00 am · Boise Riverside Green, Boise" (venue's zone), or "Online".
    static func meta(_ event: EventSummary) -> String {
        let place = event.isOnline ? "Online" : "\(event.venue.name), \(event.venue.city)"
        guard let date = event.nextSessionAt else { return place }
        return "\(Formatters.eventDate(date, timeZone: event.venue.timezone)) · \(place)"
    }
}

/// "From $15.00": the word quiet, the amount semibold and tabular. In an all-in market (#785) the
/// amount carries "incl. fees", or the card says "See prices" when there is no honest all-in figure
/// (PriceDisplay). Nothing at all when the API sent no price.
struct FromPrice: View {
    let listing: PriceDisplay.Listing
    let currency: String
    var onStage = false

    init(listing: PriceDisplay.Listing, currency: String, onStage: Bool = false) {
        self.listing = listing
        self.currency = currency
        self.onStage = onStage
    }

    /// A known amount (the event screen's cheapest ticket); `includesFees` adds "incl. fees".
    init(minor: Int, currency: String, includesFees: Bool = false, onStage: Bool = false) {
        self.init(listing: minor == 0 ? .free : .from(minor: minor, includesFees: includesFees),
                  currency: currency, onStage: onStage)
    }

    /// A listing card's "From" figure, as the API decided it.
    init(event: EventSummary, onStage: Bool = false) {
        self.init(listing: PriceDisplay.listing(minor: event.fromPriceMinor, mode: event.priceDisplayMode,
                                                includesFees: event.fromPriceIncludesFees,
                                                withheld: event.fromPriceWithheld),
                  currency: event.currency, onStage: onStage)
    }

    private var ink: Color { onStage ? ETGStage.ink : ETGColor.ink }
    private var muted: Color { onStage ? ETGStage.muted : ETGColor.muted }

    var body: some View {
        switch listing {
        case .none:
            EmptyView()
        case .free:
            Text("Free").font(ETGFont.price).foregroundStyle(ink)
        case .seePrices:
            Text("See prices").font(ETGFont.caption.weight(.semibold)).foregroundStyle(muted)
        case let .from(minor, includesFees):
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text("From").font(ETGFont.caption).foregroundStyle(muted)
                Text(Formatters.money(minor: minor, currency: currency))
                    .font(ETGFont.price)
                    .foregroundStyle(ink)
                if includesFees {
                    Text("incl. fees").font(ETGFont.caption).foregroundStyle(muted)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

/// A list row (search results, "coming up"): 4:3 thumbnail on the left, then eyebrow, title,
/// meta and price, as the website's phone list.
struct EventRow: View {
    let event: EventSummary
    var imageBase: URL?

    var body: some View {
        AdaptiveStack(spacing: ETGSpace.md) {
            ArtworkView(
                url: event.imageURL(for: .card, base: imageBase),
                title: event.title,
                category: event.category,
                compact: true)
                .frame(width: 112, height: 84)
                .clipShape(RoundedRectangle(cornerRadius: ETGRadius.control))
                .frame(maxHeight: .infinity, alignment: .top)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: ETGSpace.sm) {
                    Eyebrow(text: Formatters.category(event.category))
                    ContentLabelBadge(label: event.contentLabel)
                }
                Text(event.title).font(ETGFont.card).foregroundStyle(ETGColor.ink).lineLimit(2)
                Text(EventCard.meta(event)).font(ETGFont.caption).foregroundStyle(ETGColor.inkSecondary).lineLimit(3)
                if InAppPurchasePolicy.showsPrice(event) {
                    FromPrice(event: event).padding(.top, 2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, ETGSpace.md)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// Poster card for movies (2:3).
struct MoviePosterCard: View {
    let movie: MovieSummary
    var width: CGFloat? = 150

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            ArtworkView(url: movie.posterUrl.flatMap(URL.init(string:)), title: movie.title, category: movie.language)
                .aspectRatio(2 / 3, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: ETGRadius.control))
            Text(movie.title).font(ETGFont.card).foregroundStyle(ETGColor.ink).lineLimit(2)
            HStack(spacing: ETGSpace.sm) {
                if let certificate = movie.certificate { Pill(text: certificate) }
                if let language = movie.language {
                    Text(language).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted).lineLimit(1)
                }
            }
        }
        .frame(width: width, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

#Preview("Cards") {
    let feed = try! FixtureStore().load("discovery", as: DiscoveryFeed.self)
    return ScrollView {
        VStack(alignment: .leading, spacing: ETGSpace.xl) {
            EventCard(event: feed.trendingEvents[0])
            EventRow(event: feed.trendingEvents[1])
            MoviePosterCard(movie: feed.nowShowing[0])
        }
        .padding()
    }
    .background(ETGColor.canvas)
}
