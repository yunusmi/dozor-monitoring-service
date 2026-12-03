package dev.dozor

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import dev.dozor.core.design.DozorTheme
import dev.dozor.shell.DozorApp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val container = (application as DozorApplication).container
        setContent {
            DozorTheme {
                DozorApp(container)
            }
        }
    }
}
