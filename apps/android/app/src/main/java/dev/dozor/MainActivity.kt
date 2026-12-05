package dev.dozor

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import dev.dozor.alerts.IncidentLinks
import dev.dozor.core.design.DozorTheme
import dev.dozor.shell.DozorApp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // An alert asked to open an incident. A recreated activity (rotation) already handled its intent.
        if (savedInstanceState == null) IncidentLinks.offer(intent)
        val container = (application as DozorApplication).container
        setContent {
            DozorTheme {
                DozorApp(container)
            }
        }
    }

    /** The app was already running: an alert tap arrives here (the alert intents use SINGLE_TOP). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        IncidentLinks.offer(intent)
    }
}
