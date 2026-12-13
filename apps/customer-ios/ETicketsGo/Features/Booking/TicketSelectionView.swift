import SwiftUI
import Observation

/// Ticket choice → server quote → reserve. The view model sends the customer's selection and
/// shows the server's answers; it computes no prices. The steppers' caps are display hints
/// (min(available, maxPerOrder)); the server enforces the real limits when the hold is made.
@MainActor
@Observable
final class TicketSelectionViewModel {
    let event: EventDetail
    var sessionId: String { didSet { if oldValue != sessionId { resetSelection() } } }
    private(set) var quantities: [String: Int] = [:]
    private(set) var seats: [SeatMap.Seat] = []          // chosen seats, in tap order
    private(set) var seatMap: Loadable<SeatMap> = .idle
    private(set) var quote: Loadable<Quote> = .idle
    /// A different body under the same idempotency key is refused (409 IDEMPOTENCY_KEY_REUSED),
    /// so changing what would be sent starts a new attempt.
    var paymentMethod: PaymentMethod = .online { didSet { if oldValue != paymentMethod { selectionChanged() } } }
    /// What the customer is typing in the discount field, and the code last applied to the quote.
    var couponInput = ""
    private(set) var couponCode: String?
    /// SECTIONED venues: the block whose seats are shown (nil = the overview).
    private(set) var sectionId: String?
    private(set) var isReserving = false
    private(set) var reserveError: String?
    private(set) var reserved: CreatedBooking?

    /// One per attempt; reused on retry so a resent request cannot create a second booking.
    private var idempotencyKey = UUID().uuidString
    /// The exact request sent under `idempotencyKey` whose outcome isn't known yet (lost reply,
    /// or still being created). A retry resends it unchanged: the server hashes the body, so a
    /// body that drifted (a quote landing in the background) would be refused as a reused key.
    private var unsettledRequest: CreateBookingBody?
    private let repository: any BookingRepository
    private let configuration: AppConfiguration

    init(event: EventDetail, sessionId: String? = nil, repository: any BookingRepository, configuration: AppConfiguration) {
        self.event = event
        self.sessionId = sessionId ?? EventDetailViewModel.upcomingSessions(event).first?.id ?? event.sessions.first?.id ?? ""
        self.repository = repository
        self.configuration = configuration
    }

    var session: EventSession? { event.sessions.first { $0.id == sessionId } }
    var isSeated: Bool { session?.seatBased == true }
    var acceptsCash: Bool { event.cashAccepted == true }
    var bookingEnabled: Bool { configuration.bookingWritesPermitted }

    var items: [BookingItem] {
        if isSeated, case let .loaded(map) = seatMap {
            let categories = Dictionary(uniqueKeysWithValues: (map.categories ?? []).map { ($0.id, $0.ticketTypeId) })
            let grouped = Dictionary(grouping: seats) { categories[$0.categoryId ?? ""] ?? "" }
            return grouped.filter { !$0.key.isEmpty }.sorted { $0.key < $1.key }
                .map { BookingItem(ticketTypeId: $0.key, quantity: $0.value.count, seatIds: $0.value.map(\.id)) }
        }
        return quantities.filter { $0.value > 0 }.sorted { $0.key < $1.key }
            .map { BookingItem(ticketTypeId: $0.key, quantity: $0.value, seatIds: nil) }
    }

    var ticketCount: Int { items.reduce(0) { $0 + $1.quantity } }

    /// Display cap only; the server decides at reservation time.
    func cap(_ type: TicketTypeOption) -> Int {
        guard EventDetailView.buyable(type, event) else { return 0 }
        return max(0, min(type.available, type.maxPerOrder))
    }

    /// The chosen date has started and is still selling: no refunds from here.
    var sessionStarted: Bool { session?.isRunningOnSale() == true }

    func quantity(_ type: TicketTypeOption) -> Int { quantities[type.id] ?? 0 }

    func setQuantity(_ type: TicketTypeOption, _ value: Int) {
        quantities[type.id] = min(max(0, value), cap(type))
        selectionChanged()
    }

