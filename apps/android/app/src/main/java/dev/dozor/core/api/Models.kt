package dev.dozor.core.api

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * Typed mirrors of packages/contracts (auth/index.ts, common/session.ts, me/index.ts).
 * Read side is tolerant (unknown keys ignored, new server fields never fail a parse); write side is exact.
 * Every type that holds a secret overrides toString so a stray `"$value"` in a log cannot leak it.
 */
object ApiJson {
    val instance: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        coerceInputValues = true
    }
}

@Serializable
data class ApiUser(
    val id: String,
    val email: String,
    val name: String? = null,
    val locale: String = "ru",
    val timezone: String = "UTC",
) {
    override fun toString(): String = "ApiUser(id=$id)"
}

@Serializable
data class MobileTokens(
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String,
    @SerialName("expires_in") val expiresIn: Long,
) {
    override fun toString(): String = "MobileTokens(***)"
}

/** `{user, tokens?}`: mobile clients get `tokens`; their absence on a sign-in is a protocol error for this app. */
@Serializable
data class SessionResponse(val user: ApiUser, val tokens: MobileTokens? = null)

/** Refresh answer. ASSUMPTION (not in contracts yet): the same shape as a session, `user` optional. */
@Serializable
data class RefreshResponse(val user: ApiUser? = null, val tokens: MobileTokens? = null)

@Serializable
data class SignupRequest(val email: String, val password: String) {
    override fun toString(): String = "SignupRequest(***)"
}

@Serializable
data class VerifyEmailRequest(val email: String, val code: String) {
    override fun toString(): String = "VerifyEmailRequest(***)"
}

@Serializable
data class LoginRequest(val email: String, val password: String) {
    override fun toString(): String = "LoginRequest(***)"
}

/** `{ticket, code}` of the second factor. Exactly one of this and [MfaBackupRequest] is sent. */
@Serializable
data class MfaCodeRequest(val ticket: String, val code: String) {
    override fun toString(): String = "MfaCodeRequest(***)"
}

@Serializable
data class MfaBackupRequest(val ticket: String, @SerialName("backup_code") val backupCode: String) {
    override fun toString(): String = "MfaBackupRequest(***)"
}

@Serializable
data class RefreshRequest(@SerialName("refresh_token") val refreshToken: String) {
    override fun toString(): String = "RefreshRequest(***)"
}

@Serializable
data class Accepted(val accepted: Boolean = true)

@Serializable
data class MfaSetupResponse(
    @SerialName("otpauth_url") val otpauthUrl: String,
    val secret: String,
) {
    override fun toString(): String = "MfaSetupResponse(***)"
}

@Serializable
data class MfaEnableRequest(val code: String) {
    override fun toString(): String = "MfaEnableRequest(***)"
}

@Serializable
data class MfaEnableResponse(@SerialName("backup_codes") val backupCodes: List<String>) {
    override fun toString(): String = "MfaEnableResponse(***)"
}
