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
/** `AuthMailGate` (mail-gate.ts): budgets and send slots of sign-in mail per audience, one per process (T-434). */
export const MAIL_GATE = Symbol('dozor.auth.mail-gate');
/** `ClientMailWindows` (mail-gate.ts): sign-up, resend and forgot per client and IPv6 /48 and hour, one per process (T-434). */
export const MAIL_CLIENT_WINDOW = Symbol('dozor.auth.mail-client-window');
/** `DeferredWork` (deferred.ts): the writes and mail of resend and forgot after the answer, one per process (T-434). */
export const DEFERRED_WORK = Symbol('dozor.auth.deferred-work');