    func toggle(_ seat: SeatMap.Seat, row: SeatMap.Row? = nil, section: SeatMap.Section? = nil) {
        // A box or table is chosen and released whole, whichever of its seats is tapped.
        if section?.soldWhole == true, let row {
            let unit = SeatMap.wholeUnit(row)
            if !unit.isEmpty, unit.allSatisfy(seats.contains) {
                seats.removeAll { unit.contains($0) }
            } else if !unit.isEmpty, unit.allSatisfy(\.isSelectable), seats.count + unit.count <= 10 {
                seats += unit.filter { !seats.contains($0) }
            }
            selectionChanged()
            return
        }
        guard seat.isSelectable else { return }
        if let index = seats.firstIndex(of: seat) { seats.remove(at: index) } else if seats.count < 10 { seats.append(seat) }
        selectionChanged()
    }

    func isSelected(_ seat: SeatMap.Seat) -> Bool { seats.contains(seat) }

    /// Open one block of a SECTIONED venue, or go back to the overview with nil.
    func chooseSection(_ id: String?) async {
        guard id != sectionId else { return }
        sectionId = id
        seats = []
        quote = .idle
        selectionChanged()
        await loadSeatMap()
    }

    func loadSeatMap() async {
        guard isSeated else { return }
        seatMap = .loading
        do {
            seatMap = .loaded(try await repository.seatMap(sessionId: sessionId, section: sectionId))
        } catch {
            seatMap = .failed(error.userMessage)
        }
    }

    /// The quote said the code doesn't apply to these tickets.
    var couponRejected: Bool { couponCode != nil && quote.value?.coupon.applied == false }
    /// Sent with the booking only when the server's quote accepted it.
    var appliedCoupon: String? { couponCode != nil && quote.value?.coupon.applied == true ? couponCode : nil }

    /// Re-quote with the typed code (upper-cased, as on Android). An empty field removes it.
    func applyCoupon() {
        let code = couponInput.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let next = code.isEmpty ? nil : code
        guard next != couponCode else { return }
        couponCode = next
        selectionChanged()
    }

    /// POST /bookings/quote for the current selection. Debounced by the caller.
    func refreshQuote() async {
        let items = self.items, coupon = couponCode
        guard !items.isEmpty else { quote = .idle; return }
        quote = .loading
        do {
            let result = try await repository.quote(QuoteBody(eventSessionId: sessionId, items: items, couponCode: coupon))
            guard items == self.items, coupon == couponCode else { return }   // moved on while we waited
            quote = .loaded(result)
        } catch is CancellationError {
        } catch {
            quote = .failed(error.userMessage)
        }
    }

    /// Where tickets are sent, for an account that has no email (signed up with a phone).
    var contactEmail = "" { didSet { if oldValue != contactEmail { idempotencyKey = UUID().uuidString; unsettledRequest = nil } } }

    /// The account's email, or for a phone-only account the one typed at checkout. The API
    /// requires a deliverable address on every booking; this checks only that it is shaped
    /// like one, and the server judges the rest.
    nonisolated static func ticketEmail(account: String?, entered: String) -> String? {
        if let account, !account.isEmpty { return account }
        let typed = entered.trimmingCharacters(in: .whitespacesAndNewlines)
        guard typed.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil else { return nil }
        return typed
    }

