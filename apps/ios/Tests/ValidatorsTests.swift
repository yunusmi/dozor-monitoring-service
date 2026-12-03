import XCTest
@testable import Dozor

final class ValidatorsTests: XCTestCase {
    func testEmail() {
        XCTAssertTrue(Validators.isValidEmail("a@b.co"))
        XCTAssertTrue(Validators.isValidEmail("  user.name+tag@example.com "))
        XCTAssertFalse(Validators.isValidEmail(""))
        XCTAssertFalse(Validators.isValidEmail("a@b"))
        XCTAssertFalse(Validators.isValidEmail("a b@c.de"))
        XCTAssertFalse(Validators.isValidEmail("@b.co"))
        XCTAssertFalse(Validators.isValidEmail(String(repeating: "a", count: 250) + "@b.co"))
    }

    func testNewPasswordNeedsTwelveCharacters() {
        XCTAssertFalse(Validators.isValidNewPassword(String(repeating: "a", count: 11)))
        XCTAssertTrue(Validators.isValidNewPassword(String(repeating: "a", count: 12)))
        XCTAssertTrue(Validators.isValidNewPassword(String(repeating: "a", count: 256)))
        XCTAssertFalse(Validators.isValidNewPassword(String(repeating: "a", count: 257)))
    }

    func testLoginPasswordOnlyNonEmptyAndBounded() {
        XCTAssertFalse(Validators.isValidLoginPassword(""))
        XCTAssertTrue(Validators.isValidLoginPassword("x"))
        XCTAssertFalse(Validators.isValidLoginPassword(String(repeating: "a", count: 257)))
    }

    func testPasswordStrengthRange() {
        XCTAssertEqual(Validators.passwordStrength(""), 0)
        XCTAssertLessThanOrEqual(Validators.passwordStrength("short1"), 1)
        XCTAssertEqual(Validators.passwordStrength("abcdefghijkl"), 1)
        XCTAssertEqual(Validators.passwordStrength("abcdefgh1234567!"), 4)
        for sample in ["a", "abcdefghijkl", "Abcdefghij12!", String(repeating: "x", count: 40)] {
            let level: Int = Validators.passwordStrength(sample)
            XCTAssertTrue(level >= 0 && level <= 4)
        }
    }

    func testSixDigitCode() {
        XCTAssertTrue(Validators.isValidSixDigitCode("123456"))
        XCTAssertFalse(Validators.isValidSixDigitCode("12345"))
        XCTAssertFalse(Validators.isValidSixDigitCode("1234567"))
        XCTAssertFalse(Validators.isValidSixDigitCode("12a456"))
        XCTAssertFalse(Validators.isValidSixDigitCode("١٢٣٤٥٦"))
        XCTAssertEqual(Validators.sanitizedCode("12 34-56789"), "123456")
    }

    func testBackupCodeLength() {
        XCTAssertFalse(Validators.isValidBackupCode("abc12"))
        XCTAssertTrue(Validators.isValidBackupCode("backup-0001"))
        XCTAssertTrue(Validators.isValidBackupCode(" abcdef "))
        XCTAssertFalse(Validators.isValidBackupCode(String(repeating: "a", count: 33)))
    }

    func testServerURLNormalization() {
        XCTAssertEqual(Validators.normalizedServerURL("monitoring.example.com", allowHTTP: false)?.absoluteString, "https://monitoring.example.com")
        XCTAssertEqual(Validators.normalizedServerURL(" HTTPS://Mon.Example.com:8443/ ", allowHTTP: false)?.absoluteString, "https://mon.example.com:8443")
        XCTAssertNil(Validators.normalizedServerURL("http://example.com", allowHTTP: false))
        XCTAssertEqual(Validators.normalizedServerURL("http://localhost:3000", allowHTTP: true)?.absoluteString, "http://localhost:3000")
        XCTAssertNil(Validators.normalizedServerURL("", allowHTTP: true))
        XCTAssertNil(Validators.normalizedServerURL("https://example.com/path", allowHTTP: true))
        XCTAssertNil(Validators.normalizedServerURL("https://user:pw@example.com", allowHTTP: true))
        XCTAssertNil(Validators.normalizedServerURL("https://example.com?x=1", allowHTTP: true))
        XCTAssertNil(Validators.normalizedServerURL("ftp://example.com", allowHTTP: true))
        XCTAssertNil(Validators.normalizedServerURL("has space.com", allowHTTP: true))
    }
}
