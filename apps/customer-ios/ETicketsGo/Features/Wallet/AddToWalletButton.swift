import PassKit
import SwiftUI

/// "Add to Apple Wallet", with Apple's own button (Wallet guidelines require it). Downloads the
/// server-signed pass, then shows iOS's add-pass sheet; nothing is added without that sheet.
struct AddToWalletButton: View {
    let ticketId: String
    let service: any WalletService
    @State private var pass: PKPass?
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        WalletButton { Task { await fetch() } }
            .frame(height: 48)
            .frame(maxWidth: 360)
            .opacity(loading ? 0.5 : 1)
            .disabled(loading)
            .accessibilityIdentifier("ticket.addToWallet")
            .sheet(item: Binding(get: { pass.map(IdentifiedPass.init) }, set: { if $0 == nil { pass = nil } })) { item in
                AddPassSheet(pass: item.pass) { pass = nil }.ignoresSafeArea()
            }
            .alert("Couldn't add to Apple Wallet", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
                Button("OK", role: .cancel) { error = nil }
            } message: {
                Text(error ?? "")
            }
    }

    private func fetch() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let data = try await service.applePass(ticketId: ticketId)
            pass = try PKPass(data: data)
        } catch let failure as APIError {
            error = failure.userMessage
        } catch {
            self.error = "The pass couldn't be opened. Try again later."
        }
    }
}

private struct IdentifiedPass: Identifiable {
    let pass: PKPass
    var id: String { pass.serialNumber }
}

private struct WalletButton: UIViewRepresentable {
    let action: () -> Void

    func makeUIView(context: Context) -> PKAddPassButton {
        let button = PKAddPassButton(addPassButtonStyle: .black)
        button.addTarget(context.coordinator, action: #selector(Coordinator.tap), for: .touchUpInside)
        return button
    }

    func updateUIView(_ uiView: PKAddPassButton, context: Context) { context.coordinator.action = action }

    func makeCoordinator() -> Coordinator { Coordinator(action: action) }

    final class Coordinator: NSObject {
        var action: () -> Void
        init(action: @escaping () -> Void) { self.action = action }
        @objc func tap() { action() }
    }
}

private struct AddPassSheet: UIViewControllerRepresentable {
    let pass: PKPass
    let onFinish: () -> Void

    func makeUIViewController(context: Context) -> UIViewController {
        guard let controller = PKAddPassesViewController(pass: pass) else { return UIViewController() }
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(onFinish: onFinish) }

    /// Added or cancelled: close the sheet from SwiftUI, so its state stays in step.
    final class Coordinator: NSObject, PKAddPassesViewControllerDelegate {
        let onFinish: () -> Void
        init(onFinish: @escaping () -> Void) { self.onFinish = onFinish }
        func addPassesViewControllerDidFinish(_ controller: PKAddPassesViewController) { onFinish() }
    }
}
