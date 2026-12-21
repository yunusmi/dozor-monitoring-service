package dev.dozor.profile

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.dozor.R
import dev.dozor.alerts.AlertChannel
import dev.dozor.alerts.AlertSystem
import dev.dozor.alerts.DeviceAlertState
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * The phone side of M8: what the phone allows, whether it is locked or in Do Not Disturb, the test notification itself and a wake-up
 * alarm. The alarm (`ELAPSED_REALTIME_WAKEUP`, a listener: no receiver, no permission) wakes a phone that went to sleep after it was
 * locked; the screen's own ticker posts it when the phone is awake anyway. Whichever comes first posts, once.
 */
class TestAlertDevice(context: Context) {
    private val app = context.applicationContext
    private val alarms = app.getSystemService(AlarmManager::class.java)
    private var listener: AlarmManager.OnAlarmListener? = null

    fun alertState(): DeviceAlertState {
        AlertSystem.ensureChannels(app)
        return AlertSystem.state(app)
    }

    /** The keyguard is up, or the screen is off. */
    fun locked(): Boolean {
        val keyguard = app.getSystemService(KeyguardManager::class.java)
        val power = app.getSystemService(PowerManager::class.java)
        return keyguard?.isKeyguardLocked == true || power?.isInteractive == false
    }

    /** Do Not Disturb (any filter but "all"); readable without the notification-policy permission. */
    fun dndOn(): Boolean {
        val filter = app.getSystemService(NotificationManager::class.java)?.currentInterruptionFilter ?: return false
        return filter != NotificationManager.INTERRUPTION_FILTER_ALL && filter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN
    }

    /** Posts the test on the critical channel (its sound, its Do Not Disturb bypass). True when the system took it. */
    @SuppressLint("MissingPermission") // checked just before by alertState(); a refusal is caught below
    fun post(): Boolean {
        val launch = app.packageManager.getLaunchIntentForPackage(app.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val notification = NotificationCompat.Builder(app, AlertChannel.CRITICAL.id)
            .setSmallIcon(R.drawable.ph_bell_ringing)
            .setContentTitle(app.getString(R.string.test_notification_title))
            .setContentText(app.getString(R.string.test_notification_body))
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC) // nothing private in it
            .setAutoCancel(true)
            .apply {
                if (launch != null) {
                    setContentIntent(PendingIntent.getActivity(app, REQUEST_CODE, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
                }
            }
            .build()
        return try {
            // A tag of its own: the id can never replace a page (pages are posted without a tag).
            NotificationManagerCompat.from(app).notify(TAG, NOTIFICATION_ID, notification)
            true
        } catch (e: SecurityException) {
            false
        }
    }

    fun wakeAt(elapsedMillis: Long, onAlarm: () -> Unit) {
        cancelWake()
        val l = AlarmManager.OnAlarmListener { onAlarm() }
        listener = l
        try {
            alarms?.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, elapsedMillis, TAG, l, null)
        } catch (e: SecurityException) {
            listener = null // the ticker still posts while the phone is awake
        }
    }

    fun cancelWake() {
        val l = listener ?: return
        listener = null
        alarms?.cancel(l)
    }

    private companion object {
        const val TAG = "dozor.test"
        const val NOTIFICATION_ID = 1
        const val REQUEST_CODE = 0x7E57
    }
}

data class TestAlertState(
    val phase: TestAlertPhase = TestAlertPhase.Idle,
    val now: Long = 0,
    val sawLocked: Boolean = false,
    val sawDnd: Boolean = false,
) {
    val steps: List<TestAlertStep> get() = TestAlertLogic.steps(sawLocked, sawDnd, phase)
    val secondsLeft: Int
        get() = when (val p = phase) {
            is TestAlertPhase.Counting -> TestAlertLogic.secondsLeft(p.firesAt, now)
            TestAlertPhase.Idle -> TestAlertLogic.DELAY_SECONDS
            else -> 0
        }
}

/** M8: the countdown, the checklist and the one local test alert. */
class TestAlertViewModel(
    private val device: TestAlertDevice,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
) : ViewModel() {
    private val _state = MutableStateFlow(TestAlertState(now = clock()))
    val state: StateFlow<TestAlertState> = _state.asStateFlow()
    private var ticker: Job? = null

    /** The first start when the screen opens; nothing after a result. */
    fun startIfIdle() {
        if (_state.value.phase == TestAlertPhase.Idle) start()
    }

    /** Starts a test (again after a result); a running one goes on. A phone that would not show it fails at once. */
    fun start() {
        if (_state.value.phase is TestAlertPhase.Counting) return
        val now = clock()
        val blocker = TestAlertLogic.blocker(device.alertState())
        if (blocker != null) {
            _state.value = TestAlertState(TestAlertPhase.Failed(blocker), now)
            return
        }
        val counting = TestAlertLogic.start(now)
        _state.value = TestAlertState(counting, now)
        device.wakeAt(counting.firesAt) { fire() }
        ticker?.cancel()
        ticker = viewModelScope.launch {
            while (isActive && _state.value.phase is TestAlertPhase.Counting) {
                sample()
                if (TestAlertLogic.due(_state.value.phase, _state.value.now)) fire() else delay(TICK_MILLIS)
            }
        }
    }

    private fun sample() {
        val locked = device.locked()
        val dnd = device.dndOn()
        _state.update { it.copy(now = clock(), sawLocked = it.sawLocked || locked, sawDnd = it.sawDnd || dnd) }
    }

    private fun fire() {
        if (_state.value.phase !is TestAlertPhase.Counting) return
        sample()
        device.cancelWake()
        val blocker = TestAlertLogic.blocker(device.alertState())
        val phase = when {
            blocker != null -> TestAlertPhase.Failed(blocker)
            device.post() -> TestAlertPhase.Delivered
            else -> TestAlertPhase.Failed(TestAlertFailure.NOTIFICATIONS_OFF)
        }
        _state.update { it.copy(phase = phase) }
    }

    /** Skip or leave: nothing is posted later. */
    fun stop() {
        ticker?.cancel()
        device.cancelWake()
        if (_state.value.phase is TestAlertPhase.Counting) _state.update { it.copy(phase = TestAlertPhase.Idle) }
    }

    override fun onCleared() {
        stop()
    }

    private companion object {
        const val TICK_MILLIS = 250L
    }
}
