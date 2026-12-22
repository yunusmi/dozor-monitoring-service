package dev.dozor.core.company

import dev.dozor.auth.SessionObserver
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.offline.CacheScope
import dev.dozor.core.offline.OfflineCache
import dev.dozor.core.offline.OfflineStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicBoolean

/** Where the signed-in person stands with their companies. */
sealed interface CompanyState {
    /** Nobody is signed in. */
    data object SignedOut : CompanyState

    /** The list is being read for the first time in this session. */
    data object Loading : CompanyState

    /** The list could not be read and no company is chosen yet: the screen offers a retry. */
    data class Failed(val code: ApiErrorCode) : CompanyState

    /** The person is in no company (a fresh account): company screens show a notice, nothing is asked of the server. */
    data object NoCompany : CompanyState

    /** Several companies and no valid stored choice: the person picks one before any company screen opens. */
    data class Choose(val companies: List<Company>) : CompanyState

    /**
     * Requests of company routes carry [company]. [confirmed] false: the list could not be read for lack of a connection, and the
     * company is the one this account chose last on this phone (T-397), so the offline lists can be shown. Its role and scope are
     * unknown, and the list is read again until the server confirms it or says it is gone.
     */
    data class Ready(val company: Company, val companies: List<Company>, val confirmed: Boolean = true) : CompanyState
}

/** Said once to the person. */
sealed interface CompanyNotice {
    /** The chosen company is no longer among the person's companies (removed from it, or it was deleted). */
    data class Lost(val companyName: String) : CompanyNotice
}

/** What a fresh list means for the choice. Pure, so the rules are tested on their own. */
object CompanyResolver {
    sealed interface Outcome {
        data object None : Outcome
        data object Choose : Outcome
        data class Pick(val company: Company) : Outcome
    }

    /** [wanted] still in the list wins; else the only company; else the person chooses (none: [Outcome.None]). */
    fun resolve(companies: List<Company>, wanted: String?): Outcome {
        if (companies.isEmpty()) return Outcome.None
        val kept = wanted?.let { id -> companies.firstOrNull { it.id == id } }
        if (kept != null) return Outcome.Pick(kept)
        if (companies.size == 1) return Outcome.Pick(companies.first())
        return Outcome.Choose
    }
}

/**
 * The company of the session (Q-46, T-394): read from `GET /me/orgs`, chosen once and remembered per account, sent as `X-Dozor-Org` by
 * the API client ([currentId]). It follows the session (a [SessionObserver]): a sign-in starts from nothing, a sign-out forgets it.
 *
 * [generation] moves whenever the data of the screens stops being valid: a session starts or ends, the person switches company, or the
 * chosen company is lost. View models of company data reset on it, so nothing of one company is ever shown under another.
 *
 * A lost membership: the API answers `not_found` for a company the caller is not in (never `forbidden`). A list call that gets it asks
 * for [recheckSoon]; a fresh list without the chosen company drops the choice, says so once ([notice]) and resolves again.
 *
 * Offline (T-397): the [offline] cache follows the same scope. A session start adopts the account (any other account's lists go), a
 * chosen company is entered (any other company's lists go), and a sign-out, a switch, a lost company or "no company any more" wipe it.
 * When the first read of a session finds no connection, the company this account chose last on this phone is used unconfirmed
 * ([CompanyState.Ready.confirmed] false), so a restart without a connection still shows the saved lists.
 */
