package dev.dozor

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.LaunchedEffect
import dev.dozor.alerts.IncidentLinks
import dev.dozor.auth.SessionState
import dev.dozor.core.design.DozorTheme
import dev.dozor.shell.DozorApp

class MainActivity : ComponentActivity() {
    private val container get() = (application as DozorApplication).container

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // An alert asked to open an incident. A recreated activity (rotation) already handled its intent.
        if (savedInstanceState == null) offerIncidentLink(intent)
        val c = container
        setContent {
            // A link offered while the stored session was still being read is dropped if it turns out nobody is signed in:
            // it must not open for whoever signs in next.
            LaunchedEffect(Unit) {
                c.session.state.collect { if (it is SessionState.SignedOut) IncidentLinks.clear() }
            }
            DozorTheme {
                DozorApp(c)
            }
        }
    }

    /** The app was already running: an alert tap arrives here (the alert intents use SINGLE_TOP). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        offerIncidentLink(intent)
    }

    /** Signed out: the incident id is dropped (it is removed from the intent either way). */
    private fun offerIncidentLink(intent: Intent?) {
        if (container.session.state.value is SessionState.SignedOut) {
            IncidentLinks.discard(intent)
        } else {
            IncidentLinks.offer(intent)
        }
    }
}
