import SwiftUI
import Observation

@MainActor
@Observable
final class BookingsViewModel {
    private(set) var state: Loadable<[Booking]> = .idle
    private let repository: any TicketsRepository

    init(repository: any TicketsRepository) { self.repository = repository }

    func load() async {
        if state.value == nil { state = .loading }
        do {
            state = .loaded(try await repository.bookings())
        } catch {
            if state.value == nil { state = .failed(error.userMessage) }
        }
    }
}

/// Booking history (GET /bookings). Read-only.
struct BookingsView: View {
    @Environment(AppContainer.self) private var container
    @State private var model: BookingsViewModel?

    var body: some View {
        ScrollView {
            if let model {
                LoadableView(state: model.state, retry: { Task { await model.load() } }) { bookings in
                    if bookings.isEmpty {
                        EmptyStateView(systemImage: "doc.text", title: "No bookings yet",
                                       message: "Bookings you make appear here with their receipts and tickets.")
                    } else {
                        LazyVStack(spacing: ETGSpace.md) {
                            ForEach(bookings) { booking in
                                NavigationLink(value: Route.booking(booking)) { BookingRow(booking: booking) }
                                    .buttonStyle(.plain)
                            }
                        }
                        .padding(ETGSpace.gutter)
                    }
                }
            }
        }
        .etgScreenBackground()
        .navigationTitle("Bookings")
        .refreshable { await model?.load() }
        .task {
            if model == nil { model = BookingsViewModel(repository: container.tickets) }
            if model?.state.value == nil { await model?.load() }
        }
    }
}

struct BookingRow: View {
    let booking: Booking

