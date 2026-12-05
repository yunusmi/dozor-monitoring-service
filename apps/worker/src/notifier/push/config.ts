// Credentials of the push providers, PROVISIONAL until the owner answers Q-17 (the APNs and FCM accounts) and Q-24 (where operator
// credentials live). Until then they are env vars of the worker (secrets live only in .env). Each provider is on when all of its vars
// are set and off when none is; some but not all of them is a configuration error at start (a typo never waits for the first page).
//
//   APNS_KEY_ID          PROVISIONAL Q-17/Q-24  the Key ID of the .p8 key (10 characters)
//   APNS_TEAM_ID         PROVISIONAL Q-17/Q-24  the Team ID of the Apple developer account (10 characters)
//   APNS_BUNDLE_ID       PROVISIONAL Q-17/Q-24  apns-topic: the bundle id of the iOS app
//   APNS_PRIVATE_KEY     PROVISIONAL Q-17/Q-24  the .p8 key itself (PKCS#8 PEM; `\n` sequences allowed on one line)
//   APNS_ENVIRONMENT     PROVISIONAL Q-17       production (default) or sandbox (development builds of the app)
//   FCM_SERVICE_ACCOUNT  PROVISIONAL Q-17/Q-24  the JSON key of a Google service account with the Firebase Messaging role
//
// No value of these vars ever reaches an error message or a log line: errors name the variable only.
import { APNS_ORIGINS, type ApnsEnvironment } from './apns.ts';
import type { ServiceAccount } from './fcm.ts';
import { GOOGLE_TOKEN_URI } from './fcm.ts';
import { privateKeyOf, PushKeyError } from './jwt.ts';
import type { KeyObject } from 'node:crypto';

export class PushConfigError extends Error {
  override readonly name = 'PushConfigError';
}

export interface ApnsConfig {
  readonly keyId: string;
  readonly teamId: string;
  readonly topic: string;
  readonly environment: ApnsEnvironment;
  readonly key: KeyObject;
}

export interface FcmConfig {
  readonly account: ServiceAccount;
}

export interface PushConfig {
  /** null: no APNs credentials, iOS devices get no push from this instance. */
  readonly apns: ApnsConfig | null;
  /** null: no FCM credentials, Android devices get no push from this instance. */
  readonly fcm: FcmConfig | null;
}

export const APNS_VARS = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID', 'APNS_PRIVATE_KEY'] as const;
export const FCM_VARS = ['FCM_SERVICE_ACCOUNT'] as const;

type Env = Readonly<Record<string, string | undefined>>;
const given = (env: Env, name: string): boolean => (env[name] ?? '') !== '';

const APPLE_ID = /^[A-Z0-9]{10}$/;
const BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){1,20}$/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const CLIENT_EMAIL = /^[a-z0-9-]{1,100}@[a-z0-9-]{1,100}\.iam\.gserviceaccount\.com$/;
const KEY_ID = /^[0-9a-f]{1,100}$/;

function apnsOf(env: Env): ApnsConfig | null {
  const set = APNS_VARS.filter((name) => given(env, name));
  if (set.length === 0) {
    if (given(env, 'APNS_ENVIRONMENT')) throw new PushConfigError('APNS_ENVIRONMENT: set without the APNs credentials');
    return null;
  }
  const missing = APNS_VARS.filter((name) => !given(env, name));
  if (missing.length > 0) throw new PushConfigError(`${missing.join(', ')}: required with the other APNS_* variables`);
  const keyId = env['APNS_KEY_ID'] ?? '';
  const teamId = env['APNS_TEAM_ID'] ?? '';
  const topic = env['APNS_BUNDLE_ID'] ?? '';
  if (!APPLE_ID.test(keyId)) throw new PushConfigError('APNS_KEY_ID: 10 upper-case letters or digits');
  if (!APPLE_ID.test(teamId)) throw new PushConfigError('APNS_TEAM_ID: 10 upper-case letters or digits');
  if (topic.length > 155 || !BUNDLE_ID.test(topic)) throw new PushConfigError('APNS_BUNDLE_ID: a bundle id such as dev.dozor.app');
  const environment = env['APNS_ENVIRONMENT'] ?? 'production';
  if (!Object.hasOwn(APNS_ORIGINS, environment)) throw new PushConfigError('APNS_ENVIRONMENT: production or sandbox');
  let key: KeyObject;
  try {
    key = privateKeyOf(env['APNS_PRIVATE_KEY'] ?? '', 'ec-p256');
  } catch (error) {
    throw new PushConfigError(`APNS_PRIVATE_KEY: ${error instanceof PushKeyError ? error.message : 'unreadable'} (the .p8 key of APNs)`);
  }
  return { keyId, teamId, topic, environment: environment === 'sandbox' ? 'sandbox' : 'production', key };
}