    /// POST /bookings. Disabled while in flight, so a double tap cannot send twice; the
    /// idempotency key makes a network retry safe as well.
    /// Every chosen tier may be sold in the app (InAppPurchasePolicy). The steppers already stop
    /// at zero for the others; this also covers seats, whose tier comes from the seat map.
    var selectionSellable: Bool {
        let types = Dictionary(event.sessions.flatMap(\.ticketTypes).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return items.allSatisfy { item in types[item.ticketTypeId].map { InAppPurchasePolicy.sellable($0, in: event) }
            ?? InAppPurchasePolicy.paidTicketsSellable(attendanceMode: event.attendanceMode) }
    }

    func reserve(buyer: AuthenticatedUser) async {
        guard !isReserving, !items.isEmpty else { return }
        guard selectionSellable else {
            reserveError = InAppPurchasePolicy.onlineUnavailableMessage
            return
        }
        guard let buyerEmail = Self.ticketEmail(account: buyer.email, entered: contactEmail) else {
            reserveError = "Add an email address for your tickets."
            return
        }
        isReserving = true
        reserveError = nil
        defer { isReserving = false }
        let body = unsettledRequest ?? CreateBookingBody(
            eventSessionId: sessionId, items: items, buyerName: buyer.fullName,
            buyerEmail: buyerEmail, paymentMethod: paymentMethod, couponCode: appliedCoupon)
        do {
            reserved = try await repository.createBooking(body, idempotencyKey: idempotencyKey)
            idempotencyKey = UUID().uuidString
            unsettledRequest = nil
        } catch let APIError.server(status, _, message, _) where status == 409 && message?.hasPrefix("This booking is still being created") == true {
            // The first request is still being processed: keep the key and body, so the retry joins it.
            unsettledRequest = body
            reserveError = message
        } catch let APIError.server(status, _, message, _) where status == 409 && message?.hasPrefix("This request key was already used") == true {
            // This key already made a booking with a different body. Never mint a new key here:
            // that would hold the tickets a second time. Send the customer to their bookings.
            unsettledRequest = nil
            reserveError = "Your booking may already have been made. Check Profile → Booking history before trying again."
        } catch let APIError.server(status, code, message, _) where status == 409 {
            unsettledRequest = nil
            // Someone took a seat or the last tickets first: re-read availability.
            reserveError = message ?? "Some of those tickets were just taken. Please choose again."
            idempotencyKey = UUID().uuidString
            if code == "BOOKING_INVENTORY_UNAVAILABLE", isSeated {
                seats = []
                await loadSeatMap()
            }
            quote = .idle
        } catch let error as BookingError {
            unsettledRequest = nil
            reserveError = error.userMessage
        } catch let APIError.server(status, _, message, _) where (400..<500).contains(status) && status != 408 && status != 429 {
            // A definite refusal: nothing was created, the next attempt is a new request.
            unsettledRequest = nil
            idempotencyKey = UUID().uuidString
            reserveError = message ?? APIError.server(status: status, code: nil, message: nil).userMessage
        } catch {
            // Network or server failure: keep the same key AND body, so "Try again" cannot double-book.
            unsettledRequest = body
            reserveError = error.userMessage
        }
    }

    func clearReservation() { reserved = nil }

    private func selectionChanged() {
        reserveError = nil
        unsettledRequest = nil
        idempotencyKey = UUID().uuidString
    }

    private func resetSelection() {
        quantities = [:]
        seats = []
        sectionId = nil
        quote = .idle
        seatMap = .idle
        selectionChanged()
    }
}

struct TicketSelectionView: View {
    @Environment(AppContainer.self) private var container
    @Environment(AppRouter.self) private var router
    @State private var model: TicketSelectionViewModel?
    let event: EventDetail
    var preselectedSessionId: String?

    var body: some View {
        Group {
            if let model { content(model) } else { LoadingStateView() }
        }
        .etgScreenBackground()
        .navigationTitle("Choose tickets")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if model == nil {
                model = TicketSelectionViewModel(event: event, sessionId: preselectedSessionId,
                                                 repository: container.booking, configuration: container.configuration)
            }
        }
    }

