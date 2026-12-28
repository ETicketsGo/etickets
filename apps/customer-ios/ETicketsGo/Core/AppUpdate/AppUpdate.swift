import Foundation
import Observation

/// GET /public/app-config?platform=ios (apps/api/src/admin/app-versions.controller.ts). Every field
/// may be null: nothing configured. `latestVersion` is the version confirmed live in the store.
struct AppVersionConfig: Decodable, Sendable, Equatable {
    var minimumSupportedVersion: String? = nil
    var latestVersion: String? = nil
    var storeUrl: String? = nil
    var mandatoryEnabled: Bool? = nil
    var message: String? = nil
}

enum UpdateDecision: Equatable, Sendable {
    case none
    /// Below the minimum with the kill switch on: a full screen with no way past it.
    case blocked(storeURL: URL, message: String?)
    /// A newer version is in the store; "Not now" is remembered for that version.
    case optional(latestVersion: String, storeURL: URL, message: String?)
}

/// Whether this build must (or may) update. Pure, and safe by default: anything unclear (missing
/// fields, a version that is not x.y.z, no https store link) is `.none`, so a broken or half-set-up
/// response can never lock a customer out. Port of apps/customer-mobile/src/services/app-version.ts.
enum AppUpdatePolicy {
    static func parse(_ version: String?) -> [Int]? {
        guard let s = version?.trimmingCharacters(in: .whitespaces),
              s.range(of: #"^\d{1,4}\.\d{1,4}\.\d{1,4}$"#, options: .regularExpression) != nil else { return nil }
        return s.split(separator: ".").compactMap { Int($0) }
    }

    /// Negative when a < b, 0 when equal, positive when a > b; nil when either is not x.y.z.
    static func compare(_ a: String?, _ b: String?) -> Int? {
        guard let x = parse(a), let y = parse(b) else { return nil }
        for i in 0..<3 where x[i] != y[i] { return x[i] - y[i] }
        return 0
    }

    /// Only a web link may be opened from a server-supplied value.
    static func safeStoreURL(_ raw: String?) -> URL? {
        guard let s = raw?.trimmingCharacters(in: .whitespaces), s.lowercased().hasPrefix("https://"),
              !s.contains(where: \.isWhitespace), let url = URL(string: s), url.host != nil else { return nil }
        return url
    }

    static func decide(current: String?, config: AppVersionConfig, dismissed: String? = nil) -> UpdateDecision {
        guard parse(current) != nil, let store = safeStoreURL(config.storeUrl) else { return .none }
        let message = config.message?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        if config.mandatoryEnabled == true, let minimum = config.minimumSupportedVersion, let latest = config.latestVersion,
           let belowMin = compare(current, minimum), belowMin < 0,
           // Block only when the store really has a version that meets the minimum.
           let storeMeetsMin = compare(latest, minimum), storeMeetsMin >= 0 {
            return .blocked(storeURL: store, message: message)
        }
        if let latest = config.latestVersion?.trimmingCharacters(in: .whitespaces),
           let belowLatest = compare(current, latest), belowLatest < 0, dismissed != latest {
            return .optional(latestVersion: latest, storeURL: store, message: message)
        }
        return .none
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// Asks the API at launch and on return to the foreground (at most every 6 hours, every return
/// while blocked, so lifting the kill switch releases the app at once). Never throws: a failed
/// check leaves the last decision as it was.
@MainActor
@Observable
final class AppUpdateChecker {
    private(set) var decision: UpdateDecision = .none
    @ObservationIgnored private let fetch: (@Sendable () async throws -> AppVersionConfig)?
    @ObservationIgnored private let currentVersion: String?
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var lastCheckedAt: Date?
    @ObservationIgnored private var inFlight = false
    static let checkEvery: TimeInterval = 6 * 60 * 60
    private static let dismissedKey = "etg.update.dismissedVersion"

    /// `fetch` nil (MOCK) means the app never asks and never prompts.
    init(fetch: (@Sendable () async throws -> AppVersionConfig)?,
         currentVersion: String? = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
         defaults: UserDefaults = .standard) {
        self.fetch = fetch
        self.currentVersion = currentVersion
        self.defaults = defaults
    }

    func check(force: Bool = false, now: Date = .now) async {
        guard let fetch, !inFlight else { return }
        let due = force || isBlocked || lastCheckedAt.map { now.timeIntervalSince($0) >= Self.checkEvery } ?? true
        guard due else { return }
        inFlight = true
        defer { inFlight = false }
        guard let config = try? await fetch() else { return }
        lastCheckedAt = now
        decision = AppUpdatePolicy.decide(current: currentVersion, config: config,
                                          dismissed: defaults.string(forKey: Self.dismissedKey))
    }

    func dismissOptional() {
        guard case let .optional(latest, _, _) = decision else { return }
        defaults.set(latest, forKey: Self.dismissedKey)
        decision = .none
    }

    var isBlocked: Bool { if case .blocked = decision { true } else { false } }
}
