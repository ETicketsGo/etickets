import SwiftUI

// MARK: - Buttons

/// Filled ink button — the one primary action on a screen (`BrandButton` primary, 48pt).
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ETGFont.headline)
            .frame(maxWidth: .infinity, minHeight: 48)
            .padding(.horizontal, ETGSpace.lg)
            .foregroundStyle(ETGColor.onAction)
            .background(ETGColor.action, in: RoundedRectangle(cornerRadius: ETGRadius.control))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
    }
}

/// Hairline on paper — secondary actions (`BrandButton` secondary).
struct SecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ETGFont.headline)
            .frame(maxWidth: .infinity, minHeight: 48)
            .padding(.horizontal, ETGSpace.lg)
            .foregroundStyle(ETGColor.ink)
            .background(ETGColor.surface, in: RoundedRectangle(cornerRadius: ETGRadius.control))
            .overlay(RoundedRectangle(cornerRadius: ETGRadius.control).strokeBorder(ETGColor.ruleStrong, lineWidth: 1))
            .contentShape(Rectangle())
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.4)
    }
}

/// The single "Book tickets" moment: gold with ink text, hugging its label (on a stage band,
/// and the event page's buy button).
struct GoldButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ETGFont.headline)
            .padding(.horizontal, ETGSpace.xl)
            .frame(minHeight: 48)
            .foregroundStyle(ETGStage.onAction)
            .background(ETGStage.action, in: RoundedRectangle(cornerRadius: ETGRadius.control))
            .opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.4)
    }
}

extension ButtonStyle where Self == GoldButtonStyle {
    static var etgGold: GoldButtonStyle { GoldButtonStyle() }
}

extension ButtonStyle where Self == PrimaryButtonStyle {
    static var etgPrimary: PrimaryButtonStyle { PrimaryButtonStyle() }
}

extension ButtonStyle where Self == SecondaryButtonStyle {
    static var etgSecondary: SecondaryButtonStyle { SecondaryButtonStyle() }
}

// MARK: - Chips and pills

/// A selectable filter chip: transparent with a rule edge; ink when selected.
struct FilterChip: View {
    let title: String
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(ETGFont.control)
                .padding(.horizontal, ETGSpace.lg)
                .frame(minHeight: 44)
                .foregroundStyle(isSelected ? ETGColor.onAction : ETGColor.ink)
                .background(Capsule().fill(isSelected ? ETGColor.action : ETGColor.surface))
                .overlay(Capsule().strokeBorder(isSelected ? .clear : ETGColor.ruleStrong, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// Small status / rating pill: text plus a 1pt ring in the same colour.
struct Pill: View {
    let text: String
    var tint: Color = ETGColor.muted

    var body: some View {
        Text(text)
            .font(ETGFont.caption.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .overlay(Capsule().strokeBorder(tint.opacity(0.6), lineWidth: 1))
    }
}

/// "Sample event" / "Test event" for a listing the API labels DEMO or TEST. The API sends the
/// label only outside production (common/content-label.ts), so production shows nothing. The
/// wording matches the website and Android (packages/i18n common.json `contentLabel`).
struct ContentLabelBadge: View {
    let label: String?

    static func text(for label: String?) -> String? {
        switch label?.uppercased() {
        case "DEMO": "Sample event"
        case "TEST": "Test event"
        default: nil
        }
    }

    var body: some View {
        if let text = Self.text(for: label) {
            Text(text)
                .font(ETGFont.caption.weight(.semibold))
                .foregroundStyle(ETGColor.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .overlay(Capsule().strokeBorder(ETGColor.ruleStrong,
                                                style: StrokeStyle(lineWidth: 1, dash: label?.uppercased() == "TEST" ? [3, 2] : [])))
                .accessibilityIdentifier("contentLabel")
        }
    }
}

/// The checked seal shown beside an organizer ETicketsGo has verified, with its words for
/// VoiceOver and for anyone who can't tell what the icon means.
struct VerifiedOrganizerBadge: View {
    var body: some View {
        Label("Verified organizer", systemImage: "checkmark.seal.fill")
            .font(ETGFont.caption.weight(.semibold))
            .foregroundStyle(ETGColor.success)
            .accessibilityIdentifier("event.verifiedOrganizer")
    }
}

/// A row that becomes a column at accessibility text sizes, so long text wraps instead of
/// being squeezed or cut off beside a control.
struct AdaptiveStack<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    var spacing: CGFloat = ETGSpace.sm
    @ViewBuilder var content: () -> Content

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: spacing))
            : AnyLayout(HStackLayout(alignment: .center, spacing: spacing))
        layout { content() }
    }
}

/// Uppercase gold label above a title (category / city).
struct Eyebrow: View {
    let text: String
    var onStage = false