    private func content(_ model: TicketSelectionViewModel) -> some View {
        @Bindable var model = model
        return ScrollView {
            VStack(alignment: .leading, spacing: ETGSpace.xl) {
                VStack(alignment: .leading, spacing: ETGSpace.xs) {
                    Eyebrow(text: Formatters.category(event.category))
                    Text(event.title).font(ETGFont.title).foregroundStyle(ETGColor.ink)
                    Text(event.isOnline ? "Online event" : "\(event.venue.name), \(event.venue.city)").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                }

                sessionPicker(model)

                if model.sessionStarted {
                    StatusCard(symbol: "exclamationmark.triangle", title: "Already started", message: EventDetailView.startedNoRefund)
                        .accessibilityIdentifier("booking.startedNoRefund")
                }
                if event.paidSalesBlocked {
                    StatusCard(symbol: "creditcard", title: EventDetailView.paidNotOnSaleTitle, message: EventDetailView.paidNotOnSaleMessage)
                }
                if InAppPurchasePolicy.withholdsTiers(event) {
                    StatusCard(symbol: "globe", title: InAppPurchasePolicy.onlineUnavailableTitle,
                               message: InAppPurchasePolicy.nothingSellable(event)
                                   ? InAppPurchasePolicy.onlineUnavailableMessage : InAppPurchasePolicy.onlineFreeOnlyMessage)
                        .accessibilityIdentifier("booking.onlineNotSold")
                }

                if model.isSeated {
                    SeatPicker(model: model, currency: model.session?.ticketTypes.first?.currency ?? "INR")
                } else {
                    ticketTypes(model)
                }

                if !model.items.isEmpty {
                    VStack(alignment: .leading, spacing: ETGSpace.md) {
                        Text("Summary").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
                        LoadableView(state: model.quote, retry: { Task { await model.refreshQuote() } }) { quote in
                            FeeSummaryView(fees: quote.fees, note: "Estimated. Your total is confirmed when you reserve.")
                        }
                    }
                }

                if !model.items.isEmpty {
                    couponField(model)
                }

                if model.acceptsCash {
                    Picker("Payment", selection: $model.paymentMethod) {
                        Text("Pay online").tag(PaymentMethod.online)
                        Text("Pay at venue").tag(PaymentMethod.cash)
                    }
                    .pickerStyle(.segmented)
                }
            }
            .padding(ETGSpace.gutter)
        }
        .safeAreaInset(edge: .bottom) { reserveBar(model) }
        // Re-quote whenever the selection changes, after the customer pauses.
        .task(id: "\(model.items.hashValue)|\(model.couponCode ?? "")") {
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            await model.refreshQuote()
        }
        .task(id: model.sessionId) { await model.loadSeatMap() }
        .fullScreenCover(item: Binding(get: { model.reserved.map(ReservedBooking.init) }, set: { if $0 == nil { model.clearReservation() } })) { reserved in
            NavigationStack {
                CheckoutView(created: reserved.booking, title: event.title) { outcome in
                    model.clearReservation()
                    if outcome == .confirmed {
                        router.paths[router.selectedTab] = []
                        router.selectedTab = .tickets
                    }
                }
            }
            .environment(container)
            .environment(router)
        }
    }

