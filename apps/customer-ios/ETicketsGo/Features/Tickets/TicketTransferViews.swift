import SwiftUI
import UIKit
import Observation

// MARK: - Sending a ticket (the holder)

/// "Send to someone": the website's assign-attendee dialog (invite by email, assign directly)
/// and its share dialog's "Transfer ownership", as one native sheet. What is offered follows the
/// website's rules (`TicketTransferRules`); what happens is the server's.
@MainActor
@Observable
final class SendTicketModel: Identifiable {
    enum Mode: String, CaseIterable, Identifiable {
        case invite, assign, transfer
        var id: String { rawValue }
        var title: String {
            switch self {
            case .invite: "Invite"
            case .assign: "Assign"
            case .transfer: "Transfer"
            }
        }
        var action: String {
            switch self {
            case .invite: "Send"
            case .assign: "Assign"
            case .transfer: "Create"
            }
        }
    }

    enum Outcome: Equatable {
        /// The server emailed a claim link; the owner may share it too.
        case invited(email: String, link: URL?)
        case transferLink(ShareCreated)
    }

    let ticket: Ticket
    /// The ways this ticket can be sent today. Empty when it can't be sent at all.
    let modes: [Mode]
    var mode: Mode
    var email = ""
    var name = ""
    var phone = ""
    var expiry: ShareExpiry = .day
    private(set) var isSending = false
    private(set) var error: String?
    private(set) var outcome: Outcome?
    private(set) var links: Loadable<[ShareActivityRow]> = .idle
    private(set) var revoking: String?
    private let repository: any TicketTransferRepository
    private let webHost: String?

    init(ticket: Ticket, repository: any TicketTransferRepository, webHost: String?, now: Date = .now) {
        self.ticket = ticket
        self.repository = repository
        self.webHost = webHost
        let modes = (TicketTransferRules.canAssign(ticket) ? [Mode.invite, .assign] : [])
            + (TicketTransferRules.canTransfer(ticket, now: now) ? [Mode.transfer] : [])
        self.modes = modes
        mode = modes.first ?? .invite
    }

    var canSubmit: Bool {
        guard !isSending, modes.contains(mode) else { return false }
        switch mode {
        case .invite:
            return TicketTransferRules.isValidEmail(email) && name.count <= TicketTransferRules.nameLimit
        case .assign:
            return Self.assignBody(name: name, email: email, phone: phone) != nil
        case .transfer:
            return true
        }
    }

    /// Said under the fields when something entered can't be sent as it is.
    var fieldProblem: String? {
        if mode == .assign, TicketTransferRules.phone(phone) == .invalid {
            return "Enter the number with its country code, like +91 98765 43210."
        }
        if name.count > TicketTransferRules.nameLimit { return "Names can be up to 120 characters." }
        return nil
    }

    /// Sends the current mode. Returns true when the sheet's work is done (a direct assignment).
    @discardableResult
    func submit() async -> Bool {
        guard canSubmit else { return false }
        isSending = true
        error = nil
        defer { isSending = false }
        do {
            switch mode {
            case .invite:
                let result = try await repository.invite(ticketId: ticket.id, Self.inviteBody(email: email, name: name))
                outcome = .invited(email: result.email, link: ClaimLink.inviteURL(token: result.token, webHost: webHost))
                await loadLinks()
                return false
            case .assign:
                guard let body = Self.assignBody(name: name, email: email, phone: phone) else { return false }
                _ = try await repository.assign(ticketId: ticket.id, body)
                return true
            case .transfer:
                outcome = .transferLink(try await repository.createShare(
                    ticketId: ticket.id, CreateShareBody(permission: .transfer, expiry: expiry)))
                await loadLinks()
                return false
            }
        } catch {
            self.error = error.transferMessage
            return false
        }
    }

    /// GET /tickets/:id/shares, the pending ones: what can still be claimed, and so revoked.
    func loadLinks() async {
        guard !modes.isEmpty else { links = .loaded([]); return }
        if links.value == nil { links = .loading }
        do {
            links = .loaded(try await repository.shares(ticketId: ticket.id).shares.filter(\.isPending))
        } catch {
            if links.value == nil { links = .failed(error.transferMessage) }
        }
    }

    func revoke(_ row: ShareActivityRow) async {
        guard revoking == nil else { return }
        revoking = row.id
        error = nil
        defer { revoking = nil }
        do {
            try await repository.revokeShare(id: row.id)
        } catch {
            self.error = error.transferMessage
        }
        await loadLinks()
    }

