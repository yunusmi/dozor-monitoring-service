package dev.dozor.profile

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiPaths
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The `/me` API as the app sees it. Implementations: [HttpProfileSource] and, in the `demo` flavor only,
 * `FakeProfileSource`. Every failure is an [dev.dozor.core.api.ApiException].
 */
interface ProfileSource {
    suspend fun me(): ProfileMe

    /** `PATCH /me` with only the changed fields; answers the user as the server now has it. */
    suspend fun update(change: ProfileChange): ProfileMe

    /** `GET /me/notification-rules` of the current company (a company route: `X-Dozor-Org`). */
    suspend fun notificationRules(): NotificationRules

    /** `PUT /me/notification-rules`: replaces the whole document; answers it as stored. [idempotencyKey] is kept across a retry. */
    suspend fun putNotificationRules(rules: NotificationRules, idempotencyKey: String): NotificationRules

    /** `POST /me/telegram/link` (an account route): a fresh one-time link, checked by [TelegramLinks]. */
    suspend fun telegramLink(): TelegramLink
}

/** Paths of the profile calls (contracts `me/index.ts`). */
object ProfilePaths {
    const val NOTIFICATION_RULES = "/api/v1/me/notification-rules"
    const val TELEGRAM_LINK = "/api/v1/me/telegram/link"
}

class HttpProfileSource(private val api: ApiClient) : ProfileSource {

    override suspend fun me(): ProfileMe = api.get(ApiPaths.ME, ApiMe.serializer()).toDomain()

    override suspend fun update(change: ProfileChange): ProfileMe =
        api.patch(ApiPaths.ME, change.toJson(), JsonObject.serializer(), ApiMe.serializer()).toDomain()

    override suspend fun notificationRules(): NotificationRules =
        NotificationRulesWire.decode(api.get(ProfilePaths.NOTIFICATION_RULES, JsonElement.serializer()))

    override suspend fun putNotificationRules(rules: NotificationRules, idempotencyKey: String): NotificationRules =
        NotificationRulesWire.decode(
            api.put(
                ProfilePaths.NOTIFICATION_RULES,
                NotificationRulesWire.encode(rules),
                JsonObject.serializer(),
                JsonElement.serializer(),
                idempotencyKey = idempotencyKey,
            ),
        )

    override suspend fun telegramLink(): TelegramLink =
        TelegramLinks.from(api.postEmpty(ProfilePaths.TELEGRAM_LINK, ApiTelegramLink.serializer()))
}
