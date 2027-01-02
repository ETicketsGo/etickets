import SwiftUI
import Observation

@MainActor
@Observable
final class FollowingViewModel {
    private(set) var state: Loadable<[FollowingList.Item]> = .idle
    private let repository: any EngagementRepository

    init(repository: any EngagementRepository) { self.repository = repository }

    func load() async {
        if state.value == nil { state = .loading }
        do {
            state = .loaded(try await repository.following().items)
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// Takes one off the list after the server agreed.
    func removed(_ organizationId: String) {
        if let items = state.value { state = .loaded(items.filter { $0.organization.id != organizationId }) }
    }

    /// "Since March 2025 · 3 live events" (storefront.following.since).
    nonisolated static func since(_ org: FollowingList.Item.Organization) -> String {
        let count = org.eventCount ?? 0
        let events = "\(count) live event\(count == 1 ? "" : "s")"
        guard let since = org.memberSince else { return events }
        return "Since \(since.formatted(.dateTime.month(.wide).year())) · \(events)"
    }
}

/// Account > Following (customer-web account/following): the organizers this account follows,
/// newest first. Swipe to unfollow; a row opens the organizer.
struct FollowingView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @State private var model: FollowingViewModel?
    @State private var problem: String?

    var body: some View {
        Group {
            if container.auth.user == nil {
                EmptyStateView(systemImage: "person.2", title: "Sign in to see who you follow",
                               message: "The organizers you follow are part of your ETicketsGo account.") {
                    Button("Sign in") { container.auth.isPresentingSignIn = true }
                        .buttonStyle(.etgPrimary)
                        .frame(maxWidth: 240)
                }
            } else if let model {
                LoadableView(state: model.state, retry: { Task { await model.load() } }) { items in
                    if items.isEmpty {
                        EmptyStateView(systemImage: "person.2", title: "You're not following anyone yet",
                                       message: "Follow organizers from their events to see them here.") {
                            Button { router.explore() } label: { Label("Browse events", systemImage: "safari") }
                                .buttonStyle(.etgPrimary)
                                .frame(maxWidth: 240)
                        }
                        .accessibilityIdentifier("following.empty")
                    } else {
                        list(items)
                    }
                }
            } else {
                LoadingStateView()
            }
        }
        .etgScreenBackground()
        .navigationTitle("Following")
        .alert("Couldn't save that", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) { problem = nil }
        } message: {
            Text(problem ?? "")
        }
        .task(id: container.auth.sessionKey) {
            guard container.auth.user != nil else { return }
            if model == nil { model = FollowingViewModel(repository: container.engagement) }
            await model?.load()
        }
    }

    private func list(_ items: [FollowingList.Item]) -> some View {
        List {
            Section {
                ForEach(items) { item in
                    let org = item.organization
                    NavigationLink(value: Route.organizer(id: org.id)) {
                        HStack(spacing: ETGSpace.md) {
                            OrganizerLogo(name: org.name, logoPath: org.logoUrl, size: 44)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(org.name).font(ETGFont.card).foregroundStyle(ETGColor.ink).lineLimit(2)
                                    if org.verified == true {
                                        Image(systemName: "checkmark.seal.fill")
                                            .font(.caption).foregroundStyle(ETGColor.success)
                                            .accessibilityLabel("Verified")
                                    }
                                }
                                Text(FollowingViewModel.since(org))
                                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                            }
                        }
                        .padding(.vertical, ETGSpace.xs)
                        .accessibilityElement(children: .combine)
                    }
                    .swipeActions {
                        Button(role: .destructive) { Task { await unfollow(org.id) } } label: {
                            Label("Unfollow", systemImage: "person.badge.minus")
                        }
                    }
                }
            } footer: {
                Text("Following never turns on email. Swipe left to unfollow.").font(ETGFont.caption)
            }
        }
        .scrollContentBackground(.hidden)
        .refreshable { await model?.load() }
        .accessibilityIdentifier("following.list")
    }

    private func unfollow(_ organizationId: String) async {
        do {
            try await container.follows.set(organizationId, following: false, source: .organizerPage)
            model?.removed(organizationId)
        } catch {
            problem = error.userMessage
        }
    }
}