function field(record: object, name: string): string {
  const value: unknown = Reflect.get(record, name);
  return typeof value === 'string' ? value : '';
}

function fcmOf(env: Env): FcmConfig | null {
  if (!given(env, 'FCM_SERVICE_ACCOUNT')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(env['FCM_SERVICE_ACCOUNT'] ?? '');
  } catch {
    throw new PushConfigError('FCM_SERVICE_ACCOUNT: not JSON (the key file of a service account)');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new PushConfigError('FCM_SERVICE_ACCOUNT: not a JSON object');
  if (field(parsed, 'type') !== 'service_account') throw new PushConfigError('FCM_SERVICE_ACCOUNT: type must be service_account');
  const projectId = field(parsed, 'project_id');
  const clientEmail = field(parsed, 'client_email');
  const privateKeyId = field(parsed, 'private_key_id');
  const tokenUri = field(parsed, 'token_uri');
  if (!PROJECT_ID.test(projectId)) throw new PushConfigError('FCM_SERVICE_ACCOUNT: project_id is missing or malformed');
  if (!CLIENT_EMAIL.test(clientEmail)) throw new PushConfigError('FCM_SERVICE_ACCOUNT: client_email is not a service account address');
  if (privateKeyId !== '' && !KEY_ID.test(privateKeyId)) throw new PushConfigError('FCM_SERVICE_ACCOUNT: private_key_id is malformed');
  // The assertion goes to Google's token endpoint only, whatever the file says.
  if (tokenUri !== '' && tokenUri !== GOOGLE_TOKEN_URI) throw new PushConfigError(`FCM_SERVICE_ACCOUNT: token_uri must be ${GOOGLE_TOKEN_URI}`);
  let key: KeyObject;
  try {
    key = privateKeyOf(field(parsed, 'private_key'), 'rsa');
  } catch (error) {
    throw new PushConfigError(`FCM_SERVICE_ACCOUNT: private_key ${error instanceof PushKeyError ? error.message : 'unreadable'}`);
  }
  return { account: { projectId, clientEmail, privateKeyId: privateKeyId === '' ? null : privateKeyId, key } };
}

/** The push configuration of the env; throws PushConfigError naming the variable (never its value). */
export function pushConfigFromEnv(env: Env): PushConfig {
  return { apns: apnsOf(env), fcm: fcmOf(env) };
}

/** True when at least one provider is configured: only then does the instance have a push sender. */
export function pushEnabled(config: PushConfig): boolean {
  return config.apns !== null || config.fcm !== null;
}

/**
 * The fields of the start log line `notifier.push` (ids and switches only, never a key). With both providers off the worker logs
 * `notifier.push_off` with the variables that would turn them on.
 */
export function pushStartFields(config: PushConfig): Readonly<Record<string, unknown>> {
  return {
    apns: config.apns === null ? 'off' : config.apns.environment,
    fcm: config.fcm === null ? 'off' : 'on',
    ...(config.apns === null ? { apnsVars: [...APNS_VARS] } : {}),
    ...(config.fcm === null ? { fcmVars: [...FCM_VARS] } : {}),
    provisional: 'Q-17, Q-24',
  };
}
