// Shared by the database tests of `auth` and `me` (never imported by the API): the real modules on the database of a slot, a mailer
// that keeps the mail, a fake OAuth provider, recorded session events, a movable clock and a small HTTP client.
import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { defineMeModule } from '../me/module.ts';
import type { DeferredWork } from './deferred.ts';
import type { AuthMail } from './mail.ts';
import { defineAuthModules } from './module.ts';
import type { OAuthClient, OAuthIdentity } from './oauth.ts';
import { type AuthSettings, MAIL_LIMITS_DEVELOPMENT, PASSWORD_CHANGE_LIMITS_DEVELOPMENT } from './settings.ts';
import { DEFERRED_WORK } from './tokens.ts';

export const SETTINGS: AuthSettings = {
  publicUrl: 'http://127.0.0.1:5173',
  secureCookies: false,
  oauth: { github: { clientId: 'client-id', clientSecret: 'client-secret' } },
  smtp: null,
  hasher: { maxConcurrent: 2, maxQueued: 8 },
  // Every test client is 127.0.0.1: the limits of a development process (the tests of the limits set their own, T-434).
  mailLimits: MAIL_LIMITS_DEVELOPMENT,
  // The same for password changes (the limit of T-448 sets its own in me.integration.ts).
  passwordChanges: PASSWORD_CHANGE_LIMITS_DEVELOPMENT,
};

export interface StartOptions {
  /** Default: SETTINGS. */
  readonly settings?: AuthSettings;
  /** TRUSTED_PROXIES of the API: with 127.0.0.1 a test names its client in X-Forwarded-For. */
  readonly trustedProxies?: readonly string[];
}

export interface TestAuthApi {
  readonly app: INestApplication;
  readonly base: string;
  readonly host: string;
  readonly mails: AuthMail[];
  readonly ended: string[];
  readonly logs: string[];
  /** What the fake provider answers for the next code. */
  identity: OAuthIdentity;
  advance(ms: number): void;
  /** The clock of the API in milliseconds. */
  now(): number;
  close(): Promise<void>;
}

export async function startAuthApi(database: ApiDatabase, options: StartOptions = {}): Promise<TestAuthApi> {
  let offset = 0;
  const clock = (): Date => new Date(Date.now() + offset);
  const mails: AuthMail[] = [];
  const ended: string[] = [];
  const logs: string[] = [];
  const state: { identity: OAuthIdentity } = { identity: { subject: '1', email: null, emailVerified: false, name: null } };
  const oauthClient: OAuthClient = {
    authorizeUrl: (provider, input) => `https://${provider}.example.test/authorize?state=${input.state}&challenge=${input.codeChallenge}`,
    exchange: (_provider, input) => (input.code === 'good' ? Promise.resolve(state.identity) : Promise.reject(new Error('refused'))),
  };
  const modules = defineAuthModules({
    settings: options.settings ?? SETTINGS,
    mailer: { send: (mail) => mails.push(mail) },
    oauthClient,
    sessionEvents: { sessionEnded: (hook, userId) => hook.afterCommit(() => void ended.push(userId)) },
  });
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => logs.push(line)),
    clock,
    modules: [modules.auth, defineMeModule(modules.core)],
    ...(options.trustedProxies === undefined ? {} : { trustedProxies: options.trustedProxies }),
  });
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  return {
    app,
    base,
    host: new URL(base).host,
    mails,
    ended,
    logs,
    get identity() {
      return state.identity;
    },
    set identity(value: OAuthIdentity) {
      state.identity = value;
    },
    advance: (ms) => {
      offset += ms;
    },
    now: () => clock().getTime(),
    close: () => app.close(),
  };
}

/** Lets the 'finish' callbacks of the last answers run, then waits for the work after the answer (resend, forgot; T-434). */
export async function drain(api: TestAuthApi): Promise<void> {
  await settle();
  await api.app.get<DeferredWork>(DEFERRED_WORK, { strict: false }).idle();
}

export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string; message: string } };
  readonly headers: Headers;
  readonly cookies: string[];
}

export interface CallOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly cookie?: string | undefined;
  readonly bearer?: string;
  /** Default: `same` (Sec-Fetch-Site: same-origin), as a page of the web app sends. */
  readonly site?: 'same' | 'cross' | 'none';
  readonly client?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export async function call(api: TestAuthApi, path: string, options: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...options.headers };
  const site = options.site ?? 'same';
  if (site === 'same') headers['sec-fetch-site'] = 'same-origin';
  if (site === 'cross') headers['sec-fetch-site'] = 'cross-site';
  if (options.cookie !== undefined) headers['cookie'] = options.cookie;
  if (options.bearer !== undefined) headers['authorization'] = `Bearer ${options.bearer}`;
  if (options.client !== undefined) headers['x-dozor-client'] = options.client;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api.base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    redirect: 'manual',
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const type = response.headers.get('content-type') ?? '';
  const body = type.startsWith('application/json') && text !== '' ? (JSON.parse(text) as Answer['body']) : {};
  return { status: response.status, body, headers: response.headers, cookies: response.headers.getSetCookie() };
}

/** `name=value` of a Set-Cookie with that name, or undefined. */
export function cookieOf(answer: Answer, name: string): string | undefined {
  const line = answer.cookies.find((c) => c.startsWith(`${name}=`));
  return line?.split(';')[0];
}

let counter = 0;
export function newEmail(): string {
  counter += 1;
  return `user${Date.now().toString(36)}${counter}@example.com`;
}

export const PASSWORD = 'correct horse battery staple';

/** The TOTP code of a base32 secret at a time (RFC 6238, SHA-1, 6 digits, 30 s). */
export function totpAt(secretBase32: string, ms: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secretBase32.replace(/=+$/, '')) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const bytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(BigInt(Math.floor(ms / 1000 / 30)));
  const mac = createHmac('sha1', bytes).update(counterBytes).digest();
  const offsetByte = (mac[mac.length - 1] ?? 0) & 0xf;
  const value = (mac.readUInt32BE(offsetByte) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, '0');
}

/** Sign-up and confirmation of a new account; the session cookie of the web client. */
export async function signedUp(api: TestAuthApi, email = newEmail()): Promise<{ email: string; cookie: string; userId: string }> {
  const signup = await call(api, '/api/v1/auth/signup', { method: 'POST', body: { email, password: PASSWORD } });
  if (signup.status !== 201) throw new Error(`signup ${signup.status}`);
  const mail = await waitForMail(api, email, 'verify_code');
  if (mail.kind !== 'verify_code') throw new Error('no code');
  const verified = await call(api, '/api/v1/auth/verify-email', { method: 'POST', body: { email, code: mail.code, password: PASSWORD } });
  const cookie = cookieOf(verified, 'dozor_session');
  if (verified.status !== 200 || cookie === undefined) throw new Error(`verify ${verified.status}`);
  return { email, cookie, userId: String((verified.body['user'] as { id: string }).id) };
}

/**
 * Mail leaves after the answer was sent ('finish'; resend and forgot also make their code or link only then, T-434): the newest mail of
 * this kind to this address, waited for briefly. `after`: only mail that came after the first `after` mails (`api.mails.length` before
 * the request), so an older mail of the same kind is not taken for the new one.
 */
export async function waitForMail(api: TestAuthApi, to: string, kind: AuthMail['kind'], after = 0): Promise<AuthMail> {
  for (let i = 0; i < 300; i += 1) {
    const mail = api.mails.slice(after).reverse().find((m) => m.to === to && m.kind === kind);
    if (mail !== undefined) return mail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${kind} mail`);
}

/** Lets 'finish' callbacks of the last answer run (mail, session events). */
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}