    private func couponField(_ model: TicketSelectionViewModel) -> some View {
        @Bindable var model = model
        return VStack(alignment: .leading, spacing: ETGSpace.xs) {
            HStack(spacing: ETGSpace.sm) {
                TextField("Discount code (optional)", text: $model.couponInput)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { model.applyCoupon() }
                    .padding(ETGSpace.md)
                    .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.muted))
                    .accessibilityLabel("Discount code")
                    .accessibilityHint("Optional. Type a code, then choose Apply.")
                    .accessibilityIdentifier("booking.coupon")
                Button("Apply") { model.applyCoupon() }
                    .buttonStyle(.etgSecondary)
                    .fixedSize()
                    .disabled(model.couponInput.trimmingCharacters(in: .whitespaces).isEmpty && model.couponCode == nil)
                    .accessibilityLabel("Apply discount code")
            }
            .onChange(of: model.couponRejected || model.appliedCoupon != nil) { _, decided in
                // The verdict appears below the field; say it too, so VoiceOver users hear it.
                guard decided else { return }
                let message = model.couponRejected ? "This code does not apply to these tickets."
                    : model.appliedCoupon.map { "Code \($0) applied." } ?? ""
                if !message.isEmpty { AccessibilityNotification.Announcement(message).post() }
            }
            if model.couponRejected {
                Text("This code does not apply to these tickets.").font(ETGFont.caption).foregroundStyle(ETGColor.critical)
            } else if let code = model.appliedCoupon {
                Text("Code \(code) applied.").font(ETGFont.caption).foregroundStyle(ETGColor.success)
            }
        }
    }

    /// The website's reservation panel: one radio row per date, the selected one tinted with an
    /// ink edge, each with its time range and whether it is available.
    private func sessionPicker(_ model: TicketSelectionViewModel) -> some View {
        let sessions = EventDetailViewModel.upcomingSessions(event)
        return VStack(alignment: .leading, spacing: ETGSpace.sm) {
            Text("Date and time").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                .accessibilityAddTraits(.isHeader)
            ForEach(sessions) { session in
                let zone = session.timeZone ?? event.timeZone
                let selected = session.id == model.sessionId
                let soldOut = session.ticketTypes.allSatisfy { $0.available == 0 }
                Button { model.sessionId = session.id } label: {
                    HStack(alignment: .top, spacing: ETGSpace.md) {
                        Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                            .font(.system(size: 20))
                            .foregroundStyle(selected ? ETGColor.ink : ETGColor.field)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(Formatters.dayAndTime(session.startsAt, timeZone: zone).day)
                                .font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                            Text("\(Formatters.time(session.startsAt, timeZone: zone, namingZone: false)) to \(Formatters.time(session.endsAt, timeZone: zone))")
                                .font(ETGFont.caption).foregroundStyle(ETGColor.inkSecondary)
                        }
                        Spacer(minLength: ETGSpace.sm)
                        Text(selected ? "Selected" : soldOut ? "Sold out" : "Available")
                            .font(ETGFont.caption)
                            .foregroundStyle(soldOut && !selected ? ETGColor.critical : ETGColor.inkSecondary)
                    }
                    .padding(ETGSpace.md)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(selected ? ETGColor.sunken : ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: ETGRadius.control)
                        .strokeBorder(selected ? ETGColor.ink : ETGColor.rule, lineWidth: selected ? 1.5 : 1))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
    }

    private func ticketTypes(_ model: TicketSelectionViewModel) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text("Tickets").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
            ForEach(model.session?.ticketTypes ?? []) { type in
                AdaptiveStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(type.name).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                        // A tier the app may not sell shows no price, only why (InAppPurchasePolicy).
                        if InAppPurchasePolicy.sellable(type, in: event) {
                            Text(type.priceMinor == 0 ? "Free" : Formatters.money(minor: type.priceMinor, currency: type.currency))
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                        }
                        if let reason = EventDetailView.unavailableReason(type, event, timeZone: model.session?.timeZone ?? event.timeZone) {
                            Text(reason).font(ETGFont.caption.weight(.semibold))
                                .foregroundStyle(type.available == 0 ? ETGColor.critical : ETGColor.muted)
                        } else if type.available <= 10 {
                            Text("Only \(type.available) left").font(ETGFont.caption).foregroundStyle(ETGColor.goldText)
                        }
                    }
                    Spacer(minLength: 0)
                    QuantityStepper(value: model.quantity(type), maximum: model.cap(type), label: type.name) {
                        model.setQuantity(type, $0)
                    }
                }
                .padding(ETGSpace.lg)
                .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
                .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
            }
        }
    }

    private func reserveBar(_ model: TicketSelectionViewModel) -> some View {
        @Bindable var model = model
        return VStack(spacing: ETGSpace.sm) {
            if let error = model.reserveError {
                Text(error).font(ETGFont.subheadline).foregroundStyle(ETGColor.critical).multilineTextAlignment(.center)
            }
            // Booking switched off for this build comes first: asking someone to sign in to do
            // something the build can't do anyway leads nowhere.
            if !model.bookingEnabled {
                Text("Booking isn't available in the app yet. Prices and availability shown are live.")
                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted).multilineTextAlignment(.center)
                Button("Reserve tickets") {}.buttonStyle(.etgPrimary).disabled(true)
            } else if container.auth.user == nil {
                Button("Sign in to book") { container.auth.isPresentingSignIn = true }
                    .buttonStyle(.etgPrimary)
            } else {
                if container.auth.user?.email == nil {
                    TextField("Email for your tickets", text: $model.contactEmail)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(ETGSpace.md)
                        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(ETGColor.muted))
                        .accessibilityLabel("Email for your tickets")
                        .accessibilityIdentifier("booking.contactEmail")
                }
                Button {
                    guard let user = container.auth.user else { return }
                    Task { await model.reserve(buyer: user) }
                } label: {
                    HStack(spacing: ETGSpace.sm) {
                        if model.isReserving { ProgressView().tint(ETGColor.onAction) }
                        Text(model.ticketCount == 0 ? "Choose tickets" : "Reserve \(model.ticketCount) \(model.ticketCount == 1 ? "ticket" : "tickets")")
                    }
                }
                .buttonStyle(.etgPrimary)
                .disabled(model.ticketCount == 0 || model.isReserving || model.quote.value == nil)
                .accessibilityIdentifier("booking.reserve")
            }
        }
        .padding(.horizontal, ETGSpace.gutter)
        .padding(.top, ETGSpace.md)
        .padding(.bottom, ETGSpace.sm)
        .background(ETGColor.surface.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Rectangle().fill(ETGColor.rule).frame(height: 1) }
    }
}

