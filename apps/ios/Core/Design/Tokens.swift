import SwiftUI
import UIKit

// Nocturne design tokens (design_handoff_dozor README + dozor-theme.css). Dark is the base theme, light reads the same ramps from the other end.

extension UIColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        let r: CGFloat = CGFloat((hex >> 16) & 0xFF) / 255
        let g: CGFloat = CGFloat((hex >> 8) & 0xFF) / 255
        let b: CGFloat = CGFloat(hex & 0xFF) / 255
        self.init(red: r, green: g, blue: b, alpha: alpha)
    }
}

enum DZColor {
    private static func dynamic(dark: UInt32, light: UInt32, darkAlpha: CGFloat = 1, lightAlpha: CGFloat = 1) -> Color {
        let ui: UIColor = UIColor { (traits: UITraitCollection) -> UIColor in
            if traits.userInterfaceStyle == .dark {
                return UIColor(hex: dark, alpha: darkAlpha)
            }
            return UIColor(hex: light, alpha: lightAlpha)
        }
        return Color(uiColor: ui)
    }

    static let bg: Color = dynamic(dark: 0x161826, light: 0xE4E7F5)
    static let surface: Color = dynamic(dark: 0x232532, light: 0xF3F5FE)
    static let text: Color = dynamic(dark: 0xE9E9ED, light: 0x292B31)
    static let accent: Color = dynamic(dark: 0x9184D9, light: 0x796CBF)
    static let divider: Color = dynamic(dark: 0xE9E9ED, light: 0x292B31, darkAlpha: 0.16, lightAlpha: 0.14)

    // neutral ramp: dark values first, light is the inverted ramp from dozor-theme.css
    static let neutral100: Color = dynamic(dark: 0xF3F5FE, light: 0x292B31)
    static let neutral200: Color = dynamic(dark: 0xE4E7F5, light: 0x292B31)
    static let neutral300: Color = dynamic(dark: 0xCFD3E5, light: 0x3F424D)
    static let neutral400: Color = dynamic(dark: 0xB2B6CA, light: 0x595D6C)
    static let neutral500: Color = dynamic(dark: 0x9397AB, light: 0x75798C)
    static let neutral600: Color = dynamic(dark: 0x75798C, light: 0x9397AB)
    static let neutral700: Color = dynamic(dark: 0x595D6C, light: 0xB2B6CA)
    static let neutral800: Color = dynamic(dark: 0x3F424D, light: 0xCFD3E5)
    static let neutral900: Color = dynamic(dark: 0x292B31, light: 0xE4E7F5)

    static let accent100: Color = dynamic(dark: 0xF5F4FF, light: 0x2B2741)
    static let accent200: Color = dynamic(dark: 0xE7E5FE, light: 0x423A6A)
    static let accent300: Color = dynamic(dark: 0xD2CEFD, light: 0x5D5294)
    static let accent400: Color = dynamic(dark: 0xB5ABFC, light: 0x796CBF)
    static let accent500: Color = dynamic(dark: 0x968AE0, light: 0x968AE0)
    static let accent600: Color = dynamic(dark: 0x796CBF, light: 0xB5ABFC)
    static let accent700: Color = dynamic(dark: 0x5D5294, light: 0xD2CEFD)
    static let accent800: Color = dynamic(dark: 0x423A6A, light: 0xE7E5FE)
    static let accent900: Color = dynamic(dark: 0x2B2741, light: 0xF5F4FF)
}

enum DZSpace {
    // density 0.7x from the spec
    static let s1: CGFloat = 2.8
    static let s2: CGFloat = 5.6
    static let s3: CGFloat = 8.4
    static let s4: CGFloat = 11.2
    static let s6: CGFloat = 16.8
    static let s8: CGFloat = 22.4
    static let screen: CGFloat = 24
}

enum DZRadius {
    static let sm: CGFloat = 4
    static let md: CGFloat = 8
    static let lg: CGFloat = 14
}

enum DZLayout {
    /// Minimum touch target (Apple HIG and the spec: buttons >= 44).
    static let minTap: CGFloat = 44
    static let buttonHeight: CGFloat = 50
    static let fieldHeight: CGFloat = 46
    /// Keeps forms readable if the app is ever shown on a wide screen.
    static let maxContentWidth: CGFloat = 480
}

/// Inter is not bundled yet (follow-up): `Font.custom` silently falls back to the system font when the family is missing.
enum DZFont {
    static func inter(_ size: CGFloat, relativeTo style: Font.TextStyle, weight: Font.Weight = .regular) -> Font {
        return Font.custom("Inter", size: size, relativeTo: style).weight(weight)
    }

    static let hero: Font = inter(30, relativeTo: .largeTitle, weight: .medium)
    static let title: Font = inter(24, relativeTo: .title, weight: .medium)
    static let section: Font = inter(18, relativeTo: .title3, weight: .medium)
    static let body: Font = inter(15, relativeTo: .body)
    static let bodySmall: Font = inter(13, relativeTo: .subheadline)
    static let caption: Font = inter(12, relativeTo: .caption)
    static let kicker: Font = inter(11, relativeTo: .caption2, weight: .medium)
    static let mono: Font = Font.system(size: 13, design: .monospaced)
}
