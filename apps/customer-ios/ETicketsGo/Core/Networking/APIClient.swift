import Foundation

enum HTTPMethod: String, Sendable {
    case get = "GET", post = "POST", put = "PUT", patch = "PATCH", delete = "DELETE"

    var isSafe: Bool { self == .get }
}

/// One API call: where it goes and what it decodes to. Built by `CustomerAPI` / `AuthAPI`.
struct Endpoint<Response: Decodable & Sendable>: Sendable {
    var method: HTTPMethod = .get
    var path: String
    var query: [URLQueryItem] = []
    var body: Data?
    var requiresAuth = false
    /// Extra request headers, e.g. `idempotency-key` on POST /bookings.
    var headers: [String: String] = [:]
    /// A POST that changes nothing on the server (POST /bookings/quote: no hold, no row).
    /// Allowed wherever reads are, except PROD, which stays GET-only this phase.
    var isSideEffectFree = false
    /// Sign-in, sign-up, OTP, refresh and logout. Never sends a bearer token and never
    /// triggers a refresh; its own 401s (wrong password, expired refresh) surface as server
    /// errors with the server's message. QA approval for these is checked by the auth service,
    /// which knows the identity being used.
    var isAuthFlow = false
}

/// A success with no body (204), e.g. DELETE /users/me/saved-events/:id.
struct NoContent: Decodable, Sendable {}

/// The API's error body, produced by the global AllExceptionsFilter
/// (apps/api/src/common/all-exceptions.filter.ts; `ApiError` in packages/shared-types).
/// Validation failures carry `details.fields`: field name → messages (common/zod-validation.pipe.ts).
struct ServerErrorBody: Decodable, Sendable {
    struct Details: Decodable, Sendable {
        let fields: [String: [String]]?
        /// Why /auth/refresh refused: SUPERSEDED, REUSE_DETECTED or SESSION_ENDED (auth.service.ts).
        let reason: String?
    }

    let code: String?
    let message: String?
    let correlationId: String?
    let details: Details?
}

/// Accepts any JSON body. For endpoints whose response the app does not use.
struct IgnoredResponse: Decodable, Sendable {
    init(from decoder: Decoder) throws {}
}

/// A body that is a page, not JSON (GET /receipts/:id/html). The client hands it over as text.
/// A binary body (a signed Apple Wallet pass), returned as it came.
struct BinaryBody: Decodable, Sendable, Equatable {
    let data: Data
    init(data: Data) { self.data = data }
    init(from decoder: Decoder) throws {
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "binary bodies are not JSON"))
    }
}

struct HTMLDocument: Decodable, Sendable, Equatable {
    let html: String
    init(html: String) { self.html = html }
    init(from decoder: Decoder) throws { html = try decoder.singleValueContainer().decode(String.self) }
}

enum APIError: Error, Equatable, Sendable {
    case notConfigured
    case mutationBlocked(AppEnvironment)
    case unauthorized
    /// The access token was refused and renewing it could not be settled (no answer, a 5xx, a
    /// throttle). The session is kept: this is a connection problem, not a sign-out.
    case sessionUnconfirmed
    case server(status: Int, code: String?, message: String?, fields: [String: [String]] = [:])
    case decoding(String)
    case transport(URLError.Code)
    case invalidResponse

    /// Reserved `fields` key holding the API's `details.reason` (never a form field name).
    static let refusalReasonKey = "__reason"

    /// The API's `details.reason` on a refused request, if it gave one.
    var refusalReason: String? {
        if case let .server(_, _, _, fields) = self { return fields[Self.refusalReasonKey]?.first }
        return nil
    }

    /// Safe to show a customer. The server's own message is shown as-is, as the Expo app does.
    var userMessage: String {
        switch self {
        case .notConfigured: return "This build has no server configured."
        case .mutationBlocked: return "This action is disabled in this build."
        case .unauthorized: return "Please sign in to continue."
        case .sessionUnconfirmed: return "We couldn't confirm your session. Check your connection and try again."
        case let .server(status, _, message, _):
            if status == 429 { return message ?? "Too many attempts. Please wait a minute and try again." }
            return message ?? "Something went wrong. Please try again."
        case .transport(.notConnectedToInternet): return "You're offline. Check your connection."
        case .transport, .invalidResponse, .decoding:
            return "We couldn't reach ETicketsGo. Please try again."
        }
    }
}

protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, URLResponse)
}

struct URLSessionTransport: HTTPTransport {
    var session: URLSession = .shared

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }
}

/// How renewing an expired access token ended.
enum RefreshOutcome: Sendable, Equatable {
    /// A fresh access token is stored: retry the request.
    case refreshed
    /// The server refused the session; it has been ended on this device.
    case ended
    /// Not settled (offline, 5xx, throttled). The session is kept for a later attempt.
    case unresolved
}

/// A per-request time limit, set by AuthSession around a renewal so a late retry can't reach
/// the server after its grace for a rotated token has run out.
enum RequestTimeout {
    @TaskLocal static var current: TimeInterval?
}

/// Supplies and renews the bearer token. `AuthSession` is the real one.
protocol AccessTokenProviding: Sendable {
    func accessToken() async -> String?
    /// Called once when a request made with `rejected` came back 401. Returns true when a
    /// fresh token is available and the request should be retried.
    func refreshAfterUnauthorized(rejected: String) async -> Bool
    /// The same, telling an ended session apart from one that could not be renewed right now.
    func refreshOutcome(rejected: String) async -> RefreshOutcome
    /// QA: whether the signed-in identity is an approved test account.
    func mayWriteInQA() async -> Bool
}

