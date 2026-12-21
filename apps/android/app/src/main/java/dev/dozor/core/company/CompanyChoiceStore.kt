package dev.dozor.core.company

import android.content.SharedPreferences

/**
 * The company the person chose last, for one account: [owner] is `region|userId`. One slot only, for the account that chose last;
 * it survives a sign-out (it is no secret: an id and a name the person sees anyway) and another account never reads it.
 */
data class StoredChoice(val owner: String, val companyId: String, val companyName: String) {
    override fun toString(): String = "StoredChoice($companyId)"
}

interface CompanyChoiceStore {
    fun read(): StoredChoice?
    fun write(choice: StoredChoice)
    fun clear()
}

/** App-private preferences (the non-secret settings file of the container). */
class PrefsCompanyChoiceStore(private val prefs: SharedPreferences) : CompanyChoiceStore {

    override fun read(): StoredChoice? {
        val owner = prefs.getString(KEY_OWNER, null) ?: return null
        val id = prefs.getString(KEY_ID, null) ?: return null
        if (!SAFE_COMPANY_ID.matches(id)) return null // a damaged file never puts junk into a header
        return StoredChoice(owner, id, prefs.getString(KEY_NAME, null) ?: "")
    }

    override fun write(choice: StoredChoice) {
        prefs.edit()
            .putString(KEY_OWNER, choice.owner)
            .putString(KEY_ID, choice.companyId)
            .putString(KEY_NAME, choice.companyName)
            .apply()
    }

    override fun clear() {
        prefs.edit().remove(KEY_OWNER).remove(KEY_ID).remove(KEY_NAME).apply()
    }

    private companion object {
        const val KEY_OWNER = "company_owner"
        const val KEY_ID = "company_id"
        const val KEY_NAME = "company_name"
    }
}

/** For tests and previews. */
class InMemoryCompanyChoiceStore(@Volatile private var value: StoredChoice? = null) : CompanyChoiceStore {
    override fun read(): StoredChoice? = value
    override fun write(choice: StoredChoice) {
        value = choice
    }
    override fun clear() {
        value = null
    }
}
