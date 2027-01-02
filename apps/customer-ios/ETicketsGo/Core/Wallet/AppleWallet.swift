import Foundation

/// GET /wallet/providers (public): whether the server can sign passes. `unavailable` until the
/// owner adds the Apple pass certificate to the server; `sandbox` or `configured` once it can
/// (packages/shared-types wallet-pass.ts `walletProviderCanIssue`).
struct WalletProviders: Decodable, Sendable {
    struct Provider: Decodable, Sendable {
        let provider: String
        let status: String
    }

    let providers: [Provider]

    var appleCanIssue: Bool {
        providers.contains { $0.provider == "apple" && $0.status.lowercased() != "unavailable" }
    }
}

/// Apple Wallet passes. The server signs each pass (apps/api wallet-pass.service.ts), so the app
/// holds no signing credentials: it asks for the signed `.pkpass` of a ticket the account may
/// show and hands it to iOS.
protocol WalletService: Sendable {
    /// Whether the server can sign Apple passes now. False when unknown.
    func appleAvailable() async -> Bool
    /// GET /wallet/tickets/:ticketId/apple (bearer): the signed pass.
    func applePass(ticketId: String) async throws -> Data
}

struct RemoteWalletService: WalletService {
    let client: APIClient

    func appleAvailable() async -> Bool {
        (try? await client.send(Endpoint<WalletProviders>(path: "/wallet/providers")))?.appleCanIssue ?? false
    }

    func applePass(ticketId: String) async throws -> Data {
        try await client.send(Endpoint<BinaryBody>(path: "/wallet/tickets/\(CustomerAPI.escaped(ticketId))/apple",
                                                   requiresAuth: true)).data
    }
}

/// MOCK, and any build without a server that signs passes: the button never shows.
struct UnavailableWalletService: WalletService {
    func appleAvailable() async -> Bool { false }
    func applePass(ticketId: String) async throws -> Data {
        throw APIError.server(status: 404, code: "NOT_FOUND", message: "Apple Wallet is not available.")
    }
}

/// When "Add to Apple Wallet" is offered: the ticket's code is showing (so it is the viewer's,
/// active, not cancelled, not given away), the copy is fresh from the server, the server can
/// sign, and this iPhone can add passes. The server checks it all again before signing.
enum AppleWalletPolicy {
    static func offers(_ ticket: Ticket, serverCanSign: Bool, isSavedCopy: Bool, deviceCanAdd: Bool) -> Bool {
        guard serverCanSign, deviceCanAdd, !isSavedCopy else { return false }
        return TicketCodeView.presentation(for: ticket) == .code
    }
}
