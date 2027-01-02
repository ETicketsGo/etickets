import SwiftUI

/// Follow / Following, backed by the account (customer-web components/follow-button.tsx).
///
/// - Signed out, pressing it asks the person to sign in, and finishes the follow once they have.
/// - Following, pressing it asks before unfollowing: it never unfollows on one tap.
/// - Optimistic: the label changes at once and changes back, with the reason, if the server
///   refuses (a QA build only lets approved test accounts write; see `EngagementRepository`).
/// - Following never turns on email.
struct FollowButton: View {
    let organizationId: String
    let organizationName: String
    let source: FollowSource
    /// The organizer screen's full-width button; otherwise a compact bordered capsule.
    var prominent = false

    @Environment(AppContainer.self) private var container
    @State private var followAfterSignIn = false
    @State private var confirmingUnfollow = false
    @State private var problem: String?
    @State private var succeeded = 0

    private var signedIn: Bool { container.auth.user != nil }
    private var following: Bool { signedIn && container.follows.isFollowing(organizationId) == true }
    private var busy: Bool { container.follows.busy.contains(organizationId) }

    var body: some View {
        Group {
            if prominent {
                if following {
                    Button(action: tap) { label }.buttonStyle(.etgSecondary)
                } else {
                    Button(action: tap) { label }.buttonStyle(.etgPrimary)
                }
            } else {
                Button(action: tap) { label.font(ETGFont.subheadline.weight(.semibold)) }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .tint(ETGColor.ink)
            }
        }
        .disabled(busy || container.auth.state == .restoring)
        .accessibilityLabel(following ? "Following \(organizationName)" : "Follow \(organizationName)")
        .accessibilityHint(following ? "Asks before you stop following" : (signedIn ? "" : "Asks you to sign in first"))
        .accessibilityIdentifier("organizer.follow")
        .sensoryFeedback(.success, trigger: succeeded)
        .confirmationDialog("Unfollow \(organizationName)?", isPresented: $confirmingUnfollow, titleVisibility: .visible) {
            Button("Unfollow", role: .destructive) { Task { await set(false) } }
        } message: {
            Text("They'll leave your Following list, and any email you get from them stops.")
        }
        .alert("Couldn't save that", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
            Button("OK", role: .cancel) { problem = nil }
        } message: {
            Text(problem ?? "")
        }
        .task(id: container.auth.sessionKey) {
            if signedIn { await container.follows.refresh(organizationId) }
        }
        .onChange(of: container.auth.user?.id) { _, id in
            // Back from signing in: finish what they started, once.
            guard followAfterSignIn, id != nil else { return }
            followAfterSignIn = false
            Task {
                await container.follows.refresh(organizationId)
                if container.follows.isFollowing(organizationId) != true { await set(true) }
            }
        }
        .onChange(of: container.auth.isPresentingSignIn) { _, presenting in
            // Closed the sign-in sheet without signing in: forget the intent.
            if !presenting, container.auth.user == nil { followAfterSignIn = false }
        }
    }

    private var label: some View {
        Label(following ? "Following" : "Follow", systemImage: following ? "checkmark" : "plus")
            .contentTransition(.symbolEffect(.replace))
    }

    private func tap() {
        guard signedIn else {
            followAfterSignIn = true
            container.auth.isPresentingSignIn = true
            return
        }
        if following { confirmingUnfollow = true } else { Task { await set(true) } }
    }

    private func set(_ wanted: Bool) async {
        do {
            try await container.follows.set(organizationId, following: wanted, source: source)
            succeeded += 1
        } catch {
            problem = error.userMessage
        }
    }
}

/// The organizer's logo in a circle, or their initials when there is none or it can't load.
struct OrganizerLogo: View {
    let name: String
    let logoPath: String?
    var size: CGFloat = 44

    @Environment(AppContainer.self) private var container

    var body: some View {
        Text(ProfileFormat.initials(name))
            .font(ETGFont.text(size * 0.34, .semibold, relativeTo: .footnote))
            .foregroundStyle(ETGColor.onAction)
            .frame(width: size, height: size)
            .background(Circle().fill(ETGColor.action))
            .overlay {
                if let url = APIAsset.url(logoPath, base: container.configuration.apiBaseURL) {
                    AsyncImage(url: url) { phase in
                        if let image = phase.image { image.resizable().scaledToFill() }
                    }
                    .frame(width: size, height: size)
                    .clipShape(Circle())
                }
            }
            .overlay(Circle().strokeBorder(ETGColor.rule))
            .accessibilityHidden(true)
    }
}
