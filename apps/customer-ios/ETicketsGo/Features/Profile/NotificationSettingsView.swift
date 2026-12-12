import SwiftUI
import Observation

/// The "Text messages about my bookings" switch, as on the website's notification settings.
/// The switch always shows the server's answer: nothing is assumed, remembered or optimistic.
@MainActor
@Observable
final class SmsConsentViewModel {
    private(set) var state: Loadable<SmsConsentStatus> = .idle
    private(set) var isSaving = false
    private(set) var problem: String?

    private let service: any NotificationSettingsService

    init(service: any NotificationSettingsService) { self.service = service }

    func load() async {
        if state.value == nil { state = .loading }
        do {
            state = .loaded(try await service.smsConsent())
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }

    /// Records the decision and shows what the server then says. On failure the switch stays
    /// where the server last put it.
    func set(_ granted: Bool) async {
        guard let current = state.value, current.offered, !isSaving else { return }
        guard !granted || current.phoneVerified else { return }
        isSaving = true
        problem = nil
        defer { isSaving = false }
        do {
            state = .loaded(try await service.setSmsConsent(granted))
        } catch {
            problem = error.userMessage
        }
    }
}

struct NotificationSettingsView: View {
    @Environment(AppContainer.self) private var container
    @Environment(\.openURL) private var openURL
    @State private var sms: SmsConsentViewModel?

    var body: some View {
        List {
            pushSection(container.push)
            if let sms { smsSection(sms) }
            Section {
                if let url = URL(string: "https://\(container.configuration.webHost ?? "eticketsgo.com")/account/notification-settings") {
                    Link(destination: url) {
                        Label("Email and other preferences", systemImage: "envelope").foregroundStyle(ETGColor.ink)
                    }
                    .accessibilityHint("Opens in your browser")
                }
            } footer: {
                Text("Booking confirmations and tickets are always emailed to you.")
            }
        }
        .scrollContentBackground(.hidden)
        .etgScreenBackground()
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if sms == nil { sms = SmsConsentViewModel(service: container.notificationSettings) }
            await container.push.refresh()
            await sms?.load()
        }
    }

    // MARK: Push

    @ViewBuilder
    private func pushSection(_ push: PushRegistration) -> some View {
        Section {
            switch push.status {
            case .unavailableInBuild:
                row("Not available yet", "Push notifications aren't available in this version of the app. We'll keep emailing you about your bookings.")
            case .checking, .registering:
                HStack { ProgressView(); Text("Turning on…").foregroundStyle(ETGColor.muted) }
            case .serverNotReady:
                row("Not available yet", "Push notifications aren't switched on for ETicketsGo yet. We'll keep emailing you about your bookings.")
            case .off:
                Button("Turn on notifications") { Task { await push.enable() } }
                    .accessibilityIdentifier("notifications.enablePush")
            case .denied:
                row("Off in iOS Settings", "Notifications are turned off for ETicketsGo in iOS Settings.")
                Button("Open iOS Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
            case .on:
                row("On for this iPhone", nil)
                Button("Turn off on this iPhone", role: .destructive) { Task { await push.disable() } }
            case let .failed(message):
                row("Couldn't turn on", message)
                Button("Try again") { Task { await push.enable() } }
            }
        } header: {
            Text("Push notifications")
        }
    }

    private func row(_ title: String, _ detail: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(ETGFont.body).foregroundStyle(ETGColor.ink)
            if let detail { Text(detail).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted) }
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: SMS

    @ViewBuilder
    private func smsSection(_ model: SmsConsentViewModel) -> some View {
        switch model.state {
        case .idle, .loading:
            Section("Text messages about my bookings") { ProgressView().frame(maxWidth: .infinity) }
        case let .failed(message):
            Section("Text messages about my bookings") {
                Text(message).foregroundStyle(ETGColor.critical)
                Button("Try again") { Task { await model.load() } }
            }
        case let .loaded(status) where status.offered:
            Section {
                Toggle(isOn: Binding(get: { status.granted }, set: { value in Task { await model.set(value) } })) {
                    Text("SMS about my bookings").font(ETGFont.body).foregroundStyle(ETGColor.ink)
                }
                .disabled(model.isSaving || (!status.phoneVerified && !status.granted))
                .accessibilityIdentifier("notifications.smsConsent")
                Text(SmsConsent.disclosure)
                    .font(ETGFont.subheadline)
                    .foregroundStyle(ETGColor.muted)
                    .fixedSize(horizontal: false, vertical: true)
                SmsConsentLinks(webHost: container.configuration.webHost)
                if !status.phoneVerified {
                    Label("Verify your mobile number on the website first. Then you can turn this on.", systemImage: "phone")
                        .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                }
                if let problem = model.problem {
                    Text(problem).font(ETGFont.caption).foregroundStyle(ETGColor.critical)
                }
            } header: {
                Text("Text messages about my bookings")
            }
        case .loaded:
            // Not offered: the number is not one that needs this agreement (or there is none).
            EmptyView()
        }
    }
}
