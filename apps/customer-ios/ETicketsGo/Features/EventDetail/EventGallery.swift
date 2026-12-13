import SwiftUI

/// The event page's picture: every image the organizer gave, cover first, as the website's
/// event page (events/[slug]/event-page.tsx). One image, or none, is the single cover as before.
/// With more, a swipeable page view, and a tap opens them full screen; closing the viewer leaves
/// the page on the photo that was being looked at, as on the website.
struct EventGallery: View {
    let event: EventDetail
    let base: URL?
    @State private var index = 0
    @State private var viewer: ViewerStart?

    private struct ViewerStart: Identifiable {
        let index: Int
        var id: Int { index }
    }

    var body: some View {
        let images = event.gallery
        if images.count > 1 {
            TabView(selection: $index) {
                ForEach(Array(images.enumerated()), id: \.element.id) { position, image in
                    Button { viewer = ViewerStart(index: position) } label: {
                        ArtworkView(url: image.imageURL(for: .banner, base: base), title: event.title, category: event.category)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Photo \(position + 1) of \(images.count)")
                    .accessibilityHint("Opens the photos full screen")
                    .tag(position)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .always))
            .indexViewStyle(.page(backgroundDisplayMode: .interactive))
            .aspectRatio(16 / 9, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: ETGRadius.card))
            .accessibilityIdentifier("event.gallery")
            .fullScreenCover(item: $viewer) { start in
                EventPhotoViewer(images: images, title: event.title, base: base, index: start.index) { last in
                    index = last
                }
            }
        } else {
            ArtworkView(url: event.imageURL(for: .banner, base: base), title: event.title, category: event.category)
                .aspectRatio(16 / 9, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: ETGRadius.card))
        }
    }
}

/// Full screen, on black, each photo whole (the `full` copy, else the banner), swiped between.
struct EventPhotoViewer: View {
    let images: [EventImage]
    let title: String
    let base: URL?
    @State var index: Int
    var onClose: (Int) -> Void = { _ in }
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TabView(selection: $index) {
                ForEach(Array(images.enumerated()), id: \.element.id) { position, image in
                    AsyncImage(url: image.imageURL(for: .full, base: base) ?? image.imageURL(for: .banner, base: base)) { phase in
                        switch phase {
                        case let .success(picture): picture.resizable().scaledToFit()
                        case .failure:
                            Image(systemName: "photo").font(.largeTitle).foregroundStyle(ETGStage.muted)
                        default: ProgressView().tint(ETGStage.ink)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityElement()
                    .accessibilityLabel("\(title), photo \(position + 1) of \(images.count)")
                    .accessibilityAddTraits(.isImage)
                    .tag(position)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .background(Color.black.ignoresSafeArea())
            .navigationTitle("\(index + 1) of \(images.count)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbarBackground(Color.black, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("gallery.close")
                }
            }
        }
        .tint(.white)
        .onDisappear { onClose(index) }
    }
}
