import SwiftUI

/// The heart in the event page's toolbar (the website's SaveEventButton). Kept on this device;
/// works signed out, as on the website. Hidden when the server turns `savedEvents` off.
struct SaveEventToolbarButton: View {
    let eventId: String
    let title: String
    @Environment(AppContainer.self) private var container

    var body: some View {
        let saved = container.saved.isSaved(eventId)
        Button {
            container.saved.toggle(eventId)
        } label: {
            Label(saved ? "Remove from saved" : "Save", systemImage: saved ? "heart.fill" : "heart")
                .contentTransition(.symbolEffect(.replace))
        }
        .accessibilityLabel(saved ? "Remove \(title) from saved events" : "Save \(title)")
        .accessibilityAddTraits(saved ? .isSelected : [])
        .accessibilityIdentifier("event.save")
        .sensoryFeedback(trigger: saved) { _, now in now ? .success : .impact(weight: .light) }
    }
}

/// Long-press on an event card or row: save it or take it out of Saved, the native shortcut for
/// the heart the website draws over its cards.
private struct SaveEventMenu: ViewModifier {
    let eventId: String
    @Environment(AppContainer.self) private var container

    func body(content: Content) -> some View {
        if container.features.savedEvents {
            content.contextMenu {
                if container.saved.isSaved(eventId) {
                    Button { container.saved.toggle(eventId) } label: { Label("Remove from Saved", systemImage: "heart.slash") }
                } else {
                    Button { container.saved.toggle(eventId) } label: { Label("Save", systemImage: "heart") }
                }
            }
        } else {
            content
        }
    }
}

extension View {
    /// Adds Save / Remove from Saved to the long-press menu of an event card or row.
    func saveEventMenu(_ eventId: String) -> some View { modifier(SaveEventMenu(eventId: eventId)) }
}
