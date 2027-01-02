import SwiftUI
import Observation

@MainActor
@Observable
final class OrganizerViewModel {
    let organizationId: String
    private(set) var state: Loadable<OrganizerProfile> = .idle
    private let repository: any EngagementRepository

    init(organizationId: String, repository: any EngagementRepository) {
        self.organizationId = organizationId
        self.repository = repository
    }

    func load() async {
        if state.value == nil { state = .loading }
        do {
            state = .loaded(try await repository.organizer(id: organizationId))
        } catch let error as APIError {
            if case .server(404, _, _, _) = error {
                // Not approved, suspended or never existed: the API doesn't say which.
                state = .failed("This organizer's page isn't available.")
            } else if state.value == nil {
                state = .failed(error.userMessage)
            }
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// "Organizer since March 2025 · 3 live events", as the website's profile header.
    nonisolated static func since(_ org: OrganizerProfile) -> String {
        var parts: [String] = []
        if let since = org.memberSince {
            parts.append("Organizer since \(since.formatted(.dateTime.month(.wide).year()))")
        }
        let count = org.eventCount ?? org.events.count
        parts.append("\(count) live event\(count == 1 ? "" : "s")")
        return parts.joined(separator: " · ")
    }
}

/// An organizer's public profile (customer-web organizers/[id]): logo, name, verified badge,
/// Follow, what they say about themselves, their links, and their events.
struct OrganizerView: View {
    let organizationId: String
    @Environment(AppContainer.self) private var container
    @State private var model: OrganizerViewModel?

    var body: some View {
        Group {
            if let model {
                LoadableView(state: model.state, retry: { Task { await model.load() } }) { org in
                    content(org)
                }
            } else {
                LoadingStateView()
            }
        }
        .etgScreenBackground()
        .navigationTitle(model?.state.value?.name ?? "Organizer")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if model == nil { model = OrganizerViewModel(organizationId: organizationId, repository: container.engagement) }
            if model?.state.value == nil { await model?.load() }
        }
    }

    private func content(_ org: OrganizerProfile) -> some View {
        List {
            Section {
                header(org)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: ETGSpace.md, leading: ETGSpace.gutter, bottom: ETGSpace.md, trailing: ETGSpace.gutter))
            }

            if let about = org.description?.trimmingCharacters(in: .whitespacesAndNewlines), !about.isEmpty {
                Section("About") {
                    Text(about).font(ETGFont.body).foregroundStyle(ETGColor.inkSecondary)
                        .accessibilityIdentifier("organizer.about")
                }
            }

            if !org.links.isEmpty || org.contactEmail?.isEmpty == false || org.contactPhone?.isEmpty == false {
                Section("Links") {
                    ForEach(org.links, id: \.label) { link in
                        Link(destination: link.url) {
                            LabeledContent {
                                Image(systemName: "arrow.up.right").foregroundStyle(ETGColor.muted)
                            } label: {
                                Label(link.label, systemImage: Self.symbol(for: link.label)).foregroundStyle(ETGColor.ink)
                            }
                        }
                        .accessibilityHint("Opens in your browser")
                    }
                    if let email = org.contactEmail, !email.isEmpty, let url = URL(string: "mailto:\(email)") {
                        Link(destination: url) { Label(email, systemImage: "envelope").foregroundStyle(ETGColor.ink) }
                    }
                    if let phone = org.contactPhone, !phone.isEmpty,
                       let url = URL(string: "tel:\(phone.filter { $0.isNumber || $0 == "+" })") {
                        Link(destination: url) { Label(phone, systemImage: "phone").foregroundStyle(ETGColor.ink) }
                    }
                }
            }

            Section {
                if org.events.isEmpty {
                    Text("No live events right now. Follow them to keep them in your account.")
                        .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                }
                ForEach(org.events) { event in
                    NavigationLink(value: Route.event(slug: event.slug)) {
                        EventRow(event: event, imageBase: container.configuration.apiBaseURL)
                    }
                    .saveEventMenu(event.id)
                }
            } header: {
                Text("Events by \(org.name)")
            }
        }
        .scrollContentBackground(.hidden)
        .refreshable { await model?.load() }
    }

    private func header(_ org: OrganizerProfile) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            HStack(alignment: .center, spacing: ETGSpace.md) {
                OrganizerLogo(name: org.name, logoPath: org.logoUrl, size: 64)
                VStack(alignment: .leading, spacing: 4) {
                    Text(org.name)
                        .font(ETGFont.title)
                        .foregroundStyle(ETGColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    if org.verified == true { VerifiedOrganizerBadge() }
                }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(OrganizerViewModel.since(org))
                if let followers = org.followerCount {
                    Text("\(followers) follower\(followers == 1 ? "" : "s")")
                }
            }
            .font(ETGFont.caption)
            .foregroundStyle(ETGColor.inkSecondary)
            .accessibilityElement(children: .combine)
            FollowButton(organizationId: org.id, organizationName: org.name, source: .organizerPage, prominent: true)
        }
    }

    static func symbol(for label: String) -> String {
        switch label {
        case "Instagram": "camera"
        case "Facebook", "X": "person.2"
        default: "safari"
        }
    }
}

#Preview {
    NavigationStack { OrganizerView(organizationId: "org-evt-jazz") }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}
