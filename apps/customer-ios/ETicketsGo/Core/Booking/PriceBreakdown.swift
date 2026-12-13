import Foundation

/// The website's price breakdown (packages/web-kit/src/price-breakdown.ts `priceBreakdown`,
/// `feeParts`, `feeGroupsFor`, `platformFeeTerms`), so a buyer sees the same lines in the app:
/// the tickets, any discount, tax added on top, then each fee on its own line — the payment
/// processing fee (the card or UPI network's) apart from the platform's convenience fees — each
/// with its own share of the GST, named as the invoice names it. The rows always add up to the
/// total; tax already inside the ticket price is disclosed, never added.
struct PriceBreakdown: Equatable, Sendable {
    enum RowKind: Equatable, Sendable { case tickets, discount, maintenance, tax(label: String, rateBasisPoints: Int), fees }

    struct Row: Equatable, Sendable {
        let kind: RowKind
        /// Signed: a discount subtracts.
        let amountMinor: Int
    }

    struct FeeTax: Equatable, Sendable {
        /// nil when the stored lines don't account for the fee tax: one line at the combined rate.
        let label: String?
        let rateBasisPoints: Int
        let amountMinor: Int
    }

    struct FeeGroup: Equatable, Sendable {
        enum Kind: Equatable, Sendable { case paymentFee, platformFee }
        let kind: Kind
        let baseMinor: Int
        let taxLines: [FeeTax]
        let totalMinor: Int
    }

    /// Rows above the fees (tickets, discount, maintenance, added ticket tax), then `fees` as
    /// groups, or one undivided `.fees` row when the parts can't be known.
    let rows: [Row]
    let feeGroups: [FeeGroup]
    /// Tax already inside the ticket price.
    let includedTax: [TaxLine]
    let includedMaintenanceMinor: Int
    let totalMinor: Int

    var feesTotalMinor: Int { feeGroups.reduce(0) { $0 + $1.totalMinor } + rows.filter { $0.kind == .fees }.reduce(0) { $0 + $1.amountMinor } }

    init(_ quote: FeeBreakdown) {
        let storedFeeTax = quote.taxLines.filter { $0.basis == "FEES" }
        let addedFeeTax = storedFeeTax.filter { $0.inclusive == false }.reduce(0) { $0 + $1.amountMinor }
        let feeTaxRate = quote.feeTaxRateBasisPoints ?? storedFeeTax.reduce(0) { $0 + $1.rateBasisPoints }
        let feesAllIn = quote.customerFeeInclusiveMinor ?? (quote.customerFeeMinor + addedFeeTax)

        // Lines that don't say whether they were added: added only if adding them reaches the total.
        let declared = quote.taxLines.filter { $0.inclusive != nil }
        let undeclared = quote.taxLines.filter { $0.inclusive == nil }
        let added = quote.maintenanceTreatment == "ADDED_TO_TICKET_PRICE"
        let maintenance = quote.maintenanceMinor ?? 0
        let withoutUndeclared = quote.subtotalMinor - quote.discountMinor + feesAllIn + (added ? maintenance : 0)
            + declared.filter { $0.inclusive == false && $0.basis != "FEES" }.reduce(0) { $0 + $1.amountMinor }
        let undeclaredSum = undeclared.reduce(0) { $0 + $1.amountMinor }
        let undeclaredAdded = undeclaredSum > 0 && withoutUndeclared + undeclaredSum == quote.totalMinor
        let resolved = declared + undeclared.map {
            TaxLine(label: $0.label, rateBasisPoints: $0.rateBasisPoints, baseMinor: $0.baseMinor, amountMinor: $0.amountMinor,
                    basis: $0.basis, inclusive: !undeclaredAdded)
        }
        let ticketTax = resolved.filter { $0.basis != "FEES" }

        var rows = [Row(kind: .tickets, amountMinor: quote.subtotalMinor)]
        if quote.discountMinor > 0 { rows.append(Row(kind: .discount, amountMinor: -quote.discountMinor)) }
        if maintenance > 0, added { rows.append(Row(kind: .maintenance, amountMinor: maintenance)) }
        for tax in ticketTax where tax.inclusive == false {
            rows.append(Row(kind: .tax(label: tax.label, rateBasisPoints: tax.rateBasisPoints), amountMinor: tax.amountMinor))
        }

        var groups: [FeeGroup] = []
        if let parts = Self.feeParts(quote, feesAllIn: feesAllIn) {
            let named = Self.mergeByRate(resolved.filter { $0.basis == "FEES" })
            let feeTax: [FeeTax] = parts.tax <= 0 ? [] :
                (!named.isEmpty && named.reduce(0) { $0 + $1.amountMinor } == parts.tax
                    ? named.map { FeeTax(label: $0.label, rateBasisPoints: $0.rateBasisPoints, amountMinor: $0.amountMinor) }
                    : [FeeTax(label: nil, rateBasisPoints: feeTaxRate, amountMinor: parts.tax)])
            groups = Self.groups(payment: parts.payment, booking: parts.booking, taxLines: feeTax)
        } else if feesAllIn > 0 {
            rows.append(Row(kind: .fees, amountMinor: feesAllIn))
        }

        self.rows = rows
        feeGroups = groups
        includedTax = Self.mergeByRate(ticketTax.filter { $0.inclusive == true })
        includedMaintenanceMinor = maintenance > 0 && !added ? maintenance : 0
        totalMinor = quote.totalMinor
    }