class CompanyStore(
    private val source: CompanySource,
    private val choices: CompanyChoiceStore,
    private val clock: () -> Long = System::currentTimeMillis,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val recheckGapMillis: Long = 10_000,
    /** A chosen company was left (switch or lost membership) inside a session: drop what was kept for it outside the view models (widgets). */
    private val onLeft: () -> Unit = {},
    /** The saved lists of the session's company (T-397); the default keeps nothing. */
    val offline: OfflineCache = OfflineCache.disabled(),
) : SessionObserver {
    private val lock = Mutex()

    private val _state = MutableStateFlow<CompanyState>(CompanyState.SignedOut)
    val state: StateFlow<CompanyState> = _state.asStateFlow()

    private val _generation = MutableStateFlow(0L)
    val generation: StateFlow<Long> = _generation.asStateFlow()

    private val _notice = MutableStateFlow<CompanyNotice?>(null)
    val notice: StateFlow<CompanyNotice?> = _notice.asStateFlow()

    /** `region|userId` of the session, null when signed out. */
    private var owner: String? = null

    /** Moves with every session start and end: an answer for an older session is dropped. */
    private var session = 0L

    /** Load order inside a session: an older answer that arrives after a newer one is dropped. */
    private var issued = 0L
    private var applied = 0L

    @Volatile
    private var current: String? = null

    private val rechecking = AtomicBoolean(false)

    @Volatile
    private var lastRecheckAt = Long.MIN_VALUE / 2

    /** The id for `X-Dozor-Org`, or null when no company is chosen (company calls are then refused before they are sent). */
    fun currentId(): String? = current

    override suspend fun started(region: String?, userId: String) {
        lock.withLock {
            val o = "${region ?: ""}|$userId"
            owner = o
            session += 1
            current = null
            _notice.value = null
            _state.value = CompanyState.Loading
            offline.adopt(o) // lists of another account never survive into this session
            bump()
        }
        // Read at once, not only when a screen opens: an alert action on a page that names no company (a server before T-415) needs
        // it too. Pressed before this read answers, such an action waits in the offline queue (IncidentsRepository) and goes out
        // with the company once it is known; a page that names its company (T-415) does not wait for it.
        scope.launch { load() }
    }

    override suspend fun ended() {
        lock.withLock {
            owner = null
            session += 1
            current = null
            _notice.value = null
            _state.value = CompanyState.SignedOut
            offline.wipe() // sign-out, a dead session, an account change: nothing of it stays on the phone
            bump()
        }
    }

    /**
     * Reads the list and resolves the company. While a company is chosen the screens keep it during the read; a failed read keeps it
     * too (offline is not a lost membership). Without a company a failure is shown with a retry.
     */
    suspend fun load() {
        val ticket = lock.withLock {
            if (owner == null) return
            if (_state.value is CompanyState.Failed) _state.value = CompanyState.Loading
            issued += 1
            session to issued
        }
        val answer: Result<CompanyList> = try {
            Result.success(source.companies())
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            Result.failure(e)
        }
        lock.withLock {
            if (ticket.first != session || ticket.second <= applied) return
            applied = ticket.second
            val list = answer.getOrElse { e ->
                val code = (e as? ApiException)?.code ?: ApiErrorCode.UNKNOWN
                when (_state.value) {
                    is CompanyState.Ready, is CompanyState.Choose, CompanyState.NoCompany -> Unit // keep what the person has
                    else -> if (!useLastChoiceOffline(code)) _state.value = CompanyState.Failed(code)
                }
                return
            }
            apply(list)
        }
    }

    /**
     * No connection and no company yet (a restart offline): the company this account chose last on this phone, unconfirmed, so the
     * saved lists can be shown. Only for "no connection": an answer of the server is never second-guessed. False: nothing stored.
     */
    private suspend fun useLastChoiceOffline(code: ApiErrorCode): Boolean {
        if (!OfflineStatus.isNoConnection(code)) return false
        val o = owner ?: return false
        val stored = choices.read()?.takeIf { it.owner == o } ?: return false
        val company = Company(
            id = stored.companyId,
            name = stored.companyName,
            slug = "",
            timezone = "UTC",
            role = CompanyRole.UNKNOWN, // role-gated actions stay hidden until the server confirms
            envScope = EnvScope.Unknown,
        )
        choose(company, listOf(company), confirmed = false)
        return true
    }

    /** The company in use was not confirmed by the server yet (see [CompanyState.Ready.confirmed]). */
    val unconfirmed: Boolean get() = (_state.value as? CompanyState.Ready)?.confirmed == false

    /**
     * On entering the shell: a retry after a failed first read, or a quiet re-read (a lost membership or a new company is noticed).
     * While the first read of the session runs ([started] launched it) nothing more is asked.
     */
    fun ensureLoaded() {
        when (_state.value) {
            is CompanyState.Failed -> scope.launch { load() }
            CompanyState.SignedOut, CompanyState.Loading -> Unit
            else -> recheckSoon()
        }
    }

    /** Re-reads the list in the background, one at a time and not more often than every [recheckGapMillis]. */
    fun recheckSoon() {
        val now = clock()
        if (now - lastRecheckAt < recheckGapMillis) return
        if (!rechecking.compareAndSet(false, true)) return
        lastRecheckAt = now
        scope.launch {
            try {
                load()
            } finally {
                rechecking.set(false)
            }
        }
    }

    /** The person picked [companyId] (the picker or the switcher). An id that is not in the list is ignored. */
    suspend fun select(companyId: String) {
        lock.withLock {
            val companies = when (val s = _state.value) {
                is CompanyState.Ready -> s.companies
                is CompanyState.Choose -> s.companies
                else -> return
            }
            val company = companies.firstOrNull { it.id == companyId } ?: return
            choose(company, companies)
        }
    }

    fun consumeNotice() {
        _notice.value = null
    }

    private suspend fun apply(list: CompanyList) {
        val companies = list.items
        val o = owner ?: return
        val stored = choices.read()?.takeIf { it.owner == o }
        val chosenNow = (_state.value as? CompanyState.Ready)?.company
        val wanted = current ?: stored?.companyId
        val lost = wanted != null && companies.none { it.id == wanted }
        if (lost) {
            val name = chosenNow?.takeIf { it.id == wanted }?.label ?: stored?.takeIf { it.companyId == wanted }?.companyName ?: ""
            _notice.value = CompanyNotice.Lost(name)
            if (stored != null) choices.clear()
            offline.wipe() // the saved lists of a company the person is no longer in, also when it was never entered in this run
        }
        when (val outcome = CompanyResolver.resolve(companies, if (lost) null else wanted)) {
            CompanyResolver.Outcome.None -> unset(CompanyState.NoCompany)
            CompanyResolver.Outcome.Choose -> unset(CompanyState.Choose(companies))
            is CompanyResolver.Outcome.Pick -> choose(outcome.company, companies)
        }
    }

    private suspend fun unset(next: CompanyState) {
        val had = current
        current = null
        _state.value = next
        if (had != null) {
            offline.wipe()
            left()
        }
    }

    /**
     * Order matters for the offline cache:
     *  1. [current] (what `X-Dozor-Org` carries) moves first, so a cache ticket for the new company can only be taken once requests
     *     already name it: a refresh of the old company's view model never gets a ticket of the new one for an answer of the old one.
     *     A ticket of the old company taken before is voided by the wipe/enter that follows.
     *  2. The cache moves to the new scope (a switch wipes the old company's lists first).
     *  3. Then [_state] becomes Ready, which is what creates the new company's view models, and the generation moves.
     */
    private suspend fun choose(company: Company, companies: List<Company>, confirmed: Boolean = true) {
        val o = owner ?: return
        val previous = current
        current = company.id
        val cacheScope = CacheScope(o, company.id)
        when {
            previous == company.id -> offline.enter(cacheScope) // the same scope: nothing changes
            previous != null -> {
                offline.wipe()
                offline.enter(cacheScope)
            }
            else -> offline.enter(cacheScope)
        }
        _state.value = CompanyState.Ready(company, companies, confirmed)
        // An unconfirmed company is the stored choice itself: nothing to write.
        val stored = choices.read()
        if (confirmed && (stored == null || stored.owner != o || stored.companyId != company.id || stored.companyName != company.label)) {
            choices.write(StoredChoice(o, company.id, company.label))
        }
        when {
            previous == company.id -> Unit // the same company (a re-read, a rename, a confirmation): what the screens show stays valid
            previous != null -> left()
            else -> bump()
        }
    }

    /** The screens drop what they show first (generation), then the rest is told. */
    private fun left() {
        bump()
        try {
            onLeft()
        } catch (e: RuntimeException) {
            // clean-up outside the store must never break the switch
        }
    }

    private fun bump() {
        _generation.value = _generation.value + 1
    }
}