/// Identifiable wrapper so a reservation can drive a full-screen cover.
struct ReservedBooking: Identifiable {
    let booking: CreatedBooking
    var id: String { booking.id }
}

struct QuantityStepper: View {
    let value: Int
    let maximum: Int
    let label: String
    let onChange: (Int) -> Void

    var body: some View {
        HStack(spacing: ETGSpace.md) {
            stepButton("minus", enabled: value > 0) { onChange(value - 1) }
                .accessibilityLabel("Remove one \(label)")
            Text("\(value)").font(ETGFont.headline.monospacedDigit()).frame(minWidth: 24)
                .foregroundStyle(ETGColor.ink)
                .accessibilityLabel("\(value) \(label)")
            stepButton("plus", enabled: value < maximum) { onChange(value + 1) }
                .accessibilityLabel("Add one \(label)")
        }
    }

    private func stepButton(_ symbol: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(.body, weight: .semibold))
                .frame(width: 44, height: 44)
                .foregroundStyle(enabled ? ETGColor.ink : ETGColor.ruleStrong)
                .overlay(Circle().strokeBorder(enabled ? ETGColor.ink : ETGColor.rule))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

/// The server's breakdown, line for line. No arithmetic: every number shown is a field of the
/// response.
/// The server's breakdown, as the website shows it (PriceBreakdown): tickets, any discount or
/// added tax, then the payment processing fee and the convenience fees each on their own line
/// with what they are and, where taxed, the base and each GST line. No arithmetic beyond the
/// website's own: every amount is the server's, and the lines add up to the total.
struct FeeSummaryView: View {
    let fees: FeeBreakdown
    var note: String?
    /// The fee-refund rule, said before paying (off on a confirmation, where money has moved).
    var showsFeeRefundRule = true
    var totalLabel: String? = nil

    var body: some View {
        let breakdown = PriceBreakdown(fees)
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            if fees.isItemised { itemisedLines(breakdown) }
            Divider().overlay(ETGColor.rule)
            line(totalLabel ?? (fees.isItemised ? "Total" : "Total (incl. fees and taxes)"), fees.totalMinor, emphasised: true)
            if let note {
                Text(note).font(ETGFont.caption).foregroundStyle(ETGColor.muted).frame(maxWidth: .infinity, alignment: .leading)
            }
            if showsFeeRefundRule, fees.isItemised, breakdown.feesTotalMinor > 0 {
                Text(PriceBreakdown.feesNotRefunded)
                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("fees.notRefunded")
            }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
    }

