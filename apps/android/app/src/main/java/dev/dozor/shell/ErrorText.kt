package dev.dozor.shell

import androidx.annotation.StringRes
import dev.dozor.R
import dev.dozor.auth.messageRes
import dev.dozor.core.api.ApiErrorCode

/** Text of an error on the services, on-call and profile screens (the incident screens have their own: "incident not found"). */
@StringRes
fun ApiErrorCode.generalMessageRes(): Int = when (this) {
    ApiErrorCode.FORBIDDEN, ApiErrorCode.INSUFFICIENT_SCOPE, ApiErrorCode.ENV_SCOPE_DENIED -> R.string.error_forbidden
    ApiErrorCode.NOT_FOUND -> R.string.error_not_found_item
    ApiErrorCode.CONFLICT, ApiErrorCode.INVALID_STATE -> R.string.error_conflict_item
    else -> messageRes()
}
