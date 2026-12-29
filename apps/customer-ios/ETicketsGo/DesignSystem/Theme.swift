import CoreText
import SwiftUI
import UIKit

/// The storefront's colours, from packages/design-tokens/src/brand.css (the customer
/// `--brand-*` block) and docs/design/DESIGN-SYSTEM.md §1. The storefront is LIGHT ONLY, as on
/// the website and Android: warm paper, ink type, one gold light. Dark bands (the hero, the seat
/// map) use `ETGStage`. Change a value in brand.css first, then mirror it here.
enum ETGColor {
    static let canvas = Color(hex: 0xF6F2EA)
    static let surface = Color(hex: 0xFFFFFF)
    static let sunken = Color(hex: 0xF0EBE1)
    static let ink = Color(hex: 0x16130F)
    static let inkSecondary = Color(hex: 0x3D3830)
    static let muted = Color(hex: 0x6A6359)
    static let rule = Color(hex: 0xDDD5C7)
    static let ruleStrong = Color(hex: 0xC9BFAE)
    /// A text field's outline: 3:1 on every surface (WCAG 1.4.11).
    static let field = Color(hex: 0x877F78)
    /// The primary action on paper is ink.
    static let action = Color(hex: 0x16130F)
    static let onAction = Color(hex: 0xF6F2EA)
    /// Decorative only: the wordmark's dot, a rule, the tab marker. Never text on paper.
    static let gold = Color(hex: 0xB8955A)
    /// Gold as text on paper (eyebrows): 5:1 on ivory.
    static let goldText = Color(hex: 0x84652F)
    /// The light on a stage band: the "Book tickets" fill, with ink text.
    static let goldOnInk = Color(hex: 0xE3CFA5)
    static let success = Color(hex: 0x2F5E45)
    static let critical = Color(hex: 0xB51D29)
    static let imageFallback = Color(hex: 0x16130F)
}

/// The stage tone: a dark band inside a light page (brand.css `[data-brand-tone="stage"]`).
enum ETGStage {
    static let canvas = Color(hex: 0x16130F)
    static let surface = Color(hex: 0x221E19)
    static let ink = Color(hex: 0xF6F2EA)
    static let inkSecondary = Color(hex: 0xCFC7BA)
    static let muted = Color(hex: 0xADA497)
    static let rule = Color(hex: 0x3A342C)
    /// On a stage the action is gold, with ink text.
    static let action = Color(hex: 0xE3CFA5)
    static let onAction = Color(hex: 0x16130F)
}

/// Spacing (DESIGN-SYSTEM.md §3: 4, 8, 12, 16, 24, 32, 48) and the 16pt phone gutter.
enum ETGSpace {
    static let xs: CGFloat = 4
    static let sm: CGFloat = 8
    static let md: CGFloat = 12
    static let lg: CGFloat = 16
    static let xl: CGFloat = 24
    static let xxl: CGFloat = 32
    static let section: CGFloat = 48
    /// Horizontal page gutter on a phone.
    static let gutter: CGFloat = 16
}

/// Controls 10, cards and images 16, chips and pills full (brand.css radii).
enum ETGRadius {
    static let control: CGFloat = 10
    static let card: CGFloat = 16
}

/// The two faces of the brand (DESIGN-SYSTEM.md §2), bundled from the same OFL files the
/// website and Android ship: **Bricolage Grotesque** for headlines and titles only, **Inter**
/// for everything a person reads. Every size is relative to a text style, so Dynamic Type
/// scales it; if a font failed to load, the system face at the same size and weight is used.
@MainActor
enum ETGFont {
    // Sizes are fluid, like the website's CSS clamp(): each style has a size for the
    // narrowest iPhone (375pt: SE, mini) and one for the widest (440pt: Pro Max), and every
    // phone in between gets a size in proportion to its width. Dynamic Type then scales the
    // result (relativeTo), so the customer's text-size setting still applies on top.

    // Display (Bricolage Grotesque)
    /// One hero line per screen (`text-brand-hero`).
    static let hero = display(FluidType.size(30, 38), .extraBold, relativeTo: .largeTitle)
    /// An event or film title on its own page (`d1`).
    static let display = display(FluidType.size(25, 31), .bold, relativeTo: .title)
    /// A screen title (`d2`).
    static let title = display(FluidType.size(23, 27), .bold, relativeTo: .title)
    /// A storefront section heading (`d2` at phone size).
    static let section = display(FluidType.size(21, 25), .bold, relativeTo: .title2)
    /// A featured card title, a dialog title (`d3`).
    static let featured = display(FluidType.size(18, 21), .bold, relativeTo: .title3)
    /// An ordinary card title (`card`).
    static let card = display(FluidType.size(16, 17.5), .semibold, relativeTo: .headline)
    /// The wordmark.
    static let wordmark = display(FluidType.size(22, 25), .extraBold, relativeTo: .title2)