    var body: some View {
        Text(text.uppercased())
            .font(ETGFont.eyebrow)
            .tracking(1)
            .foregroundStyle(onStage ? ETGStage.action : ETGColor.goldText)
            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }
}

// MARK: - Section header

struct SectionHeader<Trailing: View>: View {
    let title: String
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(ETGFont.section)
                .foregroundStyle(ETGColor.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            trailing()
        }
        .padding(.horizontal, ETGSpace.gutter)
    }
}

extension SectionHeader where Trailing == EmptyView {
    init(title: String) {
        self.init(title: title) { EmptyView() }
    }
}

// MARK: - Brand

/// The storefront's wordmark: "ETicketsGo" in the display face with a gold full stop, as in the
/// website header and the Android app (customer-mobile brand-mark.tsx).
struct BrandMark: View {
    var onStage = false

    var body: some View {
        HStack(alignment: .lastTextBaseline, spacing: 1) {
            Text("ETicketsGo")
                .font(ETGFont.wordmark)
                .tracking(-0.6)
                .foregroundStyle(onStage ? ETGStage.ink : ETGColor.ink)
            Circle().fill(ETGColor.gold).frame(width: 6, height: 6)
                .alignmentGuide(.lastTextBaseline) { d in d[.bottom] + 1 }
        }
        .lineLimit(1)
        .fixedSize()
        // A logo doesn't reflow: it grows with text size only up to a point.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("ETicketsGo")
        .accessibilityAddTraits(.isHeader)
    }
}

/// Small environment badge so a QA or MOCK build is never mistaken for production.
struct EnvironmentBadge: View {
    let environment: AppEnvironment

    var body: some View {
        if environment != .prod && !Self.hiddenForStoreScreenshots {
            Text(environment.displayName)
                .font(ETGFont.text(11, .bold, relativeTo: .caption2))
                .tracking(1)
                .foregroundStyle(ETGColor.goldText)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .overlay(Capsule().strokeBorder(ETGColor.gold, style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                .fixedSize()
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .accessibilityLabel("\(environment.displayName) build")
        }
    }

    /// Debug builds only: `-ETGStoreScreenshots` hides the badge for App Store screenshots of
    /// sample content. Release builds (TestFlight, App Store) always show it outside production.
    private static var hiddenForStoreScreenshots: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("-ETGStoreScreenshots")
        #else
        false
        #endif
    }
}

#Preview("Components") {
    VStack(alignment: .leading, spacing: ETGSpace.lg) {
        BrandMark()
        EnvironmentBadge(environment: .mock)
        Eyebrow(text: "Live music")
        HStack {
            FilterChip(title: "All", isSelected: true) {}
            FilterChip(title: "Comedy", isSelected: false) {}
            Pill(text: "UA13+")
        }
        Button("Get tickets") {}.buttonStyle(.etgPrimary)
        Button("Share") {}.buttonStyle(.etgSecondary)
        Button("Disabled") {}.buttonStyle(.etgPrimary).disabled(true)
    }
    .padding()
    .background(ETGColor.canvas)
}