    @ViewBuilder
    private func itemisedLines(_ b: PriceBreakdown) -> some View {
        ForEach(Array(b.rows.enumerated()), id: \.offset) { _, row in
            switch row.kind {
            case .tickets:
                VStack(alignment: .leading, spacing: 2) {
                    line("Tickets", row.amountMinor)
                    if !b.includedTax.isEmpty {
                        let included = b.includedTax.reduce(0) { $0 + $1.amountMinor }
                        Text(b.includedTax.allSatisfy { $0.label.uppercased().contains("GST") }
                             ? "Includes \(money(included)) GST"
                             : b.includedTax.map { "Includes \($0.label) (\(PriceBreakdown.percent($0.rateBasisPoints)))" }.joined(separator: " · "))
                            .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                    if b.includedMaintenanceMinor > 0 {
                        Text("Includes \(money(b.includedMaintenanceMinor)) maintenance charges")
                            .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                }
            case .discount: line("Discount", row.amountMinor)
            case .maintenance: line("Maintenance charges", row.amountMinor)
            case let .tax(label, rate): line("\(label) (\(PriceBreakdown.percent(rate)))", row.amountMinor)
            case .fees: line(PriceBreakdown.convenienceFeesLabel, row.amountMinor)
            }
        }
        ForEach(b.feeGroups, id: \.kind) { group in FeeGroupRow(group: group, currency: fees.currency, hint: hint(for: group)) }
    }

    private func hint(for group: PriceBreakdown.FeeGroup) -> String? {
        group.kind == .paymentFee ? PriceBreakdown.paymentFeeHint : PriceBreakdown.platformFeeHint(fees)
    }

    private func money(_ minor: Int) -> String { Formatters.money(minor: minor, currency: fees.currency) }

    private func line(_ label: String, _ minor: Int, emphasised: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
            Spacer()
            Text(minor == 0 && label == "Tickets" ? "Free"
                 : minor < 0 ? "- \(money(-minor))" : money(minor))
                .monospacedDigit()
        }
        .font(emphasised ? ETGFont.headline : ETGFont.subheadline)
        .foregroundStyle(emphasised ? ETGColor.ink : ETGColor.inkSecondary)
        .accessibilityElement(children: .combine)
    }
}

/// One fee on its own line with what it is; taxed fees open (natively) to the base amount and
/// each GST line, open by default as on the website.
private struct FeeGroupRow: View {
    let group: PriceBreakdown.FeeGroup
    let currency: String
    let hint: String?
    @State private var expanded = true

    private var label: String {
        group.kind == .paymentFee ? PriceBreakdown.paymentFeeLabel : PriceBreakdown.convenienceFeesLabel
    }

    var body: some View {
        if group.taxLines.isEmpty {
            header
        } else {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(spacing: 4) {
                    sub(PriceBreakdown.baseAmountLabel, group.baseMinor)
                    ForEach(Array(group.taxLines.enumerated()), id: \.offset) { _, tax in
                        sub(PriceBreakdown.feeTaxLabel(tax), tax.amountMinor)
                    }
                }
                .padding(.top, 4)
            } label: { header }
            .tint(ETGColor.inkSecondary)
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label)
                if let hint {
                    Text(hint).font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Spacer()
            Text(Formatters.money(minor: group.totalMinor, currency: currency)).monospacedDigit()
        }
        .font(ETGFont.subheadline)
        .foregroundStyle(ETGColor.inkSecondary)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(group.kind == .paymentFee ? "fees.payment" : "fees.convenience")
    }

