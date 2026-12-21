import { z } from 'zod';
import {
  Email,
  EnvKey,
  EnvScope,
  IanaTimeZone,
  LIMITS,
  Locale,
  type Mode,
  ClockTime,
  NONE,
  NewPassword,
  PASSWORD_MAX_LENGTH,
  SixDigitCode,
  BackupCode,
  NoContent,
  obj,
  Name,
  Role,
  Severity,
  Slug,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  text,
} from '../common/index.ts';

export const Me = z.object({
  id: Uuid,
  email: Email,
  name: text(120).nullable(),
  locale: Locale,
  timezone: IanaTimeZone,
  mfa_enabled: z.boolean(),
  created_at: Timestamp,
});

/**
 * `GET /me/orgs` (T-374, Q-46): the companies of the signed-in person, so the web panel can fill its switcher and send `X-Dozor-Org` on
 * paths without `{org}`. At most `MAX_ME_ORGS`, by name (then id); a person in more companies sees the first ones and `truncated: true`
 * (there is no next page: the limit is open, see the T-374 report). Per company:
 *  - `role` and `env_scope` of the membership. `env_scope`: `null` = every environment; a list = only these ids (archived and deleted
 *    environments are left out, so the list can only be narrower than the stored one, never wider; an empty list = none).
 *  - `environments`: the environments the member may see, not archived, in the order of creation (as `GET /environments`).
 */
export const MAX_ME_ORGS = 200;
export const MeOrgEnvironment = z.object({ id: Uuid, key: EnvKey, name: Name });
export const MeOrg = z.object({
  id: Uuid,
  name: Name,
  slug: Slug,
  timezone: IanaTimeZone,
  role: Role,
  env_scope: EnvScope,
  environments: list(MeOrgEnvironment, LIMITS.environments),
});
export const MeOrgsResponse = z.object({ items: list(MeOrg, MAX_ME_ORGS), truncated: z.boolean() });

/** `PATCH /me`: name, time zone, language. */
export const UpdateMeRequest = z.strictObject({
  name: Name.optional(),
  timezone: IanaTimeZone.optional(),
  locale: Locale.optional(),
});

export const SessionInfo = z.object({
  id: Uuid,
  device: text(200).nullable(),
  ip: text(64).nullable(),
  user_agent: text(512).nullable(),
  last_seen_at: Timestamp,
  current: z.boolean(),
});

export const MfaSetupResponse = z.object({ otpauth_url: text(2048, 1), secret: text(128, 1) });
export const MfaEnableRequest = z.strictObject({ code: SixDigitCode });
export const MfaEnableResponse = z.object({ backup_codes: list(BackupCode, 20) });

export const DEVICE_PLATFORMS = ['ios', 'android', 'web'] as const;
export const DevicePlatform = z.enum(DEVICE_PLATFORMS);
export const RegisterDeviceRequest = z.strictObject({
  platform: DevicePlatform,
  push_token: text(4096, 1),
  critical_allowed: z.boolean(),
});
/** The push token itself is not echoed back. */
export const Device = z.object({
  id: Uuid,
  platform: DevicePlatform,
  critical_allowed: z.boolean(),
  last_seen_at: Timestamp.nullable(),
});

/**
 * `GET /me/devices` (T-392, X1 «Подключено», M5): the push devices of the person, newest first (last_seen_at, then the newest row).
 * Registration keeps 20 of them (apps/api me.controller DEVICES_KEPT); the bound of the answer leaves room for rows of before that
 * trim, so every row stays visible and removable. No token, no model name (the table stores none).
 */
export const MAX_ME_DEVICES = 100;
export const DevicesList = list(Device, MAX_ME_DEVICES);

/** `expires_at`: until when `auth.pairing` takes the code (single use). Always sent by the server; optional here so older clients parse. */
export const PairingCode = z.object({ qr_payload: text(4096, 1), expires_at: Timestamp.optional() });

/**
 * `POST /me/telegram/link` (T-302): `https://t.me/<bot>?start=<code>` of the shared Dozor bot. Opening it in Telegram and pressing
 * «Start» links that Telegram account to the caller (the bot's webhook gets `/start <code>`). The code is signed (person, link id,
 * expiry), works once, and only the newest link of the person works. A bearer credential until then: never stored for a replay.
 */
export const TelegramLink = z.object({ url: text(200, 1), expires_at: Timestamp });

/** A current TOTP code or a backup code confirms a change of the second factor. */
export const SecondFactorProof = z.union([z.strictObject({ code: SixDigitCode }), z.strictObject({ backup_code: BackupCode })]);
export const ChangePasswordRequest = z.strictObject({ current_password: text(PASSWORD_MAX_LENGTH, 1), password: NewPassword });