    var body: some View {
        AdaptiveStack(spacing: ETGSpace.md) {
            VStack(alignment: .leading, spacing: 4) {
                Text(booking.event.title).font(ETGFont.headline).foregroundStyle(ETGColor.ink).lineLimit(2)
                Text(Formatters.dayAndTime(booking.eventSession.startsAt, timeZone: booking.timeZone).day)
                    .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                HStack(spacing: ETGSpace.sm) {
                    BookingStatusPill(booking: booking)
                    if booking.ticketCount > 0 {
                        Text("\(booking.ticketCount) \(booking.ticketCount == 1 ? "ticket" : "tickets")")
                            .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                }
            }
            Spacer()
            Text(Formatters.money(minor: booking.totalMinor, currency: booking.currency))
                .font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
        .accessibilityElement(children: .combine)
    }
}

/// The booking's status in words. Unknown values are shown as the server sent them.
struct BookingStatusPill: View {
    let status: String
    /// A cancelled show leaves the booking CONFIRMED until the refund: the pill says so instead.
    var cancellation: ShowCancellation? = nil

    init(status: String, cancellation: ShowCancellation? = nil) {
        self.status = status
        self.cancellation = cancellation
    }

    init(booking: Booking) { self.init(status: booking.status, cancellation: booking.showCancellation) }

    var body: some View {
        let (label, tint) = cancellation.map { ($0.title, ETGColor.critical) } ?? Self.describe(status)
        Pill(text: label, tint: tint)
    }

    static func describe(_ status: String) -> (String, Color) {
        switch status.uppercased() {
        case "CONFIRMED", "PAID": ("Confirmed", ETGColor.success)
        case "PENDING", "HELD", "AWAITING_PAYMENT", "PENDING_PAYMENT": ("Awaiting payment", ETGColor.goldText)
        case "CANCELLED", "CANCELED", "EXPIRED": ("Cancelled", ETGColor.muted)
        case "REFUNDED", "PARTIALLY_REFUNDED": ("Refunded", ETGColor.muted)
        default: (Formatters.category(status.lowercased()), ETGColor.muted)
        }
    }
}

// MARK: - Booking detail

@MainActor
@Observable
final class BookingDetailViewModel {
    private(set) var booking: Booking
    private(set) var tickets: Loadable<[Ticket]> = .idle
    private(set) var refunds: Loadable<[Refund]> = .idle
    /// True while a refund request is in flight: a second tap sends nothing.
    private(set) var isRequestingRefund = false
    private(set) var refundError: String?
    private(set) var receipts: Loadable<[ReceiptSummary]> = .idle
    /// The document being fetched to open; one at a time.
    private(set) var openingReceipt: String?
    private(set) var receiptError: String?
    private let repository: any TicketsRepository

    init(booking: Booking, repository: any TicketsRepository) {
        self.booking = booking
        self.repository = repository
    }

    var refundWindow: RefundWindow { RefundWindow.of(booking) }

    /// Offer a request only inside the event's window and when nothing is already open.
    /// A cancelled show's refund is opened for the buyer; asking again would only make a second
    /// request (Android booking-manage.tsx).
    var canRequestRefund: Bool {
        guard booking.showCancellation == nil,
              case .open = refundWindow, let refunds = refunds.value else { return false }
        return !refunds.contains(where: \.isOpen) && !isRequestingRefund
    }

    /// POST /refunds, then re-read the booking, its refunds and tickets: the server's answer is
    /// what shows. A free booking's reason is optional (its tickets are cancelled at once).
    @discardableResult
    func requestRefund(reason: String) async -> Bool {
        let given = validRefundReason(reason)
        guard !isRequestingRefund, let reason = given ?? (booking.isFree ? freeCancelReason : nil) else { return false }
        isRequestingRefund = true
        refundError = nil
        defer { isRequestingRefund = false }
        do {
            try await repository.requestRefund(bookingId: booking.id, reason: reason)
        } catch {
            refundError = (error as? BookingError)?.userMessage ?? error.userMessage
            await loadRefunds()
            return false
        }
        if let fresh = try? await repository.booking(id: booking.id) { booking = fresh }
        await loadRefunds()
        // A free cancellation voids the tickets at once: don't keep showing them as valid.
        let id = booking.id
        if let fresh = try? await repository.tickets().filter({ $0.bookingId == id }) { tickets = .loaded(fresh) }
        return true
    }

    func loadRefunds() async {
        guard booking.status.uppercased() != "PENDING_PAYMENT" else { refunds = .loaded([]); return }
        if refunds.value == nil { refunds = .loading }
        do {
            refunds = .loaded(try await repository.refunds(bookingId: booking.id))
        } catch {
            if refunds.value == nil { refunds = .failed(error.userMessage) }
        }
    }

    /// Receipts, tax invoices and credit notes exist only once a booking is past payment.
    var showsReceipts: Bool { !["PENDING_PAYMENT", "CANCELLED", "EXPIRED"].contains(booking.status.uppercased()) || receipts.value?.isEmpty == false }

    func loadReceipts() async {
        if receipts.value == nil { receipts = .loading }
        do {
            receipts = .loaded(try await repository.receipts(bookingId: booking.id))
        } catch {
            if receipts.value == nil { receipts = .failed(error.userMessage) }
        }
    }

    /// Fetches the server's rendering and writes it to a private file for the preview.
    func openReceipt(_ receipt: ReceiptSummary) async -> ReceiptFile? {
        guard openingReceipt == nil else { return nil }
        openingReceipt = receipt.id
        receiptError = nil
        defer { openingReceipt = nil }
        do {
            let html = try await repository.receiptHTML(id: receipt.id)
            return try ReceiptFile.write(html: html, number: receipt.number)
        } catch {
            receiptError = error.userMessage
            return nil
        }
    }

    func load() async {
        if tickets.value == nil { tickets = .loading }
        if let fresh = try? await repository.booking(id: booking.id) { booking = fresh }
        await loadRefunds()
        do {
            let id = booking.id
            tickets = .loaded(try await repository.tickets().filter { $0.bookingId == id })
        } catch {
            if tickets.value == nil { tickets = .failed(error.userMessage) }
        }
    }
}

struct BookingDetailView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @State private var model: BookingDetailViewModel?
    @State private var resuming: ReservedBooking?
    @State private var askingRefund = false
    private let initial: Booking

    init(booking: Booking) { initial = booking }

    var body: some View {
        let booking = model?.booking ?? initial
        ScrollView {
            VStack(alignment: .leading, spacing: ETGSpace.xl) {
                VStack(alignment: .leading, spacing: ETGSpace.sm) {
                    BookingStatusPill(booking: booking)
                    Text(booking.event.title).font(ETGFont.title).foregroundStyle(ETGColor.ink)
                    Text(Formatters.eventDate(booking.eventSession.startsAt, timeZone: booking.timeZone))
                        .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                    if booking.event.attendanceMode?.uppercased() == "ONLINE" {
                        Label("Online event", systemImage: "globe").font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                    }
                    if Self.canResume(booking) {
                        Button("Continue checkout") { resuming = ReservedBooking(booking: Self.resumable(booking)) }
                            .buttonStyle(.etgPrimary)
                            .padding(.top, ETGSpace.sm)
                            .accessibilityIdentifier("booking.resume")
                    } else if Self.paymentWithheld(booking) {
                        Text(InAppPurchasePolicy.onlinePaymentUnavailable)
                            .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                            .accessibilityIdentifier("booking.onlinePaymentWithheld")
                    }
                    if let reference = booking.reference {
                        Text("Reference \(reference)").font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.inkSecondary)
                            .textSelection(.enabled)
                    }
                    if Self.offersCalendar(booking) {
                        AddToCalendarButton(entry: .booking(booking, webHost: container.configuration.webHost))
                            .padding(.top, ETGSpace.sm)
                    }
                }

                if let cancelled = booking.showCancellation {
                    VStack(alignment: .leading, spacing: ETGSpace.xs) {
                        Text(cancelled.title).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                        Text(ShowCancellation.noEntry).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                        if let refund = cancelled.refundText {
                            Text(refund).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                                .padding(.top, ETGSpace.xs)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(ETGSpace.lg)
                    .background(ETGColor.sunken, in: RoundedRectangle(cornerRadius: ETGRadius.card))
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("booking.showCancelled")
                }

                if booking.showCancellation == nil, let access = booking.onlineAccess, let url = access.joinURL {
                    OnlineAccessCard(url: url, instructions: access.howToJoin)
                }

                // Name and quantity only: an extra has no all-in price, and the total below is
                // what was charged, fees and tax included.
                let extras = booking.addOnLines + booking.bundleLines
                if !extras.isEmpty {
                    VStack(alignment: .leading, spacing: ETGSpace.sm) {
                        Text("Extras").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
                        ForEach(Array(extras.enumerated()), id: \.offset) { _, line in
                            HStack {
                                Text(line.name).font(ETGFont.subheadline).foregroundStyle(ETGColor.ink)
                                Spacer()
                                Text("× \(line.quantity)").font(ETGFont.subheadline.monospacedDigit()).foregroundStyle(ETGColor.inkSecondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                    .accessibilityIdentifier("booking.extras")
                }

                // The same breakdown as checkout and the website: each fee on its own line.
                FeeSummaryView(fees: Self.fees(booking), note: nil, showsFeeRefundRule: false, totalLabel: booking.amountLabel,
                               itemsLabel: booking.itemsLabel)

                if let model, booking.status != "PENDING_PAYMENT" {
                    RefundSection(model: model, askingRefund: $askingRefund)
                }

                if let model, model.showsReceipts {
                    ReceiptsSection(model: model)
                }

                VStack(alignment: .leading, spacing: ETGSpace.md) {
                    Text("Tickets").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
                    if let model {
                        LoadableView(state: model.tickets, retry: { Task { await model.load() } }) { tickets in
                            if tickets.isEmpty {
                                Text("No tickets on this booking yet.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                            }
                            ForEach(tickets) { ticket in
                                NavigationLink(value: Route.ticket(ticket)) { TicketCard(ticket: ticket) }
                                    .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .padding(ETGSpace.gutter)
        }
        .etgScreenBackground()
        .navigationTitle("Booking")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if model == nil { model = BookingDetailViewModel(booking: initial, repository: container.tickets) }
            await model?.load()
        }
        .sheet(isPresented: $askingRefund) {
            if let model { RefundRequestSheet(model: model) }
        }
        .fullScreenCover(item: $resuming, onDismiss: { Task { await model?.load() } }) { reserved in
            NavigationStack {
                CheckoutView(created: reserved.booking, title: booking.event.title, itemsLabel: booking.itemsLabel) { outcome in
                    if outcome == .confirmed { router.paths[router.selectedTab] = []; router.selectedTab = .tickets }
                }
            }
            .environment(container)
            .environment(router)
        }
    }

    /// A confirmed booking for a show that hasn't ended, as the website's confirmation offers it.
    static func offersCalendar(_ booking: Booking, now: Date = .now) -> Bool {
        booking.status.uppercased() == "CONFIRMED" && CalendarEntry.isWorthAdding(start: booking.eventSession.startsAt, end: nil, now: now)
    }

    /// An interrupted checkout: still pending and the server's hold has time left.
    /// A pay-at-venue reservation is also PENDING_PAYMENT, but there is nothing to finish online.
    /// Not for an online event: the app may not take payment for one (InAppPurchasePolicy).
    static func canResume(_ booking: Booking, now: Date = .now) -> Bool {
        booking.status == "PENDING_PAYMENT" && !booking.isPayAtVenue && (booking.holdExpiresAt.map { $0 > now } ?? false)
            && InAppPurchasePolicy.mayPayInApp(booking)
    }

    /// A pending online-event booking: say plainly that it can't be paid here, and nothing more.
    static func paymentWithheld(_ booking: Booking, now: Date = .now) -> Bool {
        booking.status == "PENDING_PAYMENT" && !booking.isPayAtVenue && (booking.holdExpiresAt.map { $0 > now } ?? false)
            && booking.totalMinor > 0 && InAppPurchasePolicy.knownOnline(booking)
    }

    /// The booking's own server amounts as a breakdown. Itemised only when its tax lines came
    /// with it (the detail), so the rows can foot; a list row shows the total alone.
    static func fees(_ booking: Booking) -> FeeBreakdown {
        var fees = FeeBreakdown(currency: booking.currency, subtotalMinor: booking.subtotalMinor, discountMinor: booking.discountMinor,
                                netSubtotalMinor: booking.subtotalMinor - booking.discountMinor, bookingFeeMinor: booking.bookingFeeMinor,
                                paymentFeeMinor: booking.paymentFeeMinor, customerFeeMinor: booking.customerFeeMinor,
                                taxLines: booking.taxLines ?? [], taxMinor: booking.taxMinor ?? 0, maintenanceMinor: nil,
                                totalMinor: booking.totalMinor,
                                isItemised: booking.taxLines != nil || (booking.taxMinor ?? 0) == 0)
        fees.customerFeeInclusiveMinor = booking.customerFeeInclusiveMinor
        return fees
    }

    /// The checkout screen's input, from the booking's own server-side amounts.
    static func resumable(_ booking: Booking) -> CreatedBooking {
        CreatedBooking(
            id: booking.id, status: booking.status, currency: booking.currency, holdExpiresAt: booking.holdExpiresAt,
            fees: FeeBreakdown(currency: booking.currency, subtotalMinor: booking.subtotalMinor, discountMinor: booking.discountMinor,
                               netSubtotalMinor: booking.subtotalMinor, bookingFeeMinor: booking.bookingFeeMinor,
                               paymentFeeMinor: booking.paymentFeeMinor, customerFeeMinor: booking.customerFeeMinor, taxLines: [],
                               taxMinor: booking.taxMinor ?? 0, maintenanceMinor: nil, totalMinor: booking.totalMinor, isItemised: false),
            paymentMethod: booking.isPayAtVenue ? .cash : .online, payment: nil)
    }

    private func line(_ label: String, _ minor: Int, _ currency: String, emphasised: Bool = false) -> some View {
        HStack {
            Text(label)
            Spacer()
            Text(Formatters.money(minor: minor, currency: currency))
        }
        .font(emphasised ? ETGFont.headline : ETGFont.subheadline)
        .foregroundStyle(emphasised ? ETGColor.ink : ETGColor.inkSecondary)
        .accessibilityElement(children: .combine)
    }
}

#Preview("Bookings") {
    NavigationStack { BookingsView() }
        .environment(AppContainer.preview)
        .environment(AppRouter())
}

// MARK: - Refunds

/// The booking's refunds and, when the event's terms allow it, the way to ask for one. Every
/// figure and status is the server's.
struct RefundSection: View {
    @Environment(AppContainer.self) private var container
    let model: BookingDetailViewModel
    @Binding var askingRefund: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text(model.booking.isFree ? "Cancellation" : "Refunds").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
            LoadableView(state: model.refunds, retry: { Task { await model.loadRefunds() } }) { refunds in
                ForEach(refunds) { refund in
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(refund.statusLabel).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                            Text("Requested \(Formatters.dayAndTime(refund.createdAt, timeZone: model.booking.timeZone).day)")
                                .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                        }
                        Spacer()
                        if let amount = refund.amountMinor {
                            Text(Formatters.money(minor: amount, currency: refund.currency ?? model.booking.currency))
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("refund.row")
                }
                windowText
                // A build with booking writes off can't send the request: don't offer it.
                if model.canRequestRefund, container.configuration.bookingWritesPermitted {
                    Button(model.booking.isFree ? "Cancel tickets" : "Request a refund") { askingRefund = true }
                        .buttonStyle(.etgSecondary)
                        .accessibilityIdentifier("refund.request")
                }
            }
            if let policy = model.booking.event.refundPolicy, !policy.isEmpty {
                Text(policy).font(ETGFont.caption).foregroundStyle(ETGColor.muted)
            }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
    }

    @ViewBuilder private var windowText: some View {
        let refunds = model.refunds.value ?? []
        switch model.refundWindow {
        case let .open(closesAt) where !refunds.contains(where: \.isOpen):
            let until = Formatters.eventDate(closesAt, timeZone: model.booking.timeZone)
            Text(model.booking.isFree
                 ? "This booking was free, so there is nothing to refund. You can cancel until \(until). Cancelling releases your tickets for someone else and cannot be undone."
                 : "You can ask for a refund until \(until). The organizer approves it, and the money goes back the way you paid.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
        case .open:
            Text("Your refund request is being handled. You will see its progress here.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
        case .closed:
            if refunds.isEmpty {
                Text("Refund requests for this event have closed.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            }
        case .notOffered:
            if refunds.isEmpty {
                Text("This event does not offer refunds.").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            }
        case .payAtVenue:
            Text("You paid at the venue, so any refund is handled there, not online.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
        case .notApplicable:
            EmptyView()
        }
    }
}

/// Reason and confirmation. The server requires a reason (3 to 500 characters).
struct RefundRequestSheet: View {
    let model: BookingDetailViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var reason = ""
    @FocusState private var reasonFocused: Bool

    private var free: Bool { model.booking.isFree }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(free
                         ? "Your tickets are cancelled straight away and released for someone else. This can't be undone."
                         : "Ask the organizer to refund this booking (\(Formatters.money(minor: model.booking.totalMinor, currency: model.booking.currency))). They decide, and the amount you get back is confirmed when the refund is processed.")
                        .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                }
                Section {
                    TextField(free ? "Why are you cancelling? (optional)" : "Why are you asking for a refund?", text: $reason, axis: .vertical)
                        .lineLimit(3...6)
                        .focused($reasonFocused)
                        // On iOS 17 a multi-line field in a Form takes focus only from its first
                        // line; a tap anywhere in the box should start typing.
                        .frame(maxWidth: .infinity, minHeight: 66, alignment: .topLeading)
                        .contentShape(Rectangle())
                        .onTapGesture { reasonFocused = true }
                        .accessibilityIdentifier("refund.reason")
                } footer: {
                    if let error = model.refundError {
                        Text(error).foregroundStyle(ETGColor.critical)
                    } else {
                        Text(free ? "Optional." : "At least 3 characters.")
                    }
                }
                Section {
                    Button {
                        Task { if await model.requestRefund(reason: reason) { dismiss() } }
                    } label: {
                        if model.isRequestingRefund { ProgressView().frame(maxWidth: .infinity) } else {
                            Text(free ? "Cancel tickets" : "Send refund request").frame(maxWidth: .infinity)
                        }
                    }
                    .tint(free ? ETGColor.critical : nil)
                    .disabled((!free && validRefundReason(reason) == nil) || model.isRequestingRefund)
                    .accessibilityIdentifier("refund.submit")
                }
            }
            .navigationTitle(free ? "Cancel tickets" : "Request a refund")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(model.isRequestingRefund) }
            }
            .interactiveDismissDisabled(model.isRequestingRefund)
        }
    }
}

/// "Join online": the event's link for whoever holds the booking (Android booking screen, the
/// same words). Opened in Safari, never shown as text to copy.
struct OnlineAccessCard: View {
    let url: URL
    let instructions: String?
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Eyebrow(text: "Join online")
            Text("This event is online. Use this link to join when it starts.")
                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
            Button { openURL(url) } label: {
                Label("Join the event", systemImage: "video").frame(maxWidth: .infinity)
            }
            .buttonStyle(.etgPrimary)
            .accessibilityHint("Opens the event link in Safari")
            .accessibilityIdentifier("booking.joinOnline")
            if let instructions {
                VStack(alignment: .leading, spacing: 2) {
                    Text("How to join").font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                    Text(instructions).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                }
            }
            Text("This link is for ticket holders only. Please do not share it.")
                .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
    }
}
