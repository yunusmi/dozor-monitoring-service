package dev.dozor.profile

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiPaths

/**
 * The `/me` API as the app sees it. Implementations: [HttpProfileSource] and, in the `demo` flavor only,
 * `FakeProfileSource`. Every failure is an [dev.dozor.core.api.ApiException].
 */
interface ProfileSource {
    suspend fun me(): ProfileMe

    /** `PATCH /me` with only the changed fields; answers the user as the server now has it. */
    suspend fun update(change: ProfileChange): ProfileMe
}

class HttpProfileSource(private val api: ApiClient) : ProfileSource {

    override suspend fun me(): ProfileMe = api.get(ApiPaths.ME, ApiMe.serializer()).toDomain()

    override suspend fun update(change: ProfileChange): ProfileMe =
        api.patch(ApiPaths.ME, change.toJson(), kotlinx.serialization.json.JsonObject.serializer(), ApiMe.serializer()).toDomain()
}
