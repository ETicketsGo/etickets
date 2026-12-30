import SwiftUI

/// Country, then city. The country switch shows one market's cities at a time
/// (GET /public/location/cities?country=), so Indian and US cities are never listed together,
/// and the customer can switch country wherever they are. Picking a city or "All cities in
/// <country>" scopes Home, Explore and Movies.
struct CityPickerView: View {
    @Environment(AppContainer.self) private var container
    @Environment(\.dismiss) private var dismiss
    @State private var shown: Market = .fallback
    @State private var cities: [Market: Loadable<[City]>] = [:]

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Picker("Country", selection: $shown) {
                        ForEach(Market.allCases) { market in Text(market.name).tag(market) }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("city.country")
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: ETGSpace.sm, leading: 0, bottom: ETGSpace.sm, trailing: 0))
                }
                Section {
                    Button { container.city.chooseAll(in: shown) } label: {
                        row("All cities in \(shown.name)", detail: nil,
                            selected: container.city.selected == nil && container.city.market == shown)
                    }
                    .accessibilityIdentifier("city.all")
                    LoadableView(state: cities[shown] ?? .loading, retry: { Task { await load(shown) } }) { list in
                        if list.isEmpty {
                            Text("No city in \(shown.name) has events on sale yet.")
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                        }
                        ForEach(list) { city in
                            Button { container.city.choose(city) } label: {
                                row(city.city, detail: Self.detail(city),
                                    selected: container.city.selected?.id == city.id)
                            }
                        }
                    }
                    .listRowBackground(Color.clear)
                }
            }
            .listSectionSpacing(.compact)
            .contentMargins(.top, ETGSpace.sm, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .etgScreenBackground()
            .navigationTitle("Choose a city")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .onAppear { shown = container.city.market ?? .fallback }
            .task(id: shown) { if cities[shown]?.value == nil { await load(shown) } }
        }
    }

    private func load(_ market: Market) async {
        cities[market] = .loading
        do {
            // The server filters by country; keep only that market's rows in case an older
            // server ignores the filter.
            let list = try await container.booking.cities(in: market).filter { $0.market == market }
            cities[market] = .loaded(list)
        } catch {
            cities[market] = .failed(error.userMessage)
        }
    }

    /// "3 events"; nothing for a city with none listed.
    static func detail(_ city: City) -> String? {
        guard let count = city.eventCount, count > 0 else { return nil }
        return count == 1 ? "1 event" : "\(count) events"
    }

    private func row(_ title: String, detail: String?, selected: Bool) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                if let detail { Text(detail).font(ETGFont.caption).foregroundStyle(ETGColor.muted) }
            }
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(ETGColor.goldText) }
        }
        .contentShape(Rectangle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
