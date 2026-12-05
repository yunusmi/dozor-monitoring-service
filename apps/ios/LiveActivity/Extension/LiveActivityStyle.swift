import SwiftUI

/// Nocturne colours of the Live Activity. The card always has the dark surface as its background tint (the M9 lock screen),
/// so one fixed palette is used: the dark values of Core/Design/Tokens.swift. Plain values, as in the widget extension.
enum LivePalette {
    static func hex(_ value: UInt32) -> Color {
        let r: Double = Double((value >> 16) & 0xFF) / 255
        let g: Double = Double((value >> 8) & 0xFF) / 255
        let b: Double = Double(value & 0xFF) / 255
        return Color(red: r, green: g, blue: b)
    }

    static let surface: Color = hex(0x232532)
    static let text: Color = hex(0xE9E9ED)
    static let accent: Color = hex(0x9184D9)
    static let accent200: Color = hex(0xE7E5FE)
    static let neutral300: Color = hex(0xCFD3E5)
    static let neutral400: Color = hex(0xB2B6CA)
    static let neutral500: Color = hex(0x9397AB)
}

/// Inter is not bundled yet: `Font.custom` falls back to the system font.
enum LiveFont {
    static func inter(_ size: CGFloat, relativeTo style: Font.TextStyle, weight: Font.Weight = .regular) -> Font {
        return Font.custom("Inter", size: size, relativeTo: style).weight(weight)
    }
}

/// Strings of the extension (its own Localizable.strings, ru first).
enum LiveText {
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, comment: "")
    }
}
