import SwiftUI

@main
struct ETicketsGoApp: App {
    /// Receives the APNs device token; inert while PUSH_ENABLED = NO.
    @UIApplicationDelegateAdaptor(ETGAppDelegate.self) private var appDelegate
    @State private var container = AppContainer.make(for: .load())
    @State private var router = AppRouter()

    init() {
        BrandFonts.register()
        // Navigation and tab bar titles in the brand faces too.
        let title = UIFont(name: "BricolageGrotesque-Bold", size: 17) ?? .boldSystemFont(ofSize: 17)
        let large = UIFont(name: "BricolageGrotesque-Bold", size: 32) ?? .boldSystemFont(ofSize: 32)
        let ink = UIColor(hex: 0x16130F)
        UINavigationBar.appearance().titleTextAttributes = [.font: UIFontMetrics(forTextStyle: .headline).scaledFont(for: title), .foregroundColor: ink]
        UINavigationBar.appearance().largeTitleTextAttributes = [.font: UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: large), .foregroundColor: ink]
        if let tabFont = UIFont(name: "Inter-Medium", size: 11) {
            UITabBarItem.appearance().setTitleTextAttributes([.font: tabFont], for: .normal)
        }
    }

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environment(container)
                .environment(router)
                // At the window, so a link still lands while a sheet or cover is showing.
                .onOpenURL { openedWith($0) }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    if let url = activity.webpageURL { openedWith(url) }
                }
                #if DEBUG
                // Debug only: `-ETGOpenURL <url>` behaves as if the app was opened with that link.
                .task {
                    let args = ProcessInfo.processInfo.arguments
                    if let i = args.firstIndex(of: "-ETGOpenURL"), args.indices.contains(i + 1), let url = URL(string: args[i + 1]) {
                        openedWith(url)
                    }
                }
                #endif
        }
    }

    private func openedWith(_ url: URL) {
        let config = container.configuration
        if let found = PaymentReturn.parse(url, appScheme: config.appURLScheme, webHost: config.webHost) {
            router.paymentReturn = found
        } else if let claim = ClaimLink.parse(url, webHost: config.webHost) {
            router.pendingClaim = claim
        } else if let link = SharedLink.parse(url, webHost: config.webHost) {
            router.open(link)
        }
    }
}