    // Text (Inter). A narrower range than the headlines: reading text stays near Apple's
    // body size on every phone.
    static let headline = text(FluidType.size(15.5, 17), .semibold, relativeTo: .headline)
    static let body = text(FluidType.size(15.5, 17), .regular, relativeTo: .body)
    static let control = text(FluidType.size(14.5, 16), .regular, relativeTo: .callout)
    static let subheadline = text(FluidType.size(13.5, 15), .regular, relativeTo: .subheadline)
    static let caption = text(FluidType.size(12.5, 13.5), .regular, relativeTo: .footnote)
    static let price = text(FluidType.size(14.5, 16), .semibold, relativeTo: .callout).monospacedDigit()
    /// Small uppercase label above a title (`eyebrow`: caps, 600, +0.08em).
    static let eyebrow = text(FluidType.size(11.5, 12.5), .semibold, relativeTo: .caption)

    enum DisplayWeight { case semibold, bold, extraBold }
    enum TextWeight { case regular, medium, semibold, bold }

    static func display(_ size: CGFloat, _ weight: DisplayWeight, relativeTo style: Font.TextStyle) -> Font {
        let name = switch weight {
        case .semibold: "BricolageGrotesque-SemiBold"
        case .bold: "BricolageGrotesque-Bold"
        case .extraBold: "BricolageGrotesque-ExtraBold"
        }
        guard BrandFonts.isAvailable(name) else {
            return .system(style, weight: weight == .semibold ? .semibold : weight == .bold ? .bold : .heavy)
        }
        return .custom(name, size: size, relativeTo: style)
    }

    static func text(_ size: CGFloat, _ weight: TextWeight, relativeTo style: Font.TextStyle) -> Font {
        let name = switch weight {
        case .regular: "Inter-Regular"
        case .medium: "Inter-Medium"
        case .semibold: "Inter-SemiBold"
        case .bold: "Inter-Bold"
        }
        guard BrandFonts.isAvailable(name) else {
            return .system(style, weight: weight == .regular ? .regular : weight == .medium ? .medium : weight == .semibold ? .semibold : .bold)
        }
        return .custom(name, size: size, relativeTo: style)
    }
}

/// Screen-proportional type sizes (see `ETGFont`). The phone's width in portrait is fixed for a
/// device, so it is read once; before any window exists (unit tests) a 393pt phone is assumed.
@MainActor
enum FluidType {
    static let narrowest: CGFloat = 375
    static let widest: CGFloat = 440

    static let deviceWidth: CGFloat = {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let bounds = scenes.first?.screen.bounds, bounds.width > 0 else { return 393 }
        return min(bounds.width, bounds.height)
    }()

    /// `minimum` on the narrowest phone, `maximum` on the widest, in proportion between them,
    /// and never outside that range.
    static func size(_ minimum: CGFloat, _ maximum: CGFloat, width: CGFloat = deviceWidth) -> CGFloat {
        let t = Swift.min(Swift.max((width - narrowest) / (widest - narrowest), 0), 1)
        return ((minimum + (maximum - minimum) * t) * 2).rounded() / 2
    }
}

/// Registers the bundled brand fonts with Core Text once, at launch (no Info.plist list to keep
/// in step with the files).
enum BrandFonts {
    static let files = [
        "BricolageGrotesque_600SemiBold", "BricolageGrotesque_700Bold", "BricolageGrotesque_800ExtraBold",
        "Inter_400Regular", "Inter_500Medium", "Inter_600SemiBold", "Inter_700Bold",
    ]

    private static let registered: Void = {
        for file in files {
            let url = Bundle.main.url(forResource: file, withExtension: "ttf")
                ?? Bundle.main.url(forResource: file, withExtension: "ttf", subdirectory: "Fonts")
            if let url { CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil) }
        }
    }()

    static func register() { _ = registered }

    static func isAvailable(_ postScriptName: String) -> Bool {
        register()
        return UIFont(name: postScriptName, size: 12) != nil
    }
}

extension Color {
    init(hex: UInt32) { self.init(UIColor(hex: hex)) }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: 1)
    }
}
