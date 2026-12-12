import SwiftUI
import QuickLook

/// A receipt or tax invoice the server rendered (GET /receipts/:id/html), written to a private
/// temporary file and shown with Quick Look, which also offers Print and Share. The file holds
/// the buyer's name and amounts, so it is complete-protection, excluded from backups, and
/// deleted when the preview closes.
struct ReceiptFile: Identifiable, Equatable {
    let url: URL
    var id: URL { url }

    /// The directory receipts are written to while one is open.
    static var directory: URL { FileManager.default.temporaryDirectory.appending(path: "receipts", directoryHint: .isDirectory) }

    static func write(html: String, number: String) throws -> ReceiptFile {
        let directory = Self.directory
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let safe = number.replacingOccurrences(of: #"[^A-Za-z0-9_-]"#, with: "-", options: .regularExpression)
        var url = directory.appending(path: "\(safe.isEmpty ? "receipt" : safe).html")
        try Data(html.utf8).write(to: url, options: [.atomic, .completeFileProtection])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        return ReceiptFile(url: url)
    }

    func remove() { try? FileManager.default.removeItem(at: url) }
}

struct ReceiptPreview: UIViewControllerRepresentable {
    let file: ReceiptFile

    func makeUIViewController(context: Context) -> UINavigationController {
        let preview = QLPreviewController()
        preview.dataSource = context.coordinator
        return UINavigationController(rootViewController: preview)
    }

    func updateUIViewController(_ controller: UINavigationController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(url: file.url) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { url as NSURL }
    }
}

/// The booking's documents. Shown for bookings past payment; a pending one has none yet.
struct ReceiptsSection: View {
    let model: BookingDetailViewModel
    @State private var open: ReceiptFile?

    var body: some View {
        VStack(alignment: .leading, spacing: ETGSpace.md) {
            Text("Receipts").font(ETGFont.section).foregroundStyle(ETGColor.ink).accessibilityAddTraits(.isHeader)
            LoadableView(state: model.receipts, retry: { Task { await model.loadReceipts() } }) { receipts in
                if receipts.isEmpty {
                    Text("No receipt has been issued for this booking yet.")
                        .font(ETGFont.subheadline).foregroundStyle(ETGColor.muted)
                }
                ForEach(receipts) { receipt in
                    Button {
                        Task { open = await model.openReceipt(receipt) }
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(receipt.kindLabel).font(ETGFont.subheadline.weight(.semibold)).foregroundStyle(ETGColor.ink)
                                Text("\(receipt.number) · \(Formatters.dayAndTime(receipt.issuedAt, timeZone: model.booking.timeZone).day)")
                                    .font(ETGFont.caption).foregroundStyle(ETGColor.muted)
                            }
                            Spacer(minLength: ETGSpace.sm)
                            Text(Formatters.money(minor: receipt.totalMinor, currency: receipt.currency))
                                .font(ETGFont.subheadline).foregroundStyle(ETGColor.inkSecondary)
                            if model.openingReceipt == receipt.id { ProgressView() } else {
                                Image(systemName: "doc.text.magnifyingglass").foregroundStyle(ETGColor.muted).accessibilityHidden(true)
                            }
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(model.openingReceipt != nil)
                    .accessibilityElement(children: .combine)
                    .accessibilityHint("Opens the document, which you can print or share")
                    .accessibilityIdentifier("receipt.row")
                }
            }
            if let error = model.receiptError {
                Text(error).font(ETGFont.caption).foregroundStyle(ETGColor.critical)
            }
        }
        .padding(ETGSpace.lg)
        .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.card))
        .sheet(item: $open) { file in
            ReceiptPreview(file: file)
                .ignoresSafeArea()
                .onDisappear { file.remove() }
        }
        .task { if model.receipts.value == nil { await model.loadReceipts() } }
    }
}
