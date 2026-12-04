import Foundation

/// Client-side rules mirroring the contracts and the spec (BUSINESS_LOGIC 1, README "Формы и валидация").
/// The server stays the authority; these only gate the buttons and give early messages.
enum Validators {
    static let emailMaxLength: Int = 254
    static let passwordMinLength: Int = 12
    static let passwordMaxLength: Int = 256
    static let backupCodeMinLength: Int = 6
    static let backupCodeMaxLength: Int = 32

    /// Spec mask: ^[^\s@]+@[^\s@]+\.[^\s@]+$
    static func isValidEmail(_ value: String) -> Bool {
        let trimmed: String = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count <= emailMaxLength else { return false }
        return trimmed.range(of: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$", options: .regularExpression) != nil
    }

    /// Existing password at login: only non-empty and bounded (an old account must not be locked out by a rule change).
    static func isValidLoginPassword(_ value: String) -> Bool {
        let length: Int = value.utf16.count
        return length >= 1 && length <= passwordMaxLength
    }

    /// New password: 12...256 (the server counts UTF-16 units like JS `string.length`).
    static func isValidNewPassword(_ value: String) -> Bool {
        let length: Int = value.utf16.count
        return length >= passwordMinLength && length <= passwordMaxLength
    }

    /// 0...4 segments of the strength indicator on the sign-up form (length steps plus character variety).
    static func passwordStrength(_ value: String) -> Int {
        let length: Int = value.utf16.count
        if length == 0 { return 0 }
        var score: Int = 0
        if length >= passwordMinLength { score += 1 }
        if length >= 16 { score += 1 }
        let hasLetter: Bool = value.rangeOfCharacter(from: .letters) != nil
        let hasDigit: Bool = value.rangeOfCharacter(from: .decimalDigits) != nil
        let hasOther: Bool = value.rangeOfCharacter(from: CharacterSet.letters.union(.decimalDigits).inverted) != nil
        if hasLetter && hasDigit { score += 1 }
        if hasOther { score += 1 }
        if length < passwordMinLength { return min(score, 1) }
        return min(score, 4)
    }

    /// Email code and TOTP: exactly six ASCII digits.
    static func isValidSixDigitCode(_ value: String) -> Bool {
        return value.count == 6 && value.allSatisfy { (c: Character) -> Bool in c >= "0" && c <= "9" }
    }

    /// Keeps only ASCII digits, at most six: for the code fields.
    static func sanitizedCode(_ value: String) -> String {
        return String(value.filter { (c: Character) -> Bool in c >= "0" && c <= "9" }.prefix(6))
    }

    static func isValidBackupCode(_ value: String) -> Bool {
        let trimmed: String = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count >= backupCodeMinLength && trimmed.count <= backupCodeMaxLength
    }

    /// Normalizes a company server address: adds https:// when no scheme is typed, keeps only scheme://host[:port].
    /// http is accepted only when `allowHTTP` (debug builds). Returns nil for anything else (paths, queries, credentials).
    static func normalizedServerURL(_ input: String, allowHTTP: Bool) -> URL? {
        var text: String = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 2048, text.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        if !text.contains("://") { text = "https://" + text }
        guard let components: URLComponents = URLComponents(string: text),
              let scheme: String = components.scheme?.lowercased(),
              scheme == "https" || (allowHTTP && scheme == "http"),
              let host: String = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/" else { return nil }
        var out: URLComponents = URLComponents()
        out.scheme = scheme
        out.host = host.lowercased()
        out.port = components.port
        return out.url
    }
}