    func startOver() {
        outcome = nil
        error = nil
    }

    /// `{ email, name? }`, as the website sends an invitation.
    nonisolated static func inviteBody(email: String, name: String) -> InviteAttendeeBody {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return InviteAttendeeBody(email: email.trimmingCharacters(in: .whitespaces).lowercased(), name: trimmed.isEmpty ? nil : trimmed)
    }

    /// `{ name, email, phone? }`, or nil while the website would keep Assign disabled.
    nonisolated static func assignBody(name: String, email: String, phone: String) -> AssignAttendeeBody? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= TicketTransferRules.nameLimit, TicketTransferRules.isValidEmail(email) else { return nil }
        switch TicketTransferRules.phone(phone) {
        case .invalid: return nil
        case .none: return AssignAttendeeBody(name: name, email: email.trimmingCharacters(in: .whitespaces).lowercased())
        case let .valid(number): return AssignAttendeeBody(name: name, email: email.trimmingCharacters(in: .whitespaces).lowercased(), phone: number)
        }
    }
}

struct SendTicketSheet: View {
    @State var model: SendTicketModel
    @Environment(\.dismiss) private var dismiss
    @State private var confirmingRevoke: ShareActivityRow?
    @State private var copied = false

    var body: some View {
        NavigationStack {
            Form {
                if let outcome = model.outcome {
                    result(outcome)
                } else {
                    compose
                }
                pendingLinks
            }
            .navigationTitle("Send ticket")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { toolbar }
            .interactiveDismissDisabled(model.isSending)
            .task { await model.loadLinks() }
            .confirmationDialog("Revoke this link?", isPresented: Binding(
                get: { confirmingRevoke != nil }, set: { if !$0 { confirmingRevoke = nil } }
            ), titleVisibility: .visible, presenting: confirmingRevoke) { row in
                Button("Revoke", role: .destructive) { Task { await model.revoke(row) } }
            } message: { _ in
                Text("Nobody will be able to open or claim the ticket with it.")
            }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if model.outcome == nil {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(model.isSending) }
            ToolbarItem(placement: .confirmationAction) {
                if model.isSending {
                    ProgressView()
                } else {
                    Button(model.mode.action) {
                        Task { if await model.submit() { dismiss() } }
                    }
                    .disabled(!model.canSubmit)
                    .accessibilityIdentifier("send.submit")
                }
            }
        } else {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("send.done") }
        }
    }

    @ViewBuilder private var compose: some View {
        Section {
            VStack(alignment: .leading, spacing: 2) {
                Text(model.ticket.event.title).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                Text([model.ticket.ticketType, model.ticket.seatLabel.map { "Seat \($0)" }].compactMap { $0 }.joined(separator: " · "))
                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
            }
            .accessibilityElement(children: .combine)
            if model.modes.count > 1 {
                Picker("How", selection: $model.mode) {
                    ForEach(model.modes) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("send.mode")
            }
        }

        switch model.mode {
        case .invite, .assign:
            Section {
                TextField("Their email", text: $model.email)
                    .textContentType(.emailAddress).keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("send.email")
                TextField(model.mode == .assign ? "Their name" : "Their name (optional)", text: $model.name)
                    .textContentType(.name)
                    .accessibilityIdentifier("send.name")
                if model.mode == .assign {
                    TextField("Phone with country code (optional)", text: $model.phone)
                        .textContentType(.telephoneNumber).keyboardType(.phonePad)
                        .accessibilityIdentifier("send.phone")
                }
            } footer: {
                footer(model.mode == .invite
                       ? "We email them a link to claim the ticket into their own ETicketsGo wallet, with their own QR code."
                       : "Puts their name on this ticket without an invitation. It stays in your wallet.")
            }
        case .transfer:
            Section {
                Picker("Link expires", selection: $model.expiry) {
                    ForEach(ShareExpiry.allCases) { Text($0.label).tag($0) }
                }
                .accessibilityIdentifier("send.expiry")
            } footer: {
                footer("Give the ticket away. Whoever accepts the link gets it with a new QR code, and yours stops working.")
            }
        }
    }

    private func footer(_ hint: String) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.xs) {
            if let error = model.error {
                Text(error).foregroundStyle(ETGColor.critical).accessibilityIdentifier("send.error")
            } else if let problem = model.fieldProblem {
                Text(problem).foregroundStyle(ETGColor.critical)
            }
            Text(hint)
        }
        .font(ETGFont.caption)
    }

    @ViewBuilder private func result(_ outcome: SendTicketModel.Outcome) -> some View {
        switch outcome {
        case let .invited(email, link):
            Section {
                Label {
                    Text("Invitation sent to \(email)").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                } icon: {
                    Image(systemName: "envelope.badge").foregroundStyle(ETGColor.success)
                }
                if let link { linkRows(link, message: "Here's your ticket for \(model.ticket.event.title): \(link.absoluteString)") }
            } footer: {
                Text("We've emailed them a claim link. When they accept, the ticket moves to their wallet with a new QR code, and the old code stops working.")
                    .font(ETGFont.caption)
            }
            .accessibilityIdentifier("send.invited")
        case let .transferLink(share):
            Section {
                Label {
                    Text("Transfer link ready").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                } icon: {
                    Image(systemName: "arrow.right.circle").foregroundStyle(ETGColor.success)
                }
                if let url = URL(string: share.shareUrl) {
                    linkRows(url, message: "Here's your ticket for \(model.ticket.event.title): \(share.shareUrl)")
                }
                LabeledContent("Expires", value: Formatters.eventDate(share.expiresAt, timeZone: model.ticket.timezone))
                    .font(ETGFont.subheadline)
                if let image = TicketDetailView.image(fromDataURL: share.qrDataUrl) {
                    HStack {
                        Spacer()
                        Image(uiImage: image).interpolation(.none).resizable().scaledToFit()
                            .frame(width: 150, height: 150)
                            .accessibilityLabel("QR code for the transfer link")
                        Spacer()
                    }
                }
            } footer: {
                Text("When they accept, your QR is replaced - the old one stops working.").font(ETGFont.caption)
            }
            .accessibilityIdentifier("send.transferLink")
            Section {
                Button("New link") { model.startOver() }
            }
        }
    }

    @ViewBuilder private func linkRows(_ url: URL, message: String) -> some View {
        Text(url.absoluteString)
            .font(.system(.caption, design: .monospaced)).foregroundStyle(ETGColor.inkSecondary)
            .lineLimit(2).textSelection(.enabled)
        ShareLink(item: url, message: Text(message)) {
            Label("Share link", systemImage: "square.and.arrow.up")
        }
        .accessibilityIdentifier("send.shareLink")
        Button {
            UIPasteboard.general.url = url
            copied = true
        } label: {
            Label(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
    }

    @ViewBuilder private var pendingLinks: some View {
        if let rows = model.links.value, !rows.isEmpty {
            Section("Waiting to be claimed") {
                ForEach(rows) { row in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.email ?? SharePermission.label(for: row.permission))
                                .font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                            Text(Self.detail(row, timeZone: model.ticket.timezone))
                                .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                        }
                        Spacer()
                        if model.revoking == row.id {
                            ProgressView()
                        } else {
                            Button("Revoke", role: .destructive) { confirmingRevoke = row }
                                .buttonStyle(.borderless)
                                .font(ETGFont.subheadline.weight(.semibold))
                                .accessibilityIdentifier("send.revoke")
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    /// "2 opens · expires 14 Dec, 7:30 PM", or "Invitation · …" for an emailed invite
    nonisolated static func detail(_ row: ShareActivityRow, timeZone: String?) -> String {
        var parts: [String] = []
        // The row's title already names a link's permission; an invitation's title is the email.
        if row.email != nil { parts.append("Invitation") }
        parts.append(row.openCount == 1 ? "1 open" : "\(row.openCount) opens")
        parts.append("expires \(Formatters.eventDate(row.expiresAt, timeZone: timeZone))")
        return parts.joined(separator: " · ")
    }
}

/// On the ticket: who it is with, and the ways to send it on.
struct TicketHolderSection: View {
    let ticket: Ticket
    let isSavedCopy: Bool
    let onSend: () -> Void

    var body: some View {
        let line = TicketTransferRules.attendeeLine(ticket)
        let canSend = TicketTransferRules.canAssign(ticket) && !isSavedCopy
        if line != nil || canSend {
            VStack(alignment: .leading, spacing: ETGSpace.md) {
                Eyebrow(text: "Who's going")
                if let line {
                    Text(line).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                        .accessibilityIdentifier("ticket.attendee")
                }
                if canSend {
                    Button(action: onSend) {
                        Label("Send to someone", systemImage: "paperplane")
                    }
                    .buttonStyle(.etgPrimary)
                    .accessibilityIdentifier("ticket.send")
                    Text(TicketTransferRules.canTransfer(ticket)
                         ? "Invite a guest, put their name on it, or transfer it to them."
                         : "Invite a guest or put their name on it.")
                        .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(ETGSpace.lg)
            .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        }
    }
}

// MARK: - Receiving a ticket

/// A ticket someone sent: an invitation (/invite/<token>) or a transfer link (/share/<token>).
/// The website's invite and share pages, natively. Accepting needs a signed-in account; the
/// server moves the ticket and rotates its code.
@MainActor
@Observable
final class ClaimTicketModel {
    enum Phase: Equatable {
        /// No link yet: the customer pastes one.
        case entry
        case loading
        /// A transfer link, as the server describes it.
        case share(ResolvedShare)
        /// An invitation: the server says nothing about it until it is accepted.
        case invite
        case accepted
        case declined
        case unavailable(String)
    }

    private(set) var phase: Phase
    private(set) var link: ClaimLink?
    private(set) var isWorking = false
    private(set) var error: String?
    var pasted = ""
    private let repository: any TicketTransferRepository
    private let webHost: String?

    init(link: ClaimLink?, repository: any TicketTransferRepository, webHost: String?) {
        self.link = link
        self.repository = repository
        self.webHost = webHost
        switch link?.kind {
        case nil: phase = .entry
        case .invite: phase = .invite
        case .share: phase = .loading
        }
    }

    var pastedLink: ClaimLink? { ClaimLink.parse(text: pasted, webHost: webHost) }

    func usePasted() async {
        guard let found = pastedLink else {
            error = "That isn't a ticket link from ETicketsGo. Check the link you were sent."
            return
        }
        error = nil
        link = found
        phase = found.kind == .invite ? .invite : .loading
        await load()
    }

    /// POST /public/share/:token, for a transfer link. An invitation needs no lookup.
    func load() async {
        guard let link, link.kind == .share else { return }
        phase = .loading
        do {
            phase = .share(try await repository.resolveShare(token: link.token))
        } catch {
            phase = .unavailable(error.transferMessage)
        }
    }

    func accept() async {
        guard let link, !isWorking else { return }
        isWorking = true
        error = nil
        defer { isWorking = false }
        do {
            _ = try await repository.accept(token: link.token)
            phase = .accepted
        } catch {
            self.error = error.transferMessage
        }
    }

    func decline() async {
        guard let link, link.kind == .invite, !isWorking else { return }
        isWorking = true
        error = nil
        defer { isWorking = false }
        do {
            try await repository.decline(token: link.token)
            phase = .declined
        } catch {
            self.error = error.transferMessage
        }
    }
}

struct ClaimTicketView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var model: ClaimTicketModel?
    @State private var signingIn = false
    let link: ClaimLink?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: ETGSpace.xl) {
                    if let model { content(model) } else { ProgressView().frame(maxWidth: .infinity) }
                }
                .padding(ETGSpace.gutter)
            }
            .etgScreenBackground()
            .navigationTitle("Claim a ticket")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(model?.phase == .accepted || model?.phase == .declined ? "Done" : "Close") { dismiss() }
                        .disabled(model?.isWorking == true)
                }
            }
        }
        .task {
            if model == nil {
                let model = ClaimTicketModel(link: link, repository: container.transfers, webHost: container.configuration.webHost)
                self.model = model
                await model.load()
            }
        }
        .sheet(isPresented: $signingIn) { SignInView().font(ETGFont.body) }
        .onChange(of: container.auth.user?.id) { _, id in if id != nil { signingIn = false } }
    }

    @ViewBuilder private func content(_ model: ClaimTicketModel) -> some View {
        switch model.phase {
        case .entry:
            entry(model)
        case .loading:
            ProgressView("Opening the link…").frame(maxWidth: .infinity).padding(.top, ETGSpace.xxl)
        case let .share(share):
            shared(share, model)
        case .invite:
            StatusCard(symbol: "gift", title: "You've been given a ticket",
                       message: "Accept it to add the ticket to your ETicketsGo wallet with your own QR code.")
            actions(model, canDecline: true, acceptTitle: "Accept ticket")
        case .accepted:
            StatusCard(symbol: "checkmark.seal.fill", title: "Ticket added to your wallet",
                       message: "A fresh QR has been issued to you. The previous code no longer works.", tint: ETGColor.success)
                .accessibilityIdentifier("claim.accepted")
            Button("Go to my tickets") {
                router.walletRevision += 1
                router.paths[.tickets] = []
                router.selectedTab = .tickets
                dismiss()
            }
            .buttonStyle(.etgPrimary)
        case .declined:
            StatusCard(symbol: "hand.raised", title: "Invitation declined", message: "No problem - we've let the sender know.")
        case let .unavailable(message):
            StatusCard(symbol: "link.badge.plus", title: "This link isn't available", message: message, tint: ETGColor.critical)
                .accessibilityIdentifier("claim.unavailable")
        }
    }

    private func entry(_ model: ClaimTicketModel) -> some View {
        @Bindable var model = model
        return VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text("Paste the link you were sent to claim a ticket someone gave you.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
            TextField("Ticket link", text: $model.pasted)
                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                .padding(ETGSpace.md)
                .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.ruleStrong))
                .accessibilityIdentifier("claim.link")
            PasteButton(payloadType: String.self) { strings in
                if let first = strings.first { model.pasted = first }
            }
            .labelStyle(.titleAndIcon)
            if let error = model.error {
                Text(error).font(ETGFont.caption).foregroundStyle(ETGColor.critical)
            }
            Button("Continue") { Task { await model.usePasted() } }
                .buttonStyle(.etgPrimary)
                .disabled(model.pasted.trimmingCharacters(in: .whitespaces).isEmpty)
                .accessibilityIdentifier("claim.continue")
        }
    }

    @ViewBuilder private func shared(_ share: ResolvedShare, _ model: ClaimTicketModel) -> some View {
        let resource = share.resource
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            Eyebrow(text: "Shared with you · \(share.permission.uppercased() == "TRANSFER" ? "Transfer" : SharePermission.label(for: share.permission))")
            Text(resource.title).font(ETGFont.title).foregroundStyle(ETGColor.ink)
            if let subtitle = resource.subtitle { Text(subtitle).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted) }
        }
        VStack(spacing: ETGSpace.md) {
            if let starts = resource.startsAt { fact("When", Formatters.eventDate(starts, timeZone: resource.timeZone)) }
            if let place = resource.cinemaName.map({ [$0, resource.screenName].compactMap { $0 }.joined(separator: " · ") }) ?? resource.venueName {
                fact("Where", place)
            }
            if let seat = resource.seatLabel { fact("Seat", seat) }
            if let reference = resource.reference { fact("Reference", reference) }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        if share.canTransfer {
            VStack(alignment: .leading, spacing: ETGSpace.xs) {
                Text("Take ownership").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                Text("Accept to move this ticket into your wallet with a fresh QR.").font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
            }
            actions(model, canDecline: false, acceptTitle: "Accept ownership")
        } else {
            Text("This link lets you see the ticket. It can't be moved to your wallet.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
        }
    }

    @ViewBuilder private func actions(_ model: ClaimTicketModel, canDecline: Bool, acceptTitle: String) -> some View {
        if let error = model.error {
            Label(error, systemImage: "exclamationmark.circle").font(ETGFont.subheadline).foregroundStyle(ETGColor.critical)
                .accessibilityIdentifier("claim.error")
        }
        if container.auth.user == nil {
            Text("Sign in or create an account to claim it.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            Button(canDecline ? "Sign in to claim" : "Sign in to accept") { signingIn = true }
                .buttonStyle(.etgPrimary)
                .accessibilityIdentifier("claim.signIn")
        } else {
            Button {
                Task { await model.accept() }
            } label: {
                HStack(spacing: ETGSpace.sm) {
                    if model.isWorking { ProgressView().tint(ETGColor.onAction) }
                    Text(acceptTitle)
                }
            }
            .buttonStyle(.etgPrimary)
            .disabled(model.isWorking)
            .accessibilityIdentifier("claim.accept")
            if canDecline {
                Button("Decline") { Task { await model.decline() } }
                    .buttonStyle(.etgSecondary)
                    .disabled(model.isWorking)
                    .accessibilityIdentifier("claim.decline")
            }
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            Spacer()
            Text(value).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink).multilineTextAlignment(.trailing)
        }
        .accessibilityElement(children: .combine)
    }
}
