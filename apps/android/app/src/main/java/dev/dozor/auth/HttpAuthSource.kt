package dev.dozor.auth

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import dev.dozor.core.api.LoginRequest
import dev.dozor.core.api.MfaBackupRequest
import dev.dozor.core.api.MfaCodeRequest
import dev.dozor.core.api.MfaEnableRequest
import dev.dozor.core.api.MfaEnableResponse
import dev.dozor.core.api.MfaSetupResponse
import dev.dozor.core.api.MobileTokens
import dev.dozor.core.api.RefreshRequest
import dev.dozor.core.api.RefreshResponse
import dev.dozor.core.api.Region
import dev.dozor.core.api.SessionResponse
import dev.dozor.core.api.SignupRequest
import dev.dozor.core.api.VerifyEmailRequest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/** [AuthSource] over the REST API. The unauthenticated calls never send a Bearer token. */
class HttpAuthSource(private val api: ApiClient) : AuthSource {

    override suspend fun signup(email: String, password: String) {
        api.postUnit(ApiPaths.SIGNUP, SignupRequest(email, password), SignupRequest.serializer(), authenticated = false)
    }

    override suspend fun verifyEmail(email: String, code: String): AuthSession =
        api.post(
            ApiPaths.VERIFY_EMAIL,
            VerifyEmailRequest(email, code),
            VerifyEmailRequest.serializer(),
            SessionResponse.serializer(),
            authenticated = false,
        ).toAuthSession()

    override suspend fun login(email: String, password: String): LoginOutcome {
        val answer = api.postForJson(ApiPaths.LOGIN, LoginRequest(email, password), LoginRequest.serializer())
        return parseLogin(answer)
    }

    internal fun parseLogin(answer: JsonObject): LoginOutcome {
        val mfa = (answer["mfa_required"] as? JsonPrimitive)?.booleanOrNull
        if (mfa == true) {
            val ticket = (answer["mfa_ticket"] as? JsonPrimitive)?.contentOrNull
            if (ticket.isNullOrEmpty()) throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
            return LoginOutcome.MfaRequired(ticket)
        }
        return LoginOutcome.Authenticated(api.decodeElement(answer, SessionResponse.serializer()).toAuthSession())
    }

    override suspend fun mfaWithCode(ticket: String, code: String): AuthSession =
        api.post(ApiPaths.MFA, MfaCodeRequest(ticket, code), MfaCodeRequest.serializer(), SessionResponse.serializer(), authenticated = false)
            .toAuthSession()

    override suspend fun mfaWithBackupCode(ticket: String, backupCode: String): AuthSession =
        api.post(ApiPaths.MFA, MfaBackupRequest(ticket, backupCode), MfaBackupRequest.serializer(), SessionResponse.serializer(), authenticated = false)
            .toAuthSession()

    override suspend fun pair(code: String): AuthSession =
        api.post(PAIRING_PATH, PairingRequest(code), PairingRequest.serializer(), SessionResponse.serializer(), authenticated = false)
            .toAuthSession()

    override suspend fun refresh(refreshToken: String): MobileTokens {
        val answer = api.post(
            ApiPaths.REFRESH,
            RefreshRequest(refreshToken),
            RefreshRequest.serializer(),
            RefreshResponse.serializer(),
            authenticated = false,
        )
        return answer.tokens ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
    }

    override suspend fun logout(refreshToken: String, region: String?) {
        api.postUnit(
            ApiPaths.LOGOUT,
            RefreshRequest(refreshToken),
            RefreshRequest.serializer(),
            authenticated = false,
            region = Region.fromWire(region),
        )
    }

    override suspend fun mfaSetup(): MfaSetup {
        val r = api.postEmpty(ApiPaths.ME_MFA_SETUP, MfaSetupResponse.serializer())
        return MfaSetup(r.otpauthUrl, r.secret)
    }

    override suspend fun mfaEnable(code: String): List<String> =
        api.post(ApiPaths.ME_MFA_ENABLE, MfaEnableRequest(code), MfaEnableRequest.serializer(), MfaEnableResponse.serializer())
            .backupCodes
}

/** `auth.pairing` of the contracts (ApiPaths lives in core/api, outside this task). An `/auth` route: never carries X-Dozor-Org. */
internal const val PAIRING_PATH = "/api/v1/auth/pairing"

internal fun SessionResponse.toAuthSession(): AuthSession {
    val t = tokens ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE) // a mobile client must get tokens in the body
    return AuthSession(user, t)
}
