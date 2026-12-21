package dev.dozor.alerts

/**
 * Whose page is it (T-317)? A page acts, opens and shows its texts only for the account it was sent to: its [AlertPush.recipient]
 * must be the signed-in user. A page without a recipient, or with nobody signed in, is nobody's here (fails closed): since T-314 the
 * notifier puts the recipient in every FCM page, so only a foreign or a malformed page comes without one. Pure: unit-tested.
 */
object RecipientGuard {
    fun mine(recipient: String?, signedInUser: String?): Boolean =
        !recipient.isNullOrEmpty() && !signedInUser.isNullOrEmpty() && recipient.equals(signedInUser, ignoreCase = true)
}

/** What [AlertsGraph.onPage] does with an incoming page. Pure: unit-tested. */
enum class PageIntake {
    /** This account's page: drawn as it is (D2, and D1 when critical). */
    SHOW,

    /**
     * Another account's page, or one without a recipient, or nobody signed in: only "sign in to answer". No texts, no buttons, no
     * full-screen alert, no incident link, and it closes nothing (a recovery of another account's page is not trusted here).
     */
    SIGN_IN_NOTICE,

    /** This account's page whose action token was already pressed (FCM may deliver twice): old news, nothing is drawn. */
    ALREADY_ANSWERED,
    ;

    companion object {
        fun of(push: AlertPush, signedInUser: String?, spent: SpentTokens): PageIntake {
            if (!RecipientGuard.mine(push.recipient, signedInUser)) return SIGN_IN_NOTICE
            if (push is IncidentPush && push.actionToken != null && spent.contains(push.actionToken)) return ALREADY_ANSWERED
            return SHOW
        }
    }
}
