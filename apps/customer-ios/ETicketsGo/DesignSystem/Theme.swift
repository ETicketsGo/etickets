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
enum ETGFont {
    // Display (Bricolage Grotesque)
    /// One hero line per screen. Apple's Large Title size (34), so a long event name fits a
    /// 4.7" iPhone without taking the whole first screen; it still follows Dynamic Type.
    static let hero = display(34, .extraBold, relativeTo: .largeTitle)
    /// An event or film title on its own page: Apple's Title 1 size (28).
    static let display = display(28, .bold, relativeTo: .title)
    /// A screen title (`d2`).
    static let title = display(26, .bold, relativeTo: .title)
    /// A storefront section heading (`d2` at phone size).
    static let section = display(24, .bold, relativeTo: .title2)
    /// A featured card title, a dialog title (`d3`).
    static let featured = display(20, .bold, relativeTo: .title3)
    /// An ordinary card title (`card`, 17).
    static let card = display(17, .semibold, relativeTo: .headline)
    /// The wordmark.
    static let wordmark = display(24, .extraBold, relativeTo: .title2)

    // Text (Inter)
    static let headline = text(16, .semibold, relativeTo: .headline)
    static let body = text(16, .regular, relativeTo: .body)
    static let control = text(15, .regular, relativeTo: .callout)
    static let subheadline = text(14, .regular, relativeTo: .subheadline)
    static let caption = text(13, .regular, relativeTo: .footnote)
    static let price = text(15, .semibold, relativeTo: .callout).monospacedDigit()
    /// Small uppercase label above a title (`eyebrow`: 12px caps, 600, +0.08em).
    static let eyebrow = text(12, .semibold, relativeTo: .caption)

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
