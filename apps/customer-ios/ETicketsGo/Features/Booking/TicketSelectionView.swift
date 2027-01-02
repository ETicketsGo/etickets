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
    /// Add-ons and bundles on offer (GET /public/events/:id/addons, /bundles), and how many of each.
    private(set) var addOns: [EventAddOn] = []
    private(set) var bundles: [EventBundle] = []
    private(set) var addOnQuantities: [String: Int] = [:]
    private(set) var bundleQuantities: [String: Int] = [:]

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

    // MARK: Add-ons and bundles

    /// Offered as on the website and Android: not for a seated date (its seats are chosen on the
    /// map, which has no add-on step), nor once the event has ended.
    var offersExtras: Bool { !isSeated && event.ended != true }

    /// Every ticket on this date is gone: bundles are hidden, as on the website.
    var dateSoldOut: Bool {
        guard let session, session.seatBased != true, !session.ticketTypes.isEmpty else { return false }
        return session.ticketTypes.allSatisfy { $0.available <= 0 }
    }

    /// The bundles shown for the chosen date.
    var shownBundles: [EventBundle] { dateSoldOut ? [] : bundles }

    var addOnLines: [AddOnLine] { offersExtras ? ExtrasPricing.addOnLines(addOns, addOnQuantities) : [] }
    var bundleLines: [BundleLine] { offersExtras ? ExtrasPricing.bundleLines(shownBundles, bundleQuantities) : [] }
    var addOnCount: Int { addOnLines.reduce(0) { $0 + $1.quantity } }
    var bundleCount: Int { bundleLines.reduce(0) { $0 + $1.quantity } }

    /// Tickets, add-ons or bundles: any one is a cart worth pricing and booking (the API needs
    /// at least one line overall).
    var hasCart: Bool { !items.isEmpty || addOnCount > 0 || bundleCount > 0 }

    /// A paid extra is a paid sale. It is not offered where paid tickets can't be sold in the app
    /// (an online event: App Store 3.1.3(d)) or while the organizer's payments aren't set up.
    func extraSellable(priceMinor: Int) -> Bool {
        priceMinor <= 0 || (InAppPurchasePolicy.paidTicketsSellable(attendanceMode: event.attendanceMode) && !event.paidSalesBlocked)
    }

    func cap(_ addOn: EventAddOn) -> Int { extraSellable(priceMinor: addOn.priceMinor) ? addOn.maxChoosable : 0 }
    func cap(_ bundle: EventBundle) -> Int { extraSellable(priceMinor: bundle.priceFromMinor) ? bundle.maxChoosable : 0 }

    func quantity(_ addOn: EventAddOn) -> Int { addOnQuantities[addOn.id] ?? 0 }
    func quantity(_ bundle: EventBundle) -> Int { bundleQuantities[bundle.id] ?? 0 }

    func setQuantity(_ addOn: EventAddOn, _ value: Int) {
        addOnQuantities[addOn.id] = min(max(0, value), cap(addOn))
        selectionChanged()
    }

    func setQuantity(_ bundle: EventBundle, _ value: Int) {
        bundleQuantities[bundle.id] = min(max(0, value), cap(bundle))
        selectionChanged()
    }

    /// Reads what the organizer offers. A failure or an older server offers nothing: the tickets
    /// can still be bought.
    func loadExtras() async {
        guard offersExtras else { addOns = []; bundles = []; return }
        async let a = try? repository.addOns(eventId: event.id)
        async let b = try? repository.bundles(eventId: event.id)
        let (loadedAddOns, loadedBundles) = await (a, b)
        // A failed or cancelled load keeps what is on screen and the customer's choices.
        guard !Task.isCancelled else { return }
        let currency = session?.ticketTypes.first?.currency
        if let loadedAddOns {
            addOns = loadedAddOns.filter { $0.currency == (currency ?? $0.currency) }
            // Drop choices for anything no longer offered, and clamp to what is left (sold out → 0),
            // so a quantity the customer can no longer change never reaches the order.
            addOnQuantities = addOnQuantities.reduce(into: [:]) { kept, entry in
                guard let addOn = addOns.first(where: { $0.id == entry.key }) else { return }
                let quantity = min(entry.value, cap(addOn))
                if quantity > 0 { kept[entry.key] = quantity }
            }
        }
        if let loadedBundles {
            bundles = loadedBundles.filter { $0.currency == (currency ?? $0.currency) }
            bundleQuantities = bundleQuantities.reduce(into: [:]) { kept, entry in
                guard let bundle = bundles.first(where: { $0.id == entry.key }) else { return }
                let quantity = min(entry.value, cap(bundle))
                if quantity > 0 { kept[entry.key] = quantity }
            }
        }
    }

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
        let items = self.items, coupon = couponCode, addOns = addOnLines, bundles = bundleLines, session = sessionId
        guard hasCart else { quote = .idle; return }
        quote = .loading
        do {
            let result = try await repository.quote(QuoteBody(eventSessionId: sessionId, items: items, couponCode: coupon,
                                                              addOns: addOns.isEmpty ? nil : addOns,
                                                              bundles: bundles.isEmpty ? nil : bundles))
            // Moved on while we waited.
            guard session == sessionId, items == self.items, coupon == couponCode, addOns == addOnLines,
                  bundles == bundleLines else { return }
            quote = .loaded(result)
        } catch is CancellationError {
        } catch {
            quote = .failed(error.userMessage)
        }
    }

    /// The buyer details sent with a booking: the account's own. A phone-only account has no
    /// email and is not asked for one (owner decision 2026-12-24): the field is left out and the
    /// server fills it from the account, whose tickets and receipts are then read in My Tickets.
    nonisolated static func buyer(_ user: AuthenticatedUser) -> (name: String?, email: String?) {
        let name = user.fullName.trimmingCharacters(in: .whitespacesAndNewlines)
        let email = user.email?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (name.count >= 2 ? name : nil, email?.isEmpty == false ? email : nil)
    }

    /// POST /bookings. Disabled while in flight, so a double tap cannot send twice; the
    /// idempotency key makes a network retry safe as well.
    /// Every chosen tier may be sold in the app (InAppPurchasePolicy). The steppers already stop
    /// at zero for the others; this also covers seats, whose tier comes from the seat map.
    var selectionSellable: Bool {
        let types = Dictionary(event.sessions.flatMap(\.ticketTypes).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ticketsOK = items.allSatisfy { item in types[item.ticketTypeId].map { InAppPurchasePolicy.sellable($0, in: event) }
            ?? InAppPurchasePolicy.paidTicketsSellable(attendanceMode: event.attendanceMode) }
        let addOnsOK = addOnLines.allSatisfy { line in addOns.first { $0.id == line.addOnId }.map { extraSellable(priceMinor: $0.priceMinor) } ?? false }
        let bundlesOK = bundleLines.allSatisfy { line in bundles.first { $0.id == line.bundleId }.map { extraSellable(priceMinor: $0.priceFromMinor) } ?? false }
        return ticketsOK && addOnsOK && bundlesOK
    }

    func reserve(buyer: AuthenticatedUser) async {
        guard !isReserving, hasCart else { return }
        guard selectionSellable else {
            reserveError = InAppPurchasePolicy.onlineUnavailableMessage
            return
        }
        let details = Self.buyer(buyer)
        isReserving = true
        reserveError = nil
        defer { isReserving = false }
        let body = unsettledRequest ?? CreateBookingBody(
            eventSessionId: sessionId, items: items, buyerName: details.name,
            buyerEmail: details.email, paymentMethod: paymentMethod, couponCode: appliedCoupon,
            addOns: addOnLines.isEmpty ? nil : addOnLines, bundles: bundleLines.isEmpty ? nil : bundleLines)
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
            // An add-on or bundle may be what ran out: re-read them too.
            if !addOns.isEmpty || !bundles.isEmpty { await loadExtras() }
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
        bundleQuantities = [:]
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
        // A purchase step: its own Reserve bar is the only bar at the bottom (as in Apple's
        // own buying flows), which on a 4.7" iPhone gives the tickets back a quarter of the screen.
        .toolbar(.hidden, for: .tabBar)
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
                    SeatPicker(model: model, currency: model.session?.ticketTypes.first?.currency ?? event.marketCurrency)
                } else {
                    ticketTypes(model)
                    extras(model)
                }

                if model.hasCart {
                    VStack(alignment: .leading, spacing: ETGSpace.md) {
                        Text("Summary").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
                        LoadableView(state: model.quote, retry: { Task { await model.refreshQuote() } }) { quote in
                            FeeSummaryView(fees: quote.fees, note: "Estimated. Your total is confirmed when you reserve.",
                                           itemsLabel: ExtrasPricing.itemsLabel(hasAddOns: model.addOnCount > 0, hasBundles: model.bundleCount > 0))
                        }
                    }
                }

                if model.hasCart {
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
        .task(id: "\(model.sessionId)|\(model.items.hashValue)|\(model.addOnLines.hashValue)|\(model.bundleLines.hashValue)|\(model.couponCode ?? "")") {
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            await model.refreshQuote()
        }
        .task(id: model.sessionId) { await model.loadSeatMap() }
        .task(id: "extras|\(model.sessionId)") { await model.loadExtras() }
        .fullScreenCover(item: Binding(get: { model.reserved.map(ReservedBooking.init) }, set: { if $0 == nil { model.clearReservation() } })) { reserved in
            NavigationStack {
                CheckoutView(created: reserved.booking, title: event.title,
                             itemsLabel: ExtrasPricing.itemsLabel(hasAddOns: model.addOnCount > 0, hasBundles: model.bundleCount > 0)) { outcome in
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
                            Text(PriceDisplay.ticketText(type, mode: event.priceDisplayMode))
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                        }
                        if let reason = EventDetailView.unavailableReason(type, event, timeZone: model.session?.timeZone ?? event.timeZone) {
                            Text(reason).font(ETGFont.caption.weight(.semibold))
                                .foregroundStyle(type.available == 0 ? ETGColor.critical : ETGColor.muted)
                        } else if let badge = type.availabilityBadge?.text {
                            Text(badge).font(ETGFont.caption).foregroundStyle(ETGColor.goldText)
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

    /// "Reserve 2 tickets", "Reserve 2 tickets, 1 add-on", "Reserve 1 bundle".
    static func reserveTitle(_ model: TicketSelectionViewModel) -> String {
        guard model.hasCart else { return "Choose tickets" }
        let parts = [
            model.ticketCount > 0 ? "\(model.ticketCount) \(model.ticketCount == 1 ? "ticket" : "tickets")" : nil,
            model.addOnCount > 0 ? "\(model.addOnCount) \(model.addOnCount == 1 ? "add-on" : "add-ons")" : nil,
            model.bundleCount > 0 ? "\(model.bundleCount) \(model.bundleCount == 1 ? "bundle" : "bundles")" : nil,
        ].compactMap { $0 }
        return "Reserve " + parts.joined(separator: ", ")
    }

    /// "Enhance your experience" and "Bundles & deals", as on the website and Android. Nothing at
    /// all when the organizer offers none.
    @ViewBuilder
    private func extras(_ model: TicketSelectionViewModel) -> some View {
        let mode = event.priceDisplayMode
        if PriceDisplay.isAllIn(mode) {
            Text(model.addOns.isEmpty && model.shownBundles.isEmpty ? PriceDisplay.allInNote : ExtrasPricing.allInNoteWithExtras)
                .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
        }
        if model.offersExtras, !model.addOns.isEmpty {
            VStack(alignment: .leading, spacing: ETGSpace.md) {
                Text("Enhance your experience").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                    .accessibilityAddTraits(.isHeader)
                ForEach(model.addOns) { addOn in
                    extraRow(name: addOn.name,
                             price: ExtrasPricing.priceText(minor: addOn.priceMinor, currency: addOn.currency, mode: mode),
                             details: [addOn.description],
                             status: addOn.soldOut == true ? "Sold out"
                                 : model.extraSellable(priceMinor: addOn.priceMinor) ? nil : InAppPurchasePolicy.tierUnavailable,
                             value: model.quantity(addOn), maximum: model.cap(addOn)) { model.setQuantity(addOn, $0) }
                }
            }
            .accessibilityIdentifier("booking.addOns")
        }
        if model.offersExtras, !model.shownBundles.isEmpty {
            VStack(alignment: .leading, spacing: ETGSpace.md) {
                Text("Bundles & deals").font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                    .accessibilityAddTraits(.isHeader)
                ForEach(model.shownBundles) { bundle in
                    extraRow(name: bundle.name,
                             price: ExtrasPricing.priceText(minor: bundle.priceFromMinor, currency: bundle.currency, mode: mode),
                             details: [bundle.description, bundle.includesText],
                             highlight: ExtrasPricing.saveText(bundle, mode: mode),
                             status: model.extraSellable(priceMinor: bundle.priceFromMinor) ? nil : InAppPurchasePolicy.tierUnavailable,
                             value: model.quantity(bundle), maximum: model.cap(bundle)) { model.setQuantity(bundle, $0) }
                }
            }
            .accessibilityIdentifier("booking.bundles")
        }
    }

    private func extraRow(name: String, price: String, details: [String?], highlight: String? = nil, status: String?,
                          value: Int, maximum: Int, onChange: @escaping (Int) -> Void) -> some View {
        AdaptiveStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(ETGFont.headline).foregroundStyle(ETGColor.ink)
                if status == nil {
                    Text(price).font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                }
                ForEach(details.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }, id: \.self) { line in
                    Text(line).font(ETGFont.caption).foregroundStyle(ETGColor.inkSecondary)
                }
                if let highlight, status == nil {
                    Text(highlight).font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.success)
                }
                if let status {
                    Text(status).font(ETGFont.caption.weight(.semibold)).foregroundStyle(ETGColor.muted)
                }
            }
            Spacer(minLength: 0)
            if maximum > 0 {
                QuantityStepper(value: value, maximum: maximum, label: name, onChange: onChange)
            }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .overlay(RoundedRectangle(cornerRadius: ETGRadius.card).strokeBorder(ETGColor.rule))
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
                Button {
                    guard let user = container.auth.user else { return }
                    Task { await model.reserve(buyer: user) }
                } label: {
                    HStack(spacing: ETGSpace.sm) {
                        if model.isReserving { ProgressView().tint(ETGColor.onAction) }
                        Text(Self.reserveTitle(model))
                    }
                }
                .buttonStyle(.etgPrimary)
                .disabled(!model.hasCart || model.isReserving || model.quote.value == nil)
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
    /// What the subtotal covers: "Tickets", or "Tickets and add-ons" etc. when extras are in it.
    var itemsLabel = "Tickets"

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
                    line(itemsLabel, row.amountMinor, freeWhenZero: true)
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

    private func line(_ label: String, _ minor: Int, emphasised: Bool = false, freeWhenZero: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
            Spacer()
            Text(minor == 0 && freeWhenZero ? "Free"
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
                                Text(Self.priceRange(from, section.priceMinorTo, currency, map: map))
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

    /// A section's price span as the seat map shows prices: all-in with "incl. fees" in an all-in
    /// market (#785), "Price shown at checkout" when there is no all-in figure for the lowest price.
    static func priceRange(_ from: Int, _ to: Int?, _ currency: String, map: SeatMap) -> String {
        let mode = map.priceDisplayMode, table = map.allInPriceMinorByPrice
        guard let low = PriceDisplay.seatPrice(faceMinor: from, mode: mode, table: table) else {
            return PriceDisplay.priceAtCheckout
        }
        var text = Formatters.money(minor: low, currency: currency)
        if let to, to != from, let high = PriceDisplay.seatPrice(faceMinor: to, mode: mode, table: table) {
            text += " – \(Formatters.money(minor: high, currency: currency))"
        }
        return PriceDisplay.isAllIn(mode) && low > 0 ? text + " incl. fees" : text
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
                                .map { "\($0.name), \(PriceDisplay.seatPriceText(faceMinor: $0.priceMinor, currency: currency, map: map))" }]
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
                Text("\(category.name) · \(PriceDisplay.seatPriceText(faceMinor: category.priceMinor, currency: currency, map: map))")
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