extension AccessTokenProviding {
    func refreshOutcome(rejected: String) async -> RefreshOutcome {
        await refreshAfterUnauthorized(rejected: rejected) ? .refreshed : .ended
    }
}

struct NoAccessToken: AccessTokenProviding {
    func accessToken() async -> String? { nil }
    func refreshAfterUnauthorized(rejected: String) async -> Bool { false }
    func mayWriteInQA() async -> Bool { false }
}

final class APIClient: Sendable {
    let configuration: AppConfiguration
    private let transport: any HTTPTransport
    private let tokens: any AccessTokenProviding

    init(
        configuration: AppConfiguration,
        transport: any HTTPTransport = URLSessionTransport(),
        tokens: any AccessTokenProviding = NoAccessToken()
    ) {
        self.configuration = configuration
        self.transport = transport
        self.tokens = tokens
    }

    func send<Response>(_ endpoint: Endpoint<Response>) async throws -> Response {
        let request = try await makeRequest(endpoint)
        let (data, http) = try await perform(request)

        // One refresh-and-retry for an expired access token, as the Expo client does. Many
        // requests failing together share one refresh (AuthSession is single-flight).
        if http.statusCode == 401, endpoint.requiresAuth, !endpoint.isAuthFlow,
           let used = Self.bearer(in: request) {
            switch await tokens.refreshOutcome(rejected: used) {
            case .refreshed: break
            case .ended: throw APIError.unauthorized
            case .unresolved: throw APIError.sessionUnconfirmed
            }
            let retry = try await makeRequest(endpoint)
            let (retryData, retryHTTP) = try await perform(retry)
            return try decode(endpoint, data: retryData, http: retryHTTP)
        }
        return try decode(endpoint, data: data, http: http)
    }

    func makeRequest<Response>(_ endpoint: Endpoint<Response>) async throws -> URLRequest {
        if !endpoint.method.isSafe, !(endpoint.isSideEffectFree && configuration.environment != .prod) {
            guard configuration.permits(endpoint.method) else {
                throw APIError.mutationBlocked(configuration.environment)
            }
            if configuration.environment == .qa, !endpoint.isAuthFlow, !(await tokens.mayWriteInQA()) {
                throw APIError.mutationBlocked(.qa)
            }
        }
        guard let base = configuration.apiBaseURL,
              var components = URLComponents(string: base.absoluteString + endpoint.path)
        else { throw APIError.notConfigured }
        if !endpoint.query.isEmpty { components.queryItems = endpoint.query }
        guard let url = components.url else { throw APIError.notConfigured }

        var request = URLRequest(url: url)
        if let timeout = RequestTimeout.current { request.timeoutInterval = max(1, timeout) }
        request.httpMethod = endpoint.method.rawValue
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        // Echoed by the API's correlation-id middleware; ties a support report to server logs.
        request.setValue(UUID().uuidString, forHTTPHeaderField: "x-correlation-id")
        for (name, value) in endpoint.headers { request.setValue(value, forHTTPHeaderField: name) }
        if let body = endpoint.body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if endpoint.requiresAuth, !endpoint.isAuthFlow {
            guard let token = await tokens.accessToken() else { throw APIError.unauthorized }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do {
            let (data, response) = try await transport.send(request)
            guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
            return (data, http)
        } catch let error as URLError {
            // A superseded request (new search text, new selection) is not a connection problem.
            if error.code == .cancelled, Task.isCancelled { throw CancellationError() }
            throw APIError.transport(error.code)
        }
    }

    private func decode<Response>(_ endpoint: Endpoint<Response>, data: Data, http: HTTPURLResponse) throws -> Response {
        switch http.statusCode {
        case 200..<300:
            // 204 and other empty successes, for endpoints that answer with nothing.
            if data.isEmpty, let none = NoContent() as? Response { return none }
            if Response.self == BinaryBody.self, let body = BinaryBody(data: data) as? Response { return body }
            if Response.self == HTMLDocument.self, let page = HTMLDocument(html: String(decoding: data, as: UTF8.self)) as? Response {
                return page
            }
            do {
                return try JSONDecoder.etg.decode(Response.self, from: data)
            } catch {
                throw APIError.decoding(String(describing: error))
            }
        case 401 where !endpoint.isAuthFlow:
            throw APIError.unauthorized
        default:
            let body = try? JSONDecoder.etg.decode(ServerErrorBody.self, from: data)
            var fields = body?.details?.fields ?? [:]
            // Carried inside `fields` under a reserved key so the existing `.server` patterns
            // (four values each) keep compiling; read it with `APIError.refusalReason`.
            if let reason = body?.details?.reason { fields[APIError.refusalReasonKey] = [reason] }
            throw APIError.server(
                status: http.statusCode, code: body?.code, message: body?.message, fields: fields)
        }
    }

    private static func bearer(in request: URLRequest) -> String? {
        guard let header = request.value(forHTTPHeaderField: "Authorization"), header.hasPrefix("Bearer ")
        else { return nil }
        return String(header.dropFirst("Bearer ".count))
    }
}

extension JSONDecoder {
    /// The API sends ISO-8601 dates, with or without fractional seconds.
    static var etg: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let string = try container.decode(String.self)
            if let date = ISO8601.withFraction.date(from: string) ?? ISO8601.plain.date(from: string) {
                return date
            }
            throw DecodingError.dataCorruptedError(
                in: container, debugDescription: "Not an ISO-8601 date: \(string)")
        }
        return decoder
    }
}

extension JSONEncoder {
    /// Request bodies. Keys are the API's own (camelCase); nil optionals are omitted.
    static var etg: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }
}

private enum ISO8601 {
    nonisolated(unsafe) static let withFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    nonisolated(unsafe) static let plain = ISO8601DateFormatter()
}