// ---- personal notification rules (GET/PUT /me/notification-rules): DATA_MODEL user_rules ----
export const PERSONAL_CHANNELS = ['push', 'telegram', 'email'] as const;
export const PersonalChannel = z.enum(PERSONAL_CHANNELS);
export const NotificationStep = (m: Mode) => obj(m, { channel: PersonalChannel, delay_s: z.int().min(0).max(86_400) });
export const QuietHours = (m: Mode) => obj(m, { from: ClockTime, to: ClockTime, timezone: IanaTimeZone.optional() });
export const UserRule = (m: Mode) =>
  obj(m, {
    severity: Severity,
    steps: z.array(NotificationStep(m)).min(1).max(10),
    quiet_hours: QuietHours(m).nullable(),
    only_on_shift: z.boolean(),
  });
/**
 * `recovery` (T-392, M5 «Recovery — когда сервис поднялся»): whether a recovery message reaches this member through their personal
 * contacts when they were among the people paged (company channels of the recovery routes are not affected). One switch per member of
 * the company, not per severity.
 *  - request: absent = the stored choice is kept (a client of before T-392 replaces the rules and never touches the switch);
 *  - response: the value in force (the stored choice, or the server's default for a member who never chose: an open product question,
 *    see the T-392 report). Absent = this server does not store the switch yet; a client then hides it and never sends it.
 */
export const UserRulesBody = z.strictObject({ rules: z.array(UserRule('req')).max(10), recovery: z.boolean().optional() });
export const UserRulesResponse = z.object({ rules: list(UserRule('res'), 10), recovery: z.boolean().optional() });

/**
 * Q-52 (owner 2026-12-01): the limits the API checks a personal rule against on save (apps/api alerting/documents.ts PERSONAL_LIMITS)
 * and the worker reads with (notifier core/params.ts). KEEP IN STEP with both; clients check them before sending. The schemas above
 * stay wider (86 400 s) so that no stored rule of before Q-52 stops parsing.
 */
export const PERSONAL_RULE_LIMITS = Object.freeze({ maxSteps: 10, maxDelayS: 60 * 60 });


/** Current user */
export const meGet = defineEndpoint({ ...NONE, id: 'me.get', minRole: 'user', method: 'GET', path: '/api/v1/me', auth: USER, response: Me, summary: 'Current user' });

/** Change name, time zone, language */
export const meUpdate = defineEndpoint({ ...NONE, id: 'me.update', minRole: 'user', method: 'PATCH', path: '/api/v1/me', auth: USER, body: UpdateMeRequest, response: Me, summary: 'Change name, time zone, language' });

/** Active sessions */
export const meSessionsList = defineEndpoint({ ...NONE, id: 'me.sessions.list', minRole: 'user', method: 'GET', path: '/api/v1/me/sessions', auth: USER, response: list(SessionInfo, 200), summary: 'Active sessions' });

/** Sign a session out */
export const meSessionsRevoke = defineEndpoint({ ...NONE, id: 'me.sessions.revoke', minRole: 'user', method: 'DELETE', path: '/api/v1/me/sessions/{id}', auth: USER, params: z.strictObject({ id: Uuid }), response: NoContent, status: 204, summary: 'Sign a session out' });

/** Start TOTP setup */
export const meMfaSetup = defineEndpoint({ ...NONE, id: 'me.mfa.setup', minRole: 'user', storeResponse: false, method: 'POST', path: '/api/v1/me/mfa/setup', auth: USER, response: MfaSetupResponse, status: 200, summary: 'Start TOTP setup' });

/** Confirm TOTP, get the backup codes once */
export const meMfaEnable = defineEndpoint({ ...NONE, id: 'me.mfa.enable', minRole: 'user', storeResponse: false, method: 'POST', path: '/api/v1/me/mfa/enable', auth: USER, body: MfaEnableRequest, response: MfaEnableResponse, status: 200, summary: 'Confirm TOTP, get the backup codes once' });

/** Register a push device */
export const meDevicesRegister = defineEndpoint({ ...NONE, id: 'me.devices.register', minRole: 'user', method: 'POST', path: '/api/v1/me/devices', auth: USER, body: RegisterDeviceRequest, response: Device, summary: 'Register a push device' });

/** QR payload to sign in to the mobile app */
export const mePairingCode = defineEndpoint({ ...NONE, id: 'me.pairingCode', minRole: 'user', storeResponse: false, method: 'POST', path: '/api/v1/me/pairing-code', auth: USER, response: PairingCode, status: 200, summary: 'QR payload to sign in to the mobile app' });

/** "Sign out everywhere else": every session of the person except the one of this request. */
export const meSessionsRevokeOthers = defineEndpoint({ ...NONE, id: 'me.sessions.revokeOthers', minRole: 'user', method: 'DELETE', path: '/api/v1/me/sessions', auth: USER, response: NoContent, status: 204, summary: 'Sign out every other session' });

