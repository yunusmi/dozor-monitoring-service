import Foundation

/// Strings of push, notification actions and the M7/M8 onboarding (table Notifications.strings, ru first).
/// Errors and incident words that already exist stay in Localizable.strings (`L10n`).
enum PushText {
    static let table: String = "Notifications"

    static func string(_ key: String) -> String {
        return NSLocalizedString(key, tableName: table, bundle: Bundle.main, value: key, comment: "")
    }

    static func format(_ key: String, _ args: CVarArg...) -> String {
        return String(format: string(key), arguments: args)
    }
}
