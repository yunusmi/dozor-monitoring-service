package dev.dozor.auth

/**
 * Tries left after a wrong second factor (T-162, DECISIONS 2026-12-05): the server sends them in the response header
 * `X-Dozor-Attempts-Left` of the 400 `invalid_code` answer, never in the error body. A lock answers 423 `account_locked`
 * with `Retry-After` instead, so this header is read on `invalid_code` only.
 *
 * Same rule as the web (`attemptsLeftOf`): only a plain integer of one or two ASCII digits up to [MAX] counts; a missing,
 * blank, signed, spaced, non-ASCII or absurd value gives null and nothing is shown, never a guess.
 */
object AttemptsLeft {
    /** Lower-case, as the transport keys headers (contracts: ATTEMPTS_LEFT_HEADER). */
    const val HEADER = "x-dozor-attempts-left"

    /** The most tries a person can be told about; anything larger is not a counter of this server. */
    const val MAX = 20

    private val PLAIN = Regex("^[0-9]{1,2}$")

    fun parse(raw: String?): Int? {
        if (raw == null || !PLAIN.matches(raw)) return null
        val left = raw.toInt()
        return if (left <= MAX) left else null
    }
}