    private func sub(_ label: String, _ minor: Int) -> some View {
        HStack {
            Text(label)
            Spacer()
            Text(Formatters.money(minor: minor, currency: currency)).monospacedDigit()
        }
        .font(ETGFont.caption)
        .foregroundStyle(ETGColor.muted)
        .padding(.leading, ETGSpace.md)
        .accessibilityElement(children: .combine)
    }
}

/// Reserved seating from GET /public/shows/:id/seats. Only AVAILABLE seats can be chosen.
struct SeatPicker: View {
    let model: TicketSelectionViewModel
    let currency: String

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text("Seats").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
            LoadableView(state: model.seatMap, retry: { Task { await model.loadSeatMap() } }) { map in
                if map.isOverview {
                    sectionList(map)
                } else {
                    seatGrid(map)
                }
            }
        }
    }

    /// A SECTIONED venue: choose a block, then its seats load.
    private func sectionList(_ map: SeatMap) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.sm) {
            Text("Choose a section").font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
            ForEach(map.sections) { section in
                let open = !section.isStandingZone && (section.availableCount ?? 0) > 0
                Button { Task { await model.chooseSection(section.id) } } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(section.name).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                            if let from = section.priceMinorFrom {
                                Text(Self.priceRange(from, section.priceMinorTo, currency))
                                    .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                            }
                        }
                        Spacer()
                        Text(section.isStandingZone ? "Standing" : open ? "\(section.availableCount ?? 0) left" : "Sold out")
                            .font(ETGFont.caption.weight(.semibold))
                            .foregroundStyle(open ? ETGColor.goldText : ETGColor.muted)
                        if open { Image(systemName: "chevron.right").font(.caption).foregroundStyle(ETGColor.muted) }
                    }
                    .padding(ETGSpace.lg)
                    .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
                    .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
                }
                .buttonStyle(.plain)
                .disabled(!open)
                .accessibilityIdentifier("seats.section")
            }
        }
    }

    static func priceRange(_ from: Int, _ to: Int?, _ currency: String) -> String {
        let low = Formatters.money(minor: from, currency: currency)
        guard let to, to != from else { return low }
        return "\(low) – \(Formatters.money(minor: to, currency: currency))"
    }

    private func seatGrid(_ map: SeatMap) -> some View {
                VStack(alignment: .leading, spacing: ETGSpace.md) {
                    if model.sectionId != nil {
                        Button { Task { await model.chooseSection(nil) } } label: {
                            Label("All sections", systemImage: "chevron.left").font(ETGFont.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(ETGColor.ink)
                    }
                    Text((map.focal?.label ?? "SCREEN").uppercased()).font(ETGFont.eyebrow).tracking(2).foregroundStyle(ETGColor.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .overlay(alignment: .bottom) { Capsule().fill(ETGColor.ruleStrong).frame(height: 3) }
                    ScrollView(.horizontal, showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(map.sections) { section in
                                ForEach(section.rows ?? [], id: \.label) { row in
                                    HStack(spacing: 6) {
                                        Text(row.label).font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.muted)
                                            .frame(width: 16)
                                        ForEach(row.seats) { seat in seatButton(seat, row: row, section: section, map: map) }
                                    }
                                }
                            }
                        }
                    }
                    legend(map)
                    if map.sections.contains(where: { $0.soldWhole == true }) {
                        Text("Boxes and tables are sold whole: tapping one seat selects them all.")
                            .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                    }
                }
    }

    private func seatButton(_ seat: SeatMap.Seat, row: SeatMap.Row, section: SeatMap.Section, map: SeatMap) -> some View {
        let selected = model.isSelected(seat)
        let premium = map.categories?.first { $0.id == seat.categoryId }?.colorHex != nil
        return Button { model.toggle(seat, row: row, section: section) } label: {
            // Outlines at 3:1 or better (muted / ink), and a mark on taken and chosen seats, so
            // the map doesn't rely on colour alone.
            RoundedRectangle(cornerRadius: 5)
                .fill(selected ? ETGColor.gold : seat.isSelectable ? (premium ? ETGColor.sunken : ETGColor.surface) : ETGColor.rule)
                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(selected ? ETGColor.ink : seat.isSelectable ? ETGColor.muted : .clear))
                .overlay {
                    if selected {
                        Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(ETGColor.imageFallback)
                    } else if !seat.isSelectable {
                        Image(systemName: "xmark").font(.system(size: 8)).foregroundStyle(ETGColor.muted)
                    }
                }
                .frame(width: 26, height: 26)
        }
        .buttonStyle(.plain)
        .disabled(!seat.isSelectable)
        .accessibilityLabel("Row \(row.label), seat \(seat.label)")
        .accessibilityValue([selected ? "Selected" : seat.isSelectable ? "Available" : "Unavailable",
                             map.categories?.first { $0.id == seat.categoryId }
                                .map { "\($0.name), \(Formatters.money(minor: $0.priceMinor, currency: currency))" }]
                                .compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func legend(_ map: SeatMap) -> some View {
        VStack(alignment: .leading, spacing: ETGSpace.xs) {
            HStack(spacing: ETGSpace.lg) {
                swatch(ETGColor.surface, "Available")
                swatch(ETGColor.gold, "Selected")
                swatch(ETGColor.rule, "Taken")
            }
            ForEach(map.categories ?? []) { category in
                Text("\(category.name) · \(Formatters.money(minor: category.priceMinor, currency: currency))")
                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
            }
        }
        .font(ETGFont.caption)
    }

    private func swatch(_ color: Color, _ label: String) -> some View {
        HStack(spacing: 4) {
            RoundedRectangle(cornerRadius: 3).fill(color).frame(width: 12, height: 12)
                .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(ETGColor.muted))
                .accessibilityHidden(true)
            Text(label).foregroundStyle(ETGColor.muted)
        }
    }
}
