// Injection tokens of the sign-in module (explicit, emitDecoratorMetadata is off).

/** `AuthSettings` (settings.ts). */
export const AUTH_SETTINGS = Symbol('dozor.auth.settings');
/** `AuthMailer` (mail.ts). */
export const AUTH_MAIL = Symbol('dozor.auth.mail');
/** `PasswordHasher` of @dozor/crypto: one per process, so its limits hold for all requests. */
export const PASSWORD_HASHER = Symbol('dozor.auth.password-hasher');
/** `OAuthClient` (oauth.ts): the HTTP calls to GitHub and Google. */
export const OAUTH_CLIENT = Symbol('dozor.auth.oauth-client');
/** `LoginThrottle` and `MailCooldown` (throttle.ts): in-memory, one per process. */
export const LOGIN_THROTTLE = Symbol('dozor.auth.login-throttle');
export const MAIL_COOLDOWN = Symbol('dozor.auth.mail-cooldown');
