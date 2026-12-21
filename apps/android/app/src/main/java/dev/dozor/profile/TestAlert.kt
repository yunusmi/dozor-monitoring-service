package dev.dozor.profile

import dev.dozor.alerts.DeviceAlertState

/** Where the M8 test is. */
sealed interface TestAlertPhase {
    data object Idle : TestAlertPhase

    /** Counting down; the alert is posted at [firesAt] (elapsed-realtime milliseconds). */
    data class Counting(val firesAt: Long) : TestAlertPhase

    /** Posted on the critical channel of this phone. */
    data object Delivered : TestAlertPhase

    /** Not posted: the phone does not let the app show it. */
    data class Failed(val reason: TestAlertFailure) : TestAlertPhase
}

enum class TestAlertFailure {
    /** Notifications of the app are off (or the Android 13 permission was not given). */
    NOTIFICATIONS_OFF,

    /** The critical channel is muted: the test would arrive silent, so it is not pretended to work. */
    CHANNEL_OFF,
}

/** One line of the M8 checklist. */
data class TestAlertStep(val kind: Kind, val state: State) {
    enum class Kind { LOCKED, DND, ALERT }

    enum class State { DONE, PENDING, ACTIVE, FAILED }
}

/**
 * The pure rules of M8: a local alert on the critical channel 10 seconds after the start (owner decision for T-395, as on iOS; the
 * contracts have no endpoint that pages oneself). It proves the channel, its sound and the Do Not Disturb bypass on this phone, not
 * the delivery through FCM. No full-screen D1 for the test.
 */
object TestAlertLogic {
    /** "Через 10 секунд придёт тестовый алерт" (M8). */
    const val DELAY_SECONDS = 10

    fun start(now: Long): TestAlertPhase.Counting = TestAlertPhase.Counting(now + DELAY_SECONDS * 1000L)

    /** Whole seconds left, rounded up (10 right after the start, 1 in the last second, 0 when due). */
    fun secondsLeft(firesAt: Long, now: Long): Int {
        val left = firesAt - now
        if (left <= 0) return 0
        return ((left + 999) / 1000).toInt().coerceAtMost(DELAY_SECONDS)
    }

    fun due(phase: TestAlertPhase, now: Long): Boolean = phase is TestAlertPhase.Counting && now >= phase.firesAt

    /** Whether the phone would show the test, read just before posting. Null: it would. */
    fun blocker(state: DeviceAlertState): TestAlertFailure? = when {
        !state.notificationsEnabled -> TestAlertFailure.NOTIFICATIONS_OFF
        !state.criticalChannelEnabled -> TestAlertFailure.CHANNEL_OFF
        else -> null
    }

    /**
     * The checklist. [sawLocked] and [sawDnd] stay true once seen during this test (the person locks the phone, then comes back
     * to an unlocked one to read the result).
     */
    fun steps(sawLocked: Boolean, sawDnd: Boolean, phase: TestAlertPhase): List<TestAlertStep> {
        val alert = when (phase) {
            TestAlertPhase.Idle -> TestAlertStep.State.PENDING
            is TestAlertPhase.Counting -> TestAlertStep.State.ACTIVE
            TestAlertPhase.Delivered -> TestAlertStep.State.DONE
            is TestAlertPhase.Failed -> TestAlertStep.State.FAILED
        }
        return listOf(
            TestAlertStep(TestAlertStep.Kind.LOCKED, if (sawLocked) TestAlertStep.State.DONE else TestAlertStep.State.PENDING),
            TestAlertStep(TestAlertStep.Kind.DND, if (sawDnd) TestAlertStep.State.DONE else TestAlertStep.State.PENDING),
            TestAlertStep(TestAlertStep.Kind.ALERT, alert),
        )
    }
}
