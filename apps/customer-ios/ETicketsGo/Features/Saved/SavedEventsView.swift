import SwiftUI
import Observation

@MainActor
@Observable
final class SavedEventsViewModel {
    struct Result: Sendable {
        let events: [EventSummary]
        let noLongerOnSale: Int
    }

    private(set) var state: Loadable<Result> = .idle
    private let catalog: any CatalogRepository

    init(catalog: any CatalogRepository) { self.catalog = catalog }

    func load(ids: [String]) async {
        if state.value == nil { state = .loading }
        do {
            let (events, gone) = try await SavedEventsStore.resolve(ids: ids, using: catalog)
            state = .loaded(Result(events: events, noLongerOnSale: gone))
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// The website's note under the list (account/saved/page.tsx).
    nonisolated static func goneNote(_ count: Int) -> String? {
        switch count {
        case ..<1: nil
        case 1: "1 saved event is no longer on sale, so it is not shown."
        default: "\(count) saved events are no longer on sale, so they are not shown."
        }
    }
}

/// Account > Saved events (customer-web account/saved): what was hearted, as it is now. Not
/// narrowed to the chosen city - a saved show in a city somebody is travelling to stays.
struct SavedEventsView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @State private var model: SavedEventsViewModel?

    var body: some View {
        Group {
            if let model {
                LoadableView(state: model.state, retry: { Task { await model.load(ids: container.saved.ids) } }) { result in
                    // Removing one here takes it off at once, without asking the server again.
                    let shown = result.events.filter { container.saved.isSaved($0.id) }
                    if shown.isEmpty {
                        empty(gone: result.noLongerOnSale)
                    } else {
                        list(shown, gone: result.noLongerOnSale)
                    }
                }
            } else {
                LoadingStateView()
            }
        }
        .etgScreenBackground()
        .navigationTitle("Saved")
        .task {
            if model == nil { model = SavedEventsViewModel(catalog: container.catalog) }
            await model?.load(ids: container.saved.ids)
        }
    }

    private func list(_ events: [EventSummary], gone: Int) -> some View {
        List {
            Section {
                ForEach(events) { event in
                    NavigationLink(value: Route.event(slug: event.slug)) {
                        EventRow(event: event, imageBase: container.configuration.apiBaseURL)
                    }
                    .swipeActions {
                        Button(role: .destructive) { container.saved.remove(event.id) } label: {
                            Label("Remove", systemImage: "heart.slash")
                        }
                    }
                    .saveEventMenu(event.id)
                    .listRowBackground(Color.clear)
                }
                // A plain list's footer gets its own white band; a clear row sits on the canvas.
                VStack(alignment: .leading, spacing: ETGSpace.xs) {
                    if let note = SavedEventsViewModel.goneNote(gone) { Text(note) }
                    Text("Saved on this iPhone. Swipe left to remove one.")
                }
                .font(ETGFont.caption)
                .foregroundStyle(ETGColor.muted)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .refreshable { await model?.load(ids: container.saved.ids) }
        .accessibilityIdentifier("saved.list")
    }

    private func empty(gone: Int) -> some View {
        EmptyStateView(
            systemImage: "heart",
            title: gone > 0 ? "None of your saved events are on sale" : "No saved events yet",
            message: "Tap the heart on any event to save it here."
        ) {
            Button {
                router.explore()
            } label: {
                Label("Browse events", systemImage: "safari")
            }
            .buttonStyle(.etgPrimary)
            .frame(maxWidth: 240)
        }
        .accessibilityIdentifier("saved.empty")
    }
}
