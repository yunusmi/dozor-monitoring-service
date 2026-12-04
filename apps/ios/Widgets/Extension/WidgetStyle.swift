import SwiftUI

/// Nocturne colours for the widgets, picked per colour scheme. Plain values on purpose: a widget view is archived,
/// so a dynamic UIColor could freeze in one appearance. Values are the ones in Core/Design/Tokens.swift.
struct WidgetPalette {
    let surface: Color
    let text: Color
    let accent: Color
    let accent200: Color
    let accent600: Color
    let accent700: Color
    let neutral300: Color
    let neutral400: Color
    let neutral500: Color

    static func hex(_ value: UInt32) -> Color {
        let r: Double = Double((value >> 16) & 0xFF) / 255
        let g: Double = Double((value >> 8) & 0xFF) / 255
        let b: Double = Double(value & 0xFF) / 255
        return Color(red: r, green: g, blue: b)
    }

    static let dark: WidgetPalette = WidgetPalette(
        surface: hex(0x232532),
        text: hex(0xE9E9ED),
        accent: hex(0x9184D9),
        accent200: hex(0xE7E5FE),
        accent600: hex(0x796CBF),
        accent700: hex(0x5D5294),
        neutral300: hex(0xCFD3E5),
        neutral400: hex(0xB2B6CA),
        neutral500: hex(0x9397AB)
    )

    static let light: WidgetPalette = WidgetPalette(
        surface: hex(0xF3F5FE),
        text: hex(0x292B31),
        accent: hex(0x796CBF),
        accent200: hex(0x423A6A),
        accent600: hex(0xB5ABFC),
        accent700: hex(0xD2CEFD),
        neutral300: hex(0x3F424D),
        neutral400: hex(0x595D6C),
        neutral500: hex(0x75798C)
    )

    static func of(_ scheme: ColorScheme) -> WidgetPalette {
        return scheme == .dark ? dark : light
    }
}

/// Inter is not bundled yet: `Font.custom` falls back to the system font.
enum WidgetFont {
    static func inter(_ size: CGFloat, relativeTo style: Font.TextStyle, weight: Font.Weight = .regular) -> Font {
        return Font.custom("Inter", size: size, relativeTo: style).weight(weight)
    }
}

/// Strings of the widget extension (its own Localizable.strings / .stringsdict, ru first).
enum WidgetText {
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, comment: "")
    }

    /// Also resolves plural rules from Localizable.stringsdict. Same locale as the dates: the one of the shown language.
    static func format(_ key: String, _ args: CVarArg...) -> String {
        return String(format: NSLocalizedString(key, comment: ""), locale: locale, arguments: args)
    }

    /// The single locale source of the extension: the language it actually shows (its .lproj), so plural forms,
    /// numbers and dates all match the strings even when the device region is another language.
    static var locale: Locale {
        let code: String = Bundle.main.preferredLocalizations.first ?? "ru"
        return Locale(identifier: code)
    }

    /// "14 мин", "9 ч", "3 дн", "<1 мин".
    static func age(_ span: WidgetSpan) -> String {
        switch span.unit {
        case .soon: return string("widget.time.lessThanMinute")
        case .minutes: return format("widget.time.minutes", span.value)
        case .hours: return format("widget.time.hours", span.value)
        case .days: return format("widget.time.days", span.value)
        }
    }

    /// "Ваша смена через 2 дня".
    static func nextShift(_ span: WidgetSpan) -> String {
        switch span.unit {
        case .soon: return string("widget.oncall.soon")
        case .minutes: return format("widget.oncall.inMinutes", span.value)
        case .hours: return format("widget.oncall.inHours", span.value)
        case .days: return format("widget.oncall.inDays", span.value)
        }
    }

    /// "Пт 10:00" within a week, "12 дек 10:00" further away; the schedule zone's offset is added when it differs from the device's.
    static func shiftTime(_ date: Date, zoneID: String, now: Date) -> String {
        let zone: TimeZone = TimeZone(identifier: zoneID) ?? TimeZone.current
        let formatter: DateFormatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = zone
        formatter.dateFormat = abs(date.timeIntervalSince(now)) < 6 * 86_400 ? "EEE HH:mm" : "d MMM HH:mm"
        var text: String = formatter.string(from: date)
        if let first: Character = text.first {
            text = String(first).uppercased() + String(text.dropFirst())
        }
        if let note: String = WidgetLogic.zoneNote(schedule: zone, device: TimeZone.current, at: date) {
            text += " (" + note + ")"
        }
        return text
    }
}
