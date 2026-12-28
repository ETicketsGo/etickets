import SwiftUI
import Observation

enum ProfileFormat {
    static func initials(_ name: String) -> String {
        let letters = name.split(separator: " ").prefix(2).compactMap(\.first)
        return letters.isEmpty ? "?" : String(letters).uppercased()
    }
}

struct ProfileView: View {
    @Environment(AppContainer.self) private var container
    @State private var confirmingSignOut = false
    @State private var deletingAccount = false
    @State private var editingProfile = false

    var body: some View {
        ScrollViewReader { proxy in
        List {
            Section {
                switch container.auth.state {
                case .restoring:
                    ProgressView().frame(maxWidth: .infinity)
                case .signedOut:
                    VStack(alignment: .leading, spacing: ETGSpace.md) {
                        Text("You're browsing as a guest").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                        if container.auth.sessionExpired {
                            Text(container.auth.sessionEndNotice ?? "Your session ended. Please sign in again.")
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.critical)
                        }
                        Button("Sign in or create account") { container.auth.isPresentingSignIn = true }
                            .buttonStyle(.etgPrimary)
                    }
                    .padding(.vertical, ETGSpace.xs)
                case let .signedIn(user):
                    identity(user)
                }
            }
            .id(Self.topID)

            // Saved events are kept on this phone, so a guest has them too (as on the website);
            // follows are the account's.
            if container.features.savedEvents || container.auth.user != nil {
                Section("Your lists") {
                    if container.features.savedEvents {
                        NavigationLink(value: Route.savedEvents) {
                            LabeledContent {
                                if !container.saved.ids.isEmpty { Text("\(container.saved.ids.count)") }
                            } label: {
                                Label("Saved events", systemImage: "heart").foregroundStyle(ETGColor.ink)
                            }
                        }
                        .accessibilityIdentifier("profile.saved")
                    }
                    if container.auth.user != nil {
                        NavigationLink(value: Route.following) {
                            Label("Following", systemImage: "person.2").foregroundStyle(ETGColor.ink)
                        }
                        .accessibilityIdentifier("profile.following")
                    }
                }
            }

            // Only what works: no "coming soon" rows (App Review 2.1), and nothing account-only
            // for a guest.
            if container.auth.user != nil {
                Section("Account") {
                    Button { editingProfile = true } label: {
                        Label("Edit profile", systemImage: "person").foregroundStyle(ETGColor.ink)
                    }
                    .accessibilityIdentifier("profile.edit")
                    // Texts about bookings (US/Canada numbers) are real; push says plainly
                    // whether this build and server have it.
                    NavigationLink(value: Route.notifications) {
                        Label("Notifications", systemImage: "bell").foregroundStyle(ETGColor.ink)
                    }
                    .accessibilityIdentifier("profile.notifications")
                    NavigationLink(value: Route.bookings) {
                        Label("Booking history", systemImage: "doc.text").foregroundStyle(ETGColor.ink)
                    }
                }
            }

            Section("Support") {
                webLink("Help and support", "questionmark.circle", path: "help")
                webLink("Contact us", "envelope", path: "contact")
                webLink("Privacy policy", "lock.shield", path: "privacy")
                webLink("Terms of service", "doc.plaintext", path: "terms")
                webLink("Refund policy", "arrow.uturn.backward.circle", path: "refunds")
            }

            Section {
                // Diagnostics for QA and MOCK builds only; customers see the version.
                if container.configuration.environment != .prod {
                    LabeledContent("Environment", value: container.configuration.environment.displayName)
                    LabeledContent("Server", value: container.configuration.apiBaseURL?.host() ?? "Bundled sample data")
                    LabeledContent("Writes", value: container.configuration.permits(.post) ? "Allowed" : "Blocked")
                }
                LabeledContent("Version", value: Self.version)
            } header: {
                Text("About")
            } footer: {
                if container.configuration.environment != .prod {
                    Text("Business rules — prices, availability, ticket validity — are always decided by the ETicketsGo server.")
                }
            }

            if container.auth.user != nil {
                Section {
                    Button("Sign out", role: .destructive) { confirmingSignOut = true }
                        .frame(maxWidth: .infinity)
                }
                Section {
                    Button("Delete account", role: .destructive) { deletingAccount = true }
                        .frame(maxWidth: .infinity)
                        .accessibilityIdentifier("profile.deleteAccount")
                        .accessibilityHint("Explains what happens before anything is deleted")
                } footer: {
                    Text("Permanently deletes your account. You'll see what happens before you confirm.")
                }
            }
        }
        .sheet(isPresented: $deletingAccount) { DeleteAccountView() }
        .sheet(isPresented: $editingProfile) { EditProfileView() }
        .confirmationDialog("Sign out of ETicketsGo?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) { Task { await container.auth.logout() } }
        } message: {
            Text("Your tickets stay in your account. You'll need to sign in again to see them.")
        }
        .scrollContentBackground(.hidden)
        .font(ETGFont.body)
        .etgScreenBackground()
        .navigationTitle("Account")
        // Signing in or out swaps the top row (the sign-in prompt / the account). On a small
        // screen the list may be scrolled past it: bring it into view.
        .onChange(of: container.auth.user?.id) { proxy.scrollTo(Self.topID, anchor: .top) }
        }
    }

    private static let topID = "profile.top"

    private func identity(_ user: AuthenticatedUser) -> some View {
        HStack(spacing: ETGSpace.md) {
            Text(ProfileFormat.initials(user.fullName))
                .font(ETGFont.text(16, .bold, relativeTo: .headline))
                .foregroundStyle(ETGColor.onAction)
                .frame(width: 52, height: 52)
                .background(ETGColor.action, in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(user.fullName).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                Text(user.email ?? "Signed in with your phone number").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            }
        }
        .padding(.vertical, ETGSpace.xs)
        .accessibilityElement(children: .combine)
    }

    /// The website's own page; the MOCK build has no web host and links to production.
    @ViewBuilder
    private func webLink(_ title: String, _ symbol: String, path: String) -> some View {
        if let url = URL(string: "https://\(container.configuration.webHost ?? "eticketsgo.com")/\(path)") {
            Link(destination: url) {
                Label(title, systemImage: symbol).foregroundStyle(ETGColor.ink)
            }
            .accessibilityHint("Opens in your browser")
        }
    }

    private static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }
}