/** Change the password with the current one; the other sessions end. */
export const mePasswordChange = defineEndpoint({ ...NONE, id: 'me.password.change', minRole: 'user', method: 'POST', path: '/api/v1/me/password', auth: USER, body: ChangePasswordRequest, response: NoContent, status: 204, summary: 'Change the password' });

/** A new set of backup codes (the old set stops working), shown once. */
export const meMfaBackupCodes = defineEndpoint({ ...NONE, id: 'me.mfa.backupCodes', minRole: 'user', storeResponse: false, method: 'POST', path: '/api/v1/me/mfa/backup-codes', auth: USER, body: SecondFactorProof, response: MfaEnableResponse, status: 200, summary: 'Replace the backup codes, get the new ones once' });

/** Turn the second factor off (a company policy that demands it is not modelled yet). */
export const meMfaDisable = defineEndpoint({ ...NONE, id: 'me.mfa.disable', minRole: 'user', method: 'POST', path: '/api/v1/me/mfa/disable', auth: USER, body: SecondFactorProof, response: NoContent, status: 204, summary: 'Turn the second factor off' });

/**
 * Personal notification rules. They are rules of a MEMBER (`user_rules` has `org_id`, BUSINESS_LOGIC 6), so the
 * level is `viewer` (a membership is checked), not `user`.
 *
 * The action is `me.settings` of core (T-332), the member's own personal settings, of reach `self`: the rows are the
 * member's own (the handler reads and writes only `user_id` = the caller) and name no object of the company, so a member
 * limited to some environments may keep them too; nothing of another person is shown or changed.
 */
export const meNotificationRulesGet = defineEndpoint({ ...NONE, id: 'me.notificationRules.get', action: 'me.settings', minRole: 'viewer', method: 'GET', path: '/api/v1/me/notification-rules', auth: USER, response: UserRulesResponse, summary: 'Personal notification rules' });

/** Replace personal notification rules */
export const meNotificationRulesPut = defineEndpoint({ ...NONE, id: 'me.notificationRules.put', action: 'me.settings', minRole: 'viewer', method: 'PUT', path: '/api/v1/me/notification-rules', auth: USER, body: UserRulesBody, response: UserRulesResponse, summary: 'Replace personal notification rules' });

/** A link that connects a Telegram account (T-302); 503 `unavailable` while the server has no shared bot configured. */
export const meTelegramLink = defineEndpoint({ ...NONE, id: 'me.telegram.link', minRole: 'user', storeResponse: false, method: 'POST', path: '/api/v1/me/telegram/link', auth: USER, response: TelegramLink, status: 200, summary: 'A Telegram link that connects a Telegram account to the own account' });

/**
 * The companies of the user (T-374, Q-46). An account route (`user`): it names no company, so it needs no `X-Dozor-Org`, and a person
 * without a company gets `{items: []}`. The rows come from the account scope (app.user_id): the policies show only the own memberships,
 * their companies and the environments they reach.
 */
export const meOrgsList = defineEndpoint({ ...NONE, id: 'me.orgs.list', minRole: 'user', method: 'GET', path: '/api/v1/me/orgs', auth: USER, response: MeOrgsResponse, summary: 'Companies of the user with role and environments' });

/**
 * The push devices of the person (T-392, X1 / M5). Account routes (`user`): a device belongs to the account, not to a company. Removing
 * one stops pushes to it at once (the sender reads the rows at delivery); the app registers it again on its next start while it is
 * still signed in, so ending its session (`DELETE /me/sessions/{id}`) is what keeps a phone out.
 */
export const meDevicesList = defineEndpoint({ ...NONE, id: 'me.devices.list', minRole: 'user', method: 'GET', path: '/api/v1/me/devices', auth: USER, response: DevicesList, summary: 'Push devices of the person' });

/** Remove a push device of the own account; another person's device and a removed one are the same 404. */
export const meDevicesDelete = defineEndpoint({ ...NONE, id: 'me.devices.delete', minRole: 'user', method: 'DELETE', path: '/api/v1/me/devices/{id}', auth: USER, params: z.strictObject({ id: Uuid }), response: NoContent, status: 204, summary: 'Remove a push device' });

export const endpoints = [meGet, meUpdate, meSessionsList, meSessionsRevoke, meMfaSetup, meMfaEnable, meDevicesRegister, mePairingCode, meNotificationRulesGet, meNotificationRulesPut, meSessionsRevokeOthers, mePasswordChange, meMfaBackupCodes, meMfaDisable, meTelegramLink, meOrgsList, meDevicesList, meDevicesDelete] as const;
