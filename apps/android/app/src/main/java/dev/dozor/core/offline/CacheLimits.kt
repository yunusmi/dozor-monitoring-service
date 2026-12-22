package dev.dozor.core.offline

/** Rules every list snapshot follows when it is written and when it is read back. */
object CacheLimits {
    private val SAFE_ID = Regex("^[A-Za-z0-9-]{1,64}$")

    /** Longest display name kept for a person (names are what the lists show, nothing more). */
    const val MAX_NAME = 200

    /** Ids that the app would put into a path: anything else in a slot is dropped, never sent. */
    fun isSafeId(id: String?): Boolean = id != null && SAFE_ID.matches(id)

    /** Only the names of [ids], each a plain id with a non-blank name, cut at [MAX_NAME]. */
    fun namesFor(names: Map<String, String>, ids: Set<String>): Map<String, String> =
        names.asSequence()
            .filter { (id, name) -> id in ids && isSafeId(id) && name.isNotBlank() }
            .associate { (id, name) -> id to name.take(MAX_NAME) }
}
