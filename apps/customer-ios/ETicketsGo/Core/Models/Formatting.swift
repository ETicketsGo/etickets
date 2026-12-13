import Foundation

/// Display formatting. Money arrives as integer minor units plus an ISO currency code;
/// the device locale decides how it reads.
enum Formatters {
    /// The platform's rule (packages/shared-types format.ts `money`), so the app, the website
    /// and the receipt print the same figure: the locale follows the CURRENCY (en-IN for INR,
    /// en-US otherwise), not the phone. INR drops paise only when there are none (₹799, but
    /// ₹355.22); every other currency always shows its sub-unit ($12.00), so $9.99 and $10.00
    /// never collapse to the same "$10".
    static func money(minor: Int, currency: String, locale: Locale? = nil) -> String {
        let digits = minorDigits(for: currency)
        let amount = Decimal(minor) / pow(10, digits)
        let isINR = currency.uppercased() == "INR"
        let whole = digits == 0 || minor % Int(truncating: pow(10, digits) as NSDecimalNumber) == 0
        let shown = isINR && whole ? 0 : digits
        let resolved = locale ?? Locale(identifier: isINR ? "en_IN" : "en_US")
        let text = amount.formatted(.currency(code: currency).locale(resolved).precision(.fractionLength(shown)))
        // iOS 17's en-IN data puts a space after the symbol ("₹ 799"); iOS 26 and the website
        // (Intl en-IN) print "₹799". Drop any space directly after a leading symbol.
        guard let first = text.first, !first.isNumber, first != "-" else { return text }
        var chars = Array(text)
        if chars.count > 1, chars[1].isWhitespace { chars.remove(at: 1) }
        return String(chars)
    }

    /// "From ₹350", or "Free" when the cheapest ticket costs nothing.
    static func fromPrice(minor: Int?, currency: String, locale: Locale? = nil) -> String? {
        guard let minor else { return nil }
        if minor == 0 { return "Free" }
        return "From \(money(minor: minor, currency: currency, locale: locale))"
    }

    /// "Sat 7 Nov, 7:30 pm" in the venue's zone, the storefront's style (DESIGN-SYSTEM.md §9:
    /// short day names, day before month, lower-case am/pm) — the time printed on the ticket,
    /// wherever the customer is. When the venue's zone differs from the device's, it is named
    /// ("7:30 pm IST", "8:00 am MST"). `locale` is kept for callers; the format is the platform's.
    static func eventDate(_ date: Date, timeZone: String?, locale: Locale = .current, deviceZone: TimeZone = .current) -> String {
        let parts = dayAndTime(date, timeZone: timeZone, locale: locale, deviceZone: deviceZone)
        return "\(parts.day), \(parts.time)"
    }

    static func dayAndTime(_ date: Date, timeZone: String?, locale: Locale = .current, deviceZone: TimeZone = .current) -> (day: String, time: String) {
        let zone = venueZone(timeZone, deviceZone: deviceZone)
        var time = format(date, "h:mm a", zone)
        if let suffix = zoneSuffix(zone, at: date, locale: locale, deviceZone: deviceZone) { time += " \(suffix)" }
        return (format(date, "EEE d MMM", zone), time)
    }

    static func time(_ date: Date, timeZone: String?, namingZone: Bool = true, locale: Locale = .current, deviceZone: TimeZone = .current) -> String {
        guard !namingZone else { return dayAndTime(date, timeZone: timeZone, locale: locale, deviceZone: deviceZone).time }
        return format(date, "h:mm a", venueZone(timeZone, deviceZone: deviceZone))
    }

    private static func format(_ date: Date, _ pattern: String, _ zone: TimeZone) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = zone
        formatter.amSymbol = "am"
        formatter.pmSymbol = "pm"
        formatter.dateFormat = pattern
        return formatter.string(from: date)
    }

    /// "Times in GMT+5:30" when the venue's clock differs from the device's — said once for a
    /// list of times instead of on every row.
    static func zoneNote(_ timeZone: String?, at date: Date, locale: Locale = .current, deviceZone: TimeZone = .current) -> String? {
        zoneSuffix(venueZone(timeZone, deviceZone: deviceZone), at: date, locale: locale, deviceZone: deviceZone).map { "Times in \($0)" }
    }

    /// The venue's zone, or the device's when the API sent none or an unknown identifier.
    static func venueZone(_ identifier: String?, deviceZone: TimeZone = .current) -> TimeZone {
        identifier.flatMap(TimeZone.init(identifier:)) ?? deviceZone
    }

    private static func style(_ zone: TimeZone, _ locale: Locale) -> Date.FormatStyle {
        var style = Date.FormatStyle(locale: locale)
        style.timeZone = zone
        return style
    }

    /// The zone's short name: "IST" for India (iOS would say "GMT+5:30"), else its abbreviation
    /// ("MST", "EST"), as the website prints it.
    private static func zoneSuffix(_ zone: TimeZone, at date: Date, locale: Locale, deviceZone: TimeZone) -> String? {
        guard zone.secondsFromGMT(for: date) != deviceZone.secondsFromGMT(for: date) else { return nil }
        if ["Asia/Kolkata", "Asia/Calcutta"].contains(zone.identifier) { return "IST" }
        return zone.abbreviation(for: date)
    }

    static func runtime(_ minutes: Int?) -> String? {
        guard let minutes, minutes > 0 else { return nil }
        return minutes >= 60 ? "\(minutes / 60)h \(minutes % 60)m" : "\(minutes)m"
    }

    /// The API sends categories as slugs ("live-music"); show them as words.
    static func category(_ slug: String) -> String {
        slug.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ").capitalized
    }

    private static func minorDigits(for currency: String) -> Int {
        ["JPY", "KRW", "VND", "CLP"].contains(currency.uppercased()) ? 0 : 2
    }
}