/// Name and country of residence (PATCH /users/me), as on the website's account page. The email
/// is shown, not edited; a phone-only account has none.
struct EditProfileView: View {
    @Environment(AppContainer.self) private var container
    @Environment(\.dismiss) private var dismiss
    @State private var loaded: Loadable<UserProfile> = .idle
    @State private var name = ""
    @State private var country: String?
    @State private var saving = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            LoadableView(state: loaded, retry: { Task { await load() } }) { profile in
                Form {
                    Section {
                        TextField("Full name", text: $name)
                            .textContentType(.name)
                            .accessibilityIdentifier("editProfile.name")
                        LabeledContent("Email", value: profile.email ?? "None (signed in with phone)")
                    } footer: {
                        if validFullName(name) == nil { Text("Use 2 to 120 characters.") }
                    }
                    Section {
                        Picker("Country you live in", selection: $country) {
                            Text("Not set").tag(String?.none)
                            ForEach(ResidenceCountry.all, id: \.code) { Text($0.name).tag(String?.some($0.code)) }
                        }
                        .accessibilityIdentifier("editProfile.country")
                    } footer: {
                        Text("Optional. Only you choose this; it is never worked out from your phone or location.")
                    }
                    if let problem {
                        Section { Text(problem).foregroundStyle(ETGColor.critical) }
                    }
                }
                .disabled(saving)
            }
            .navigationTitle("Edit profile")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(!canSave)
                        .accessibilityIdentifier("editProfile.save")
                }
            }
            .interactiveDismissDisabled(saving)
        }
        .task { if loaded.value == nil { await load() } }
    }

    private var canSave: Bool {
        guard let profile = loaded.value, !saving, let valid = validFullName(name) else { return false }
        return valid != profile.fullName || country != profile.countryOfResidence
    }

    private func load() async {
        loaded = .loading
        do {
            let profile = try await container.auth.profile()
            name = profile.fullName
            country = profile.countryOfResidence
            loaded = .loaded(profile)
        } catch {
            loaded = .failed(error.userMessage)
        }
    }

    private func save() async {
        guard let valid = validFullName(name) else { return }
        saving = true
        problem = nil
        defer { saving = false }
        do {
            try await container.auth.updateProfile(fullName: valid, countryOfResidence: country)
            dismiss()
        } catch {
            problem = error.userMessage
        }
    }
}

/// Typed confirmation, as on Android: deletion is irreversible and has no undo on the server.
struct DeleteAccountView: View {
    static let confirmationWord = "DELETE"

    /// What DELETE /users/me does (apps/api/src/users/account-deletion.service.ts), in the same
    /// words as Android's delete screen. No password is asked for, so a phone-only account can
    /// delete itself the same way.
    static let consequences: [(title: String, detail: String)] = [
        ("You're signed out everywhere, immediately",
         "Every device loses access the moment the account is deleted."),
        ("Tickets you already bought stay valid",
         "Deleting your account doesn't cancel or refund them. They'll no longer be listed in this app, so keep your confirmation email. It's what gets you in."),
        ("Saved tickets are removed from this phone",
         "Anything kept for offline use is deleted along with your session."),
        ("Purchase records are kept, without your name on them",
         "We're required to keep the financial record of a sale for tax and dispute purposes. Your name and email are removed from those records."),
    ]

    @Environment(AppContainer.self) private var container
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""
    @State private var working = false
    @State private var problem: String?

    var confirmed: Bool { typed.trimmingCharacters(in: .whitespaces) == Self.confirmationWord }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Label("This is permanent. Your account can't be restored once it's deleted.", systemImage: "exclamationmark.triangle")
                        .font(ETGFont.body.weight(.semibold)).foregroundStyle(ETGColor.critical)
                }
                Section("What happens") {
                    ForEach(Self.consequences, id: \.title) { item in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                            Text(item.detail).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
                Section {
                    Text(container.auth.user?.email.map { "Deleting the account for \($0)." }
                         ?? "Deleting the account you signed in to with your phone number.")
                        .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                }
                Section {
                    TextField("Type \(Self.confirmationWord) to confirm", text: $typed)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("deleteAccount.confirmation")
                } footer: {
                    if let problem {
                        Text(problem).foregroundStyle(ETGColor.critical)
                    }
                }
                Section {
                    Button(role: .destructive) {
                        Task { await delete() }
                    } label: {
                        if working { ProgressView().frame(maxWidth: .infinity) } else {
                            Text("Delete my account").frame(maxWidth: .infinity)
                        }
                    }
                    .disabled(!confirmed || working)
                    .accessibilityIdentifier("deleteAccount.submit")
                }
            }
            .navigationTitle("Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(working) }
            }
            .interactiveDismissDisabled(working)
        }
    }

    private func delete() async {
        working = true
        defer { working = false }
        switch await container.auth.deleteAccount(pendingCheckout: container.pendingCheckout) {
        case .deleted: dismiss()
        case let .blocked(message), let .failed(message): problem = message
        }
    }
}

#Preview {
    NavigationStack { ProfileView() }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}