    private static func feeParts(_ q: FeeBreakdown, feesAllIn: Int) -> (payment: Int, booking: Int, tax: Int)? {
        let full = q.bookingFeeMinor + q.paymentFeeMinor
        let share = q.customerFeeMinor
        guard share >= 0, share <= feesAllIn else { return nil }
        let payment = full <= 0 ? 0 : share == full ? q.paymentFeeMinor
            : Int((Double(q.paymentFeeMinor * share) / Double(full)).rounded())
        return (payment, share - payment, feesAllIn - share)
    }

    private static func groups(payment: Int, booking: Int, taxLines: [FeeTax]) -> [FeeGroup] {
        let base = payment + booking
        var paymentTax: [FeeTax] = [], platformTax: [FeeTax] = []
        for tax in taxLines {
            let share = base > 0 ? Int((Double(tax.amountMinor * payment) / Double(base)).rounded()) : 0
            paymentTax.append(FeeTax(label: tax.label, rateBasisPoints: tax.rateBasisPoints, amountMinor: share))
            platformTax.append(FeeTax(label: tax.label, rateBasisPoints: tax.rateBasisPoints, amountMinor: tax.amountMinor - share))
        }
        func group(_ kind: FeeGroup.Kind, _ base: Int, _ lines: [FeeTax]) -> FeeGroup {
            let listed = lines.filter { $0.amountMinor != 0 }
            return FeeGroup(kind: kind, baseMinor: base, taxLines: listed, totalMinor: base + listed.reduce(0) { $0 + $1.amountMinor })
        }
        return [group(.paymentFee, payment, paymentTax), group(.platformFee, booking, platformTax)].filter { $0.totalMinor > 0 }
    }

    private static func mergeByRate(_ lines: [TaxLine]) -> [TaxLine] {
        var order: [String] = [], merged: [String: TaxLine] = [:]
        for line in lines {
            let key = "\(line.label)|\(line.rateBasisPoints)"
            if let seen = merged[key] {
                merged[key] = TaxLine(label: seen.label, rateBasisPoints: seen.rateBasisPoints, baseMinor: seen.baseMinor + line.baseMinor,
                                      amountMinor: seen.amountMinor + line.amountMinor, basis: seen.basis, inclusive: seen.inclusive)
            } else { order.append(key); merged[key] = line }
        }
        return order.compactMap { merged[$0] }
    }

    // MARK: Words (packages/i18n storefront.json)

    static let paymentFeeLabel = "Payment processing fee"
    static let paymentFeeHint = "Charged by the payment network, not ETicketsGo"
    static let convenienceFeesLabel = "Convenience fees"
    static let baseAmountLabel = "Base amount"
    static let feesNotRefunded = "If you cancel, the fees are not refunded. If the organizer cancels the event, you get everything back."

    /// "IGST @ 18%", "GST on fees (18%)", or "Tax on fees".
    static func feeTaxLabel(_ tax: FeeTax) -> String {
        let rate = percent(tax.rateBasisPoints)
        guard let label = tax.label else { return tax.rateBasisPoints > 0 ? "GST on fees (\(rate))" : "Tax on fees" }
        let names = ["IGST": "Integrated GST (IGST)", "CGST": "Central GST (CGST)", "SGST": "State GST (SGST)", "UTGST": "Union Territory GST (UTGST)"]
        return "\(names[label.trimmingCharacters(in: .whitespaces).uppercased()] ?? label) @ \(rate)"
    }

    /// 1800 → "18%", 250 → "2.5%".
    static func percent(_ basisPoints: Int) -> String {
        String(format: "%g%%", Double(basisPoints) / 100)
    }

    /// "5% of the tickets + $1.00 per ticket, for 2 tickets", when the stored terms explain the fee.
    static func platformFeeHint(_ quote: FeeBreakdown) -> String? {
        guard let b = quote.platformFeeBreakdown, b.limitApplied == nil,
              b.percentPartMinor + b.fixedPartMinor == quote.bookingFeeMinor,
              quote.customerFeeMinor == quote.bookingFeeMinor + quote.paymentFeeMinor else { return nil }
        let count = "for \(b.ticketCount) ticket\(b.ticketCount == 1 ? "" : "s")"
        let perTicket = Formatters.money(minor: b.fixedPerTicketMinor, currency: quote.currency)
        if b.type == "FIXED_PER_TICKET" { return "\(perTicket) per ticket, \(count)" }
        return "\(percent(b.percentBps)) of the tickets + \(perTicket) per ticket, \(count)"
    }
}
