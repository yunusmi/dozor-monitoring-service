package dev.dozor.services

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.design.Dozor

@StringRes
fun ServiceHealth.labelRes(): Int = when (this) {
    ServiceHealth.OK -> R.string.health_ok
    ServiceHealth.WARNING -> R.string.health_warning
    ServiceHealth.CRITICAL -> R.string.health_critical
    ServiceHealth.NO_DATA -> R.string.health_no_data
    ServiceHealth.MAINTENANCE -> R.string.health_maintenance
}

/** Technical names of the service types: the same in every language. */
object ServiceTypes {
    fun label(type: String): String = when (type) {
        "http" -> "HTTP"
        "postgres" -> "PostgreSQL"
        "redis" -> "Redis"
        "rabbitmq" -> "RabbitMQ"
        "kafka" -> "Kafka"
        "server" -> "Server"
        "cron" -> "Cron"
        "k8s" -> "Kubernetes"
        else -> type.take(24)
    }
}

/** Dot colour of a state: the accent is the problem colour of this design language, there is no red. */
@Composable
fun ServiceHealth.color(): Color {
    val c = Dozor.colors
    return when (this) {
        ServiceHealth.CRITICAL -> c.accent
        ServiceHealth.WARNING -> c.link
        ServiceHealth.OK -> c.healthy
        ServiceHealth.NO_DATA, ServiceHealth.MAINTENANCE -> c.textMuted
    }
}

/** Text colour of the state label: problems read in the problem colour, the rest stay quiet. */
@Composable
fun ServiceHealth.textColor(): Color {
    val c = Dozor.colors
    return when (this) {
        ServiceHealth.CRITICAL, ServiceHealth.WARNING -> c.onProblem
        else -> c.textSecondary
    }
}

@Composable
fun HealthDot(health: ServiceHealth, size: Dp = 8.dp) {
    Box(Modifier.size(size).clip(CircleShape).background(health.color()))
}
