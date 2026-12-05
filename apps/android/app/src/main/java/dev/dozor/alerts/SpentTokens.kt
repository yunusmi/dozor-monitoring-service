package dev.dozor.alerts

import java.security.MessageDigest

/**
 * Action tokens this device already sent. A token acts once on the server, so a second press (the shade and D1 both have buttons,
 * FCM may deliver a push twice) must go straight to the session instead of burning a round trip on a 401, and a push whose token
 * was already used is not shown again.
 * Only a SHA-256 of each token is kept, never the token; the list is bounded (tokens live 30 minutes).
 */
interface SpentTokens {
    fun contains(token: String): Boolean
    fun add(token: String)

    /** Marks [token] spent; true when it was not spent before. One atomic step, so two presses cannot both get true. */
    fun addIfAbsent(token: String): Boolean

    fun clear()
}

/** Newest last, at most [max] hashes. [load] and [save] are the persistence (SharedPreferences on the device, nothing in tests). */
class HashedSpentTokens(
    private val max: Int = MAX,
    private val load: () -> List<String> = { emptyList() },
    private val save: (List<String>) -> Unit = {},
) : SpentTokens {
    private var hashes: ArrayDeque<String>? = null

    private fun state(): ArrayDeque<String> = hashes ?: ArrayDeque(load().filter { HEX.matches(it) }.takeLast(max)).also { hashes = it }

    @Synchronized
    override fun contains(token: String): Boolean = state().contains(hash(token))

    @Synchronized
    override fun add(token: String) {
        val h = hash(token)
        val s = state()
        s.remove(h)
        s.addLast(h)
        while (s.size > max) s.removeFirst()
        save(s.toList())
    }

    @Synchronized
    override fun addIfAbsent(token: String): Boolean {
        if (contains(token)) return false
        add(token)
        return true
    }

    @Synchronized
    override fun clear() {
        hashes = ArrayDeque()
        save(emptyList())
    }

    companion object {
        const val MAX = 64
        private val HEX = Regex("^[0-9a-f]{64}$")

        fun hash(token: String): String =
            MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}
