import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createNetworkPolicy, NetworkPolicy, parseIp } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { CLOUD_POLICY } from './checks/rules.ts';
import { ConfigError, DOMAIN_REVERIFY_GRACE_HOURS, DOMAIN_REVERIFY_INTERVAL_HOURS, HEARTBEAT_RUNS_DAYS_INTERIM_Q120, loadConfig } from './config.ts';

const base = {
  DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
  AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
  REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
  WORKER_NOTIFIER: 'off',
};

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

function failure(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('no error');
}

describe('loadConfig', () => {
  it('reads a complete environment with defaults', () => {
    const config = loadConfig(base);
    expect(config.locations).toEqual([]);
    expect(config.scheduler).toBe(true);
    expect(config.prefetch).toBe(16);
    expect(config.appDatabase.tls).toBe(false);
    expect(config.systemDatabase.user).toBe('dozor_system');
  });

  it('reads locations, the scheduler switch and the prefetch', () => {
    const config = loadConfig({ ...base, ENCRYPTION_KEY: KEY, WORKER_LOCATIONS: 'hel, fra,hel', WORKER_SCHEDULER: 'off', WORKER_PREFETCH: '4' });
    expect(config.locations).toEqual(['hel', 'fra']);
    expect(config.scheduler).toBe(false);
    expect(config.prefetch).toBe(4);
  });

  it('names the variable and never repeats the value', () => {
    for (const [change, name] of [
      [{ DATABASE_URL: undefined }, 'DATABASE_URL'],
      [{ DATABASE_SYSTEM_URL: 'mysql://secret-value@x/y' }, 'DATABASE_SYSTEM_URL'],
      [{ AMQP_URL: 'http://secret-value@127.0.0.1' }, 'AMQP_URL'],
      [{ AMQP_URL: 'amqp://u:secret-value@rabbit.example.com/v' }, 'AMQP_URL'],
      [{ REDIS_URL: 'secret-value' }, 'REDIS_URL'],
      [{ WORKER_LOCATIONS: 'fra,secret-value' }, 'WORKER_LOCATIONS'],
      [{ WORKER_SCHEDULER: 'yes' }, 'WORKER_SCHEDULER'],
      [{ WORKER_PREFETCH: '0' }, 'WORKER_PREFETCH'],
      [{ WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: 'k1:active:secret-value' }, 'ENCRYPTION_KEY'],
      [{ ENCRYPTION_KEY: 'secret-value' }, 'ENCRYPTION_KEY'],
    ] as const) {
      const message = failure({ ...base, ...change });
      expect(message.startsWith(`${name}:`)).toBe(true);
      expect(message).not.toContain('secret');
    }
  });

  it('accepts TLS brokers on remote hosts', () => {
    const config = loadConfig({
      ...base,
      AMQP_URL: 'amqps://u:p@rabbit.example.com/v',
      REDIS_URL: 'rediss://:p@redis.example.com:6380',
    });
    expect(config.amqpUrl.startsWith('amqps:')).toBe(true);
  });
});

describe('ENCRYPTION_KEY', () => {
  it('is required with locations: missing or blank is a typed error naming the variable', () => {
    for (const value of [undefined, '', '   ']) {
      expect(failure({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: value })).toBe('ENCRYPTION_KEY: missing (required with WORKER_LOCATIONS)');
    }
  });

  it('is not needed without locations', () => {
    expect(loadConfig(base).locations).toEqual([]);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: '', ENCRYPTION_KEY: '' }).locations).toEqual([]);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: ' ', ENCRYPTION_KEY: ' ' }).locations).toEqual([]);
  });

  it('a valid key is accepted with or without locations', () => {
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: KEY }).locations).toEqual(['fra']);
    expect(loadConfig({ ...base, ENCRYPTION_KEY: KEY }).locations).toEqual([]);
  });

  it('a malformed key stops the start with the keyring code, never a part of the key, even without locations', () => {
    const short = 'k1:active:c2hvcnQ=';
    for (const env of [{ WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: short }, { ENCRYPTION_KEY: short }]) {
      const message = failure({ ...base, ...env });
      expect(message).toBe('ENCRYPTION_KEY: bad_key_length in entry 1');
      expect(message).not.toContain('c2hvcnQ');
    }
    const material = KEY.slice('k1:active:'.length);
    const duplicate = failure({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: `${KEY},k2:decrypt:${material}` });
    expect(duplicate).toBe('ENCRYPTION_KEY: duplicate_key in entry 2');
    expect(duplicate).not.toContain(material);
  });

  it('the configuration does not carry the key (the runner parses it itself)', () => {
    const config = loadConfig({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: KEY });
    expect(JSON.stringify(config)).not.toContain(KEY.slice('k1:active:'.length));
  });
});

// ---- the notifier (T-221) ----

const PASSWORD = 'smtp-secret-pa55word';

const smtp = {
  NOTIFIER_MESSAGE_ID_DOMAIN: 'notify.dozor.example',
  SMTP_HOST: 'smtp.example.com',
  SMTP_PORT: '587',
  SMTP_TLS: 'starttls',
  SMTP_USER: 'mailer',
  SMTP_PASSWORD: PASSWORD,
  SMTP_FROM: 'alerts@dozor.example',
};

// ENCRYPTION_KEY: the invite mail of an email instance opens the token of a row with it (T-251)
const emailOnly = { ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'on', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off', ENCRYPTION_KEY: KEY, ...smtp };
const webhookOnly = { ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'on', NOTIFIER_TELEGRAM: 'off', ENCRYPTION_KEY: KEY };

describe('WORKER_NOTIFIER', () => {
  it('is required: missing or empty stops the start, there is no default', () => {
    for (const value of [undefined, '']) {
      expect(failure({ ...base, WORKER_NOTIFIER: value })).toBe('WORKER_NOTIFIER: not set (on or off, there is no default)');
    }
  });

  it('off: no notifier, and nothing of it is required or read', () => {
    expect(loadConfig(base).notifier).toBeNull();
    expect(loadConfig({ ...base, WORKER_NOTIFIER: 'off', NOTIFIER_EMAIL: 'on', SMTP_HOST: '' }).notifier).toBeNull();
    expect(loadConfig({ ...base, WORKER_NOTIFIER: 'off', NOTIFIER_WEBHOOK: 'on', NOTIFIER_WEBHOOK_PORTS: 'nonsense' }).notifier).toBeNull();
  });

  it('on: NOTIFIER_EMAIL and NOTIFIER_WEBHOOK must be stated, there is no default', () => {
    expect(failure({ ...base, WORKER_NOTIFIER: 'on', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' })).toBe('NOTIFIER_EMAIL: not set (required with WORKER_NOTIFIER=on)');
    expect(failure({ ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off' })).toBe('NOTIFIER_WEBHOOK: not set (required with WORKER_NOTIFIER=on)');
    expect(failure({ ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: '', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' })).toBe(
      'NOTIFIER_EMAIL: not set (required with WORKER_NOTIFIER=on)',
    );
  });

  it('switches are exactly on or off', () => {
    for (const [name, value] of [
      ['WORKER_NOTIFIER', 'yes'],
      ['WORKER_NOTIFIER', 'ON'],
      ['NOTIFIER_EMAIL', 'true'],
      ['NOTIFIER_WEBHOOK', ' on'],
    ] as const) {
      const env = { ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off', [name]: value };
      expect(failure(env)).toBe(`${name}: must be on or off`);
    }
  });

  it('on with both senders off: the relay and the fan-out run, no sender, no SMTP and no key needed', () => {
    const config = loadConfig({ ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' });
    expect(config.notifier).toEqual({ email: null, webhook: null, push: { apns: null, fcm: null }, statusLinks: null, invites: null, telegram: null });
  });
});

describe('SMTP (NOTIFIER_EMAIL=on)', () => {
  it('reads host, port, TLS, auth, sender and the Message-ID domain', () => {
    const email = loadConfig(emailOnly).notifier?.email;
    expect(email?.messageIdDomain).toBe('notify.dozor.example');
    expect(email?.mailer).toMatchObject({ host: 'smtp.example.com', port: 587, tlsMode: 'starttls', from: 'alerts@dozor.example', clientName: 'notify.dozor.example' });
    expect(email?.mailer.auth?.user).toBe('mailer');
    expect(email?.mailer.auth?.password.reveal()).toBe(PASSWORD);
    expect(email?.mailer.timeouts.totalTimeoutMs).toBe(60_000);
    expect(email?.mailer.limits.maxBodyBytes).toBe(100_000);
  });

  it('a missing SMTP host is refused only when email is on', () => {
    expect(failure({ ...emailOnly, SMTP_HOST: undefined })).toBe('SMTP_HOST: not set (required with NOTIFIER_EMAIL=on)');
    expect(failure({ ...emailOnly, SMTP_HOST: '  ' })).toBe('SMTP_HOST: not set (required with NOTIFIER_EMAIL=on)');
    expect(loadConfig({ ...emailOnly, NOTIFIER_EMAIL: 'off', SMTP_HOST: undefined }).notifier?.email).toBeNull();
  });

  it('every required variable is named when missing', () => {
    for (const name of ['NOTIFIER_MESSAGE_ID_DOMAIN', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS', 'SMTP_FROM'] as const) {
      expect(failure({ ...emailOnly, [name]: undefined })).toBe(`${name}: not set (required with NOTIFIER_EMAIL=on)`);
    }
  });

  it('without auth: neither user nor password', () => {
    const config = loadConfig({ ...emailOnly, SMTP_USER: undefined, SMTP_PASSWORD: undefined });
    expect(config.notifier?.email?.mailer.auth).toBeUndefined();
  });

  it('user and password come together', () => {
    const message = 'SMTP_USER: SMTP_USER and SMTP_PASSWORD are set together or not at all';
    expect(failure({ ...emailOnly, SMTP_PASSWORD: undefined })).toBe(message);
    expect(failure({ ...emailOnly, SMTP_USER: '' })).toBe(message);
  });

  it('plain-loopback is for a loopback IP only; a remote host needs tls or starttls', () => {
    expect(loadConfig({ ...emailOnly, SMTP_TLS: 'plain-loopback', SMTP_HOST: '127.0.0.1', SMTP_PORT: '10259' }).notifier?.email?.mailer.tlsMode).toBe('plain-loopback');
    expect(failure({ ...emailOnly, SMTP_TLS: 'plain-loopback' })).toBe('SMTP_TLS: invalid');
    expect(failure({ ...emailOnly, SMTP_TLS: 'none' })).toBe('SMTP_TLS: must be one of tls, starttls, plain-loopback');
    expect(loadConfig({ ...emailOnly, SMTP_TLS: 'tls', SMTP_PORT: '465' }).notifier?.email?.mailer.tlsMode).toBe('tls');
  });

  it('refuses a malformed port, host, sender or EHLO name by the variable', () => {
    for (const [change, message] of [
      [{ SMTP_PORT: '0' }, 'SMTP_PORT: must be 1..65535'],
      [{ SMTP_PORT: '65536' }, 'SMTP_PORT: must be 1..65535'],
      [{ SMTP_PORT: '25x' }, 'SMTP_PORT: must be 1..65535'],
      [{ SMTP_PORT: '-1' }, 'SMTP_PORT: must be 1..65535'],
      [{ SMTP_HOST: 'smtp example' }, 'SMTP_HOST: invalid'],
      [{ SMTP_FROM: 'Alerts <alerts@dozor.example>' }, 'SMTP_FROM: invalid'],
      [{ SMTP_CLIENT_NAME: 'ehlo name' }, 'SMTP_CLIENT_NAME: invalid'],
    ] as const) {
      expect(failure({ ...emailOnly, ...change })).toBe(message);
    }
  });

  it('the Message-ID domain is a host name of at least two labels', () => {
    for (const value of ['localhost', 'notify..example', '-x.example', 'a.b/c', '10.0.0.1', `${'a'.repeat(118)}.com`, 'notify.example.']) {
      expect(failure({ ...emailOnly, NOTIFIER_MESSAGE_ID_DOMAIN: value })).toBe('NOTIFIER_MESSAGE_ID_DOMAIN: must be a host name such as notify.example.com');
    }
    expect(loadConfig({ ...emailOnly, NOTIFIER_MESSAGE_ID_DOMAIN: 'Mail.Dozor.Example' }).notifier?.email?.messageIdDomain).toBe('mail.dozor.example');
  });

  it('SMTP_CLIENT_NAME overrides the EHLO name', () => {
    expect(loadConfig({ ...emailOnly, SMTP_CLIENT_NAME: 'worker-1.dozor.example' }).notifier?.email?.mailer.clientName).toBe('worker-1.dozor.example');
  });

  it('the password never appears in an error, in the JSON or in the inspected configuration', () => {
    for (const password of [`${PASSWORD}\u0001`, `${PASSWORD}${'x'.repeat(600)}`]) {
      const message = failure({ ...emailOnly, SMTP_PASSWORD: password });
      expect(message).toBe('SMTP_PASSWORD: invalid');
      expect(message).not.toContain(PASSWORD);
    }
    // other refusals with the password set do not carry it either
    expect(failure({ ...emailOnly, SMTP_HOST: 'bad host' })).not.toContain(PASSWORD);
    const config = loadConfig(emailOnly);
    expect(JSON.stringify(config)).not.toContain(PASSWORD);
    expect(String(config.notifier?.email?.mailer.auth?.password)).not.toContain(PASSWORD);
  });
});

describe('webhooks (NOTIFIER_WEBHOOK=on)', () => {
  it('defaults: https only, the policy of the cloud checks (public addresses, its ports and deny list)', () => {
    const webhook = loadConfig(webhookOnly).notifier?.webhook;
    expect(webhook?.schemes).toEqual(['https:']);
    expect(webhook?.policy).toEqual({ addresses: CLOUD_POLICY.addresses, denyCidrs: [...CLOUD_POLICY.denyCidrs], ports: CLOUD_POLICY.ports });
    expect(webhook?.policy.addresses).toEqual({ kind: 'public_only' });
  });

  it('the policy refuses private and denied addresses and ports outside the list', () => {
    const webhook = loadConfig({ ...webhookOnly, NOTIFIER_WEBHOOK_PORTS: '443, 8000-8100', NOTIFIER_WEBHOOK_DENY_CIDRS: '203.0.113.0/24, 2001:db8::/32' }).notifier?.webhook;
    expect(webhook?.policy.ports).toEqual([443, [8000, 8100]]);
    const policy = createNetworkPolicy(webhook!.policy);
    const ip = (text: string) => parseIp(text)!;
    expect(NetworkPolicy.allowsAddress(policy, ip('93.184.216.34'))).toBe(true);
    for (const forbidden of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.1', '203.0.113.9', '::1']) {
      expect(NetworkPolicy.allowsAddress(policy, ip(forbidden))).toBe(false);
    }
    expect([443, 8000, 8100].map((port) => NetworkPolicy.allowsPort(policy, port))).toEqual([true, true, true]);
    expect([80, 7999, 8101].map((port) => NetworkPolicy.allowsPort(policy, port))).toEqual([false, false, false]);
  });

  it('plain http only when listed; any is accepted for the ports', () => {
    expect(loadConfig({ ...webhookOnly, NOTIFIER_WEBHOOK_SCHEMES: 'https,http,https' }).notifier?.webhook?.schemes).toEqual(['https:', 'http:']);
    expect(failure({ ...webhookOnly, NOTIFIER_WEBHOOK_SCHEMES: 'http' })).toBe('NOTIFIER_WEBHOOK_SCHEMES: must include https');
    expect(failure({ ...webhookOnly, NOTIFIER_WEBHOOK_SCHEMES: 'http,http' })).toBe('NOTIFIER_WEBHOOK_SCHEMES: must include https');
    expect(loadConfig({ ...webhookOnly, NOTIFIER_WEBHOOK_PORTS: 'any' }).notifier?.webhook?.policy.ports).toBe('any');
  });

  it('refuses malformed schemes, ports and CIDRs by the variable', () => {
    for (const [change, message] of [
      [{ NOTIFIER_WEBHOOK_SCHEMES: 'ftp' }, 'NOTIFIER_WEBHOOK_SCHEMES: allowed are https and http'],
      [{ NOTIFIER_WEBHOOK_SCHEMES: 'https:' }, 'NOTIFIER_WEBHOOK_SCHEMES: allowed are https and http'],
      [{ NOTIFIER_WEBHOOK_SCHEMES: 'https,' }, 'NOTIFIER_WEBHOOK_SCHEMES: empty item'],
      [{ NOTIFIER_WEBHOOK_PORTS: '0' }, 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      [{ NOTIFIER_WEBHOOK_PORTS: '65536' }, 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      [{ NOTIFIER_WEBHOOK_PORTS: '443,https' }, 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      [{ NOTIFIER_WEBHOOK_PORTS: '1.5' }, 'NOTIFIER_WEBHOOK_PORTS: ports are 1..65535'],
      [{ NOTIFIER_WEBHOOK_PORTS: '9000-8000' }, 'NOTIFIER_WEBHOOK_PORTS: a range goes from the lower port to the higher one'],
      [{ NOTIFIER_WEBHOOK_PORTS: '443,,8443' }, 'NOTIFIER_WEBHOOK_PORTS: empty item'],
      [{ NOTIFIER_WEBHOOK_DENY_CIDRS: '10.0.0.0' }, 'NOTIFIER_WEBHOOK_DENY_CIDRS: not a CIDR (address/prefix)'],
      [{ NOTIFIER_WEBHOOK_DENY_CIDRS: '10.0.0.0/33' }, 'NOTIFIER_WEBHOOK_DENY_CIDRS: not a CIDR (address/prefix)'],
    ] as const) {
      expect(failure({ ...webhookOnly, ...change })).toBe(message);
    }
  });

  it('bounds the lists in length and items', () => {
    expect(failure({ ...webhookOnly, NOTIFIER_WEBHOOK_DENY_CIDRS: Array.from({ length: 257 }, (_, n) => `10.${n >> 8}.${n & 255}.0/24`).join(',') })).toBe(
      'NOTIFIER_WEBHOOK_DENY_CIDRS: more than 256 items',
    );
    expect(failure({ ...webhookOnly, NOTIFIER_WEBHOOK_PORTS: '443,'.repeat(1100) })).toBe('NOTIFIER_WEBHOOK_PORTS: longer than 4096 characters');
  });

  it('needs ENCRYPTION_KEY (HMAC secrets of webhook channels); the configuration shows key ids, never key material', () => {
    expect(failure({ ...webhookOnly, ENCRYPTION_KEY: undefined })).toBe('ENCRYPTION_KEY: missing (required with NOTIFIER_WEBHOOK=on)');
    expect(failure({ ...webhookOnly, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: ' ' })).toBe(
      'ENCRYPTION_KEY: missing (required with WORKER_LOCATIONS or NOTIFIER_WEBHOOK=on)',
    );
    const config = loadConfig(webhookOnly);
    expect(config.notifier?.webhook?.keyring.activeKeyId).toBe('k1');
    expect(JSON.stringify(config)).not.toContain(KEY.slice('k1:active:'.length));
    expect(inspect(config, { depth: 10 })).not.toContain(KEY.slice('k1:active:'.length));
  });

  it('webhook off: no key needed for it and the webhook variables are not read', () => {
    const config = loadConfig({ ...emailOnly, NOTIFIER_WEBHOOK_PORTS: 'nonsense' });
    expect(config.notifier?.webhook).toBeNull();
    expect(loadConfig({ ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' }).notifier?.webhook).toBeNull();
  });

  it('both senders on', () => {
    const config = loadConfig({ ...emailOnly, NOTIFIER_WEBHOOK: 'on', ENCRYPTION_KEY: KEY });
    expect(config.notifier?.email).not.toBeNull();
    expect(config.notifier?.webhook).not.toBeNull();
  });
});

describe('the root .env.example', () => {
  it('its WORKER_* and NOTIFIER_* values load: the notifier runs without senders', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', '..', '.env.example'), 'utf8');
    const values = Object.fromEntries(
      text
        .split(/\r?\n/)
        .map((line) => /^((?:WORKER|NOTIFIER)_[A-Z_]+)=(.*)$/.exec(line))
        .filter((match) => match !== null)
        .map((match) => [match[1] ?? '', match[2] ?? '']),
    );
    expect(values).toMatchObject({ WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' });
    // the key of the file is a placeholder: a real one stands in for it
    const config = loadConfig({ ...base, ...values, ENCRYPTION_KEY: KEY });
    expect(config.notifier).toEqual({ email: null, webhook: null, push: { apns: null, fcm: null }, statusLinks: null, invites: null, telegram: null });
  });
});

describe('Telegram (T-300, PROVISIONAL Q-24, INTERIM Q-11/Q-114)', () => {
  const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
  const telegramOn = { ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'on', ENCRYPTION_KEY: KEY };

  it('NOTIFIER_TELEGRAM is required with WORKER_NOTIFIER=on and is exactly on or off', () => {
    for (const value of [undefined, '']) {
      expect(failure({ ...telegramOn, NOTIFIER_TELEGRAM: value })).toBe('NOTIFIER_TELEGRAM: not set (required with WORKER_NOTIFIER=on)');
    }
    for (const value of ['On', 'yes', ' on', 'true']) expect(failure({ ...telegramOn, NOTIFIER_TELEGRAM: value })).toBe('NOTIFIER_TELEGRAM: must be on or off');
  });

  it('off: no sender, and nothing of it is required or read; WORKER_NOTIFIER=off reads nothing of it either', () => {
    const off = { ...telegramOn, NOTIFIER_TELEGRAM: 'off', ENCRYPTION_KEY: undefined, TELEGRAM_BOT_TOKEN: 'nonsense' };
    expect(loadConfig(off).notifier?.telegram).toBeNull();
    expect(loadConfig({ ...off, WORKER_NOTIFIER: 'off', NOTIFIER_TELEGRAM: 'on' }).notifier).toBeNull();
  });

  it('on: the shared token (kept, but unused while Q-114 is open) and the «Открыть» origin, with the keyring that signs the buttons', () => {
    const config = loadConfig({ ...telegramOn, TELEGRAM_BOT_TOKEN: token, PUBLIC_URL: 'https://app.dozor.example' });
    const telegram = config.notifier?.telegram;
    expect(telegram?.keyring.activeKeyId).toBe('k1');
    expect(telegram?.settings.expose()).toEqual({ sharedBotToken: token, openUrlBase: 'https://app.dozor.example' });
    // no shared token, an http origin on loopback (allowed by PUBLIC_URL, refused by Telegram in a button): no button
    const plain = loadConfig({ ...telegramOn, PUBLIC_URL: 'http://127.0.0.1:5173' }).notifier?.telegram?.settings.expose();
    expect(plain).toEqual({ sharedBotToken: null, openUrlBase: null });
  });

  it('on needs ENCRYPTION_KEY (company bot tokens are encrypted secrets, the buttons are signed under the keyring)', () => {
    expect(failure({ ...telegramOn, ENCRYPTION_KEY: undefined })).toBe('ENCRYPTION_KEY: missing (required with NOTIFIER_TELEGRAM=on)');
    expect(failure({ ...telegramOn, NOTIFIER_WEBHOOK: 'on', ENCRYPTION_KEY: ' ' })).toBe('ENCRYPTION_KEY: missing (required with NOTIFIER_WEBHOOK=on or NOTIFIER_TELEGRAM=on)');
  });

  it('T-301: TELEGRAM_CALLBACK_KEYS is not needed and not read any more, whatever it holds', () => {
    for (const value of [undefined, '', 'nonsense', randomBytes(32).toString('base64')]) {
      const settings = loadConfig({ ...telegramOn, TELEGRAM_CALLBACK_KEYS: value }).notifier?.telegram?.settings.expose();
      expect(settings).toEqual({ sharedBotToken: null, openUrlBase: null });
    }
  });

  it('a bad value is a ConfigError that names the variable and never the value', () => {
    const secret = 'Sup3rSecretValue';
    for (const [change, name] of [
      [{ TELEGRAM_BOT_TOKEN: `12345:${secret}` }, 'TELEGRAM_BOT_TOKEN'],
      [{ TELEGRAM_BOT_TOKEN: secret }, 'TELEGRAM_BOT_TOKEN'],
    ] as const) {
      const message = failure({ ...telegramOn, ...change });
      expect(message.startsWith(`${name}:`)).toBe(true);
      expect(message).not.toContain(secret);
    }
  });

  it('the token and the keyring never appear in the JSON or the inspected configuration', () => {
    const config = loadConfig({ ...telegramOn, TELEGRAM_BOT_TOKEN: token });
    for (const text of [JSON.stringify(config), inspect(config, { depth: 10 })]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.split(':')[1]);
      expect(text).not.toContain(KEY.slice('k1:active:'.length));
    }
  });
});

describe('push (T-304, PROVISIONAL Q-17/Q-24)', () => {
  const on = { ...base, WORKER_NOTIFIER: 'on', NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'off', NOTIFIER_TELEGRAM: 'off' };

  it('no APNS_* and no FCM_SERVICE_ACCOUNT is not an error: both providers off', () => {
    expect(loadConfig(on).notifier?.push).toEqual({ apns: null, fcm: null });
  });

  it('the push variables are not read with WORKER_NOTIFIER=off', () => {
    expect(loadConfig({ ...base, WORKER_NOTIFIER: 'off', APNS_KEY_ID: 'nonsense' }).notifier).toBeNull();
  });

  it('a bad variable is a ConfigError that names the variable and never the value', () => {
    const secret = 'sup3r-secret-value';
    for (const [env, name] of [
      [{ APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_BUNDLE_ID: 'dev.dozor.app', APNS_PRIVATE_KEY: secret }, 'APNS_PRIVATE_KEY'],
      [{ APNS_KEY_ID: secret }, 'APNS_TEAM_ID'],
      [{ FCM_SERVICE_ACCOUNT: `{"x":"${secret}"` }, 'FCM_SERVICE_ACCOUNT'],
      [{ APNS_ENVIRONMENT: secret }, 'APNS_ENVIRONMENT'],
    ] as const) {
      const message = failure({ ...on, ...env });
      expect(message).toContain(name);
      expect(message).not.toContain(secret);
    }
  });
});

describe('status page mail (T-271)', () => {
  const keyA = randomBytes(32).toString('base64');
  const keyB = randomBytes(40).toString('base64');

  it('both set with email on: the keys and the origin; neither: off; email off: never read', () => {
    const on = loadConfig({ ...emailOnly, STATUS_LINK_KEYS: `${keyA}, ${keyB}`, STATUS_PUBLIC_URL: 'https://status.example.com/x/' });
    expect(on.notifier?.statusLinks?.publicUrl).toBe('https://status.example.com');
    expect(on.notifier?.statusLinks?.keys.map((key) => key.length)).toEqual([32, 40]);
    expect(loadConfig(emailOnly).notifier?.statusLinks).toBeNull();
    expect(loadConfig({ ...webhookOnly, STATUS_LINK_KEYS: 'short', STATUS_PUBLIC_URL: 'ftp://x' }).notifier?.statusLinks).toBeNull();
  });

  it('one without the other, a short key, a plain http host: start errors that never show the value', () => {
    expect(failure({ ...emailOnly, STATUS_LINK_KEYS: keyA })).toMatch(/^STATUS_PUBLIC_URL: not set/);
    expect(failure({ ...emailOnly, STATUS_PUBLIC_URL: 'https://status.example.com' })).toMatch(/^STATUS_LINK_KEYS: not set/);
    const short = randomBytes(16).toString('base64');
    const shortError = failure({ ...emailOnly, STATUS_LINK_KEYS: short, STATUS_PUBLIC_URL: 'https://status.example.com' });
    expect(shortError).toMatch(/^STATUS_LINK_KEYS: /);
    expect(shortError).not.toContain(short);
    const plain = failure({ ...emailOnly, STATUS_LINK_KEYS: keyA, STATUS_PUBLIC_URL: 'http://status.secret-host.example' });
    expect(plain).toMatch(/^STATUS_PUBLIC_URL: /);
    expect(plain).not.toContain('secret-host');
    expect(loadConfig({ ...emailOnly, STATUS_LINK_KEYS: keyA, STATUS_PUBLIC_URL: 'http://127.0.0.1:4321' }).notifier?.statusLinks?.publicUrl).toBe('http://127.0.0.1:4321');
  });
});

describe('invite mail (T-251)', () => {
  it('email on needs ENCRYPTION_KEY: the token of an invite travels encrypted in its outbox row', () => {
    expect(failure({ ...emailOnly, ENCRYPTION_KEY: undefined })).toBe('ENCRYPTION_KEY: missing (required with NOTIFIER_EMAIL=on)');
    expect(failure({ ...emailOnly, ENCRYPTION_KEY: ' ' })).toBe('ENCRYPTION_KEY: missing (required with NOTIFIER_EMAIL=on)');
    expect(failure({ ...emailOnly, NOTIFIER_WEBHOOK: 'on', WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: undefined })).toBe(
      'ENCRYPTION_KEY: missing (required with WORKER_LOCATIONS or NOTIFIER_WEBHOOK=on or NOTIFIER_EMAIL=on)',
    );
    // email off: nothing of the invite mail is needed or read
    expect(loadConfig({ ...emailOnly, NOTIFIER_EMAIL: 'off', ENCRYPTION_KEY: undefined }).notifier?.invites).toBeNull();
  });

  it('T-485: PUBLIC_URL is the origin of the brand images of every mail (not STATUS_PUBLIC_URL); without it null (no layout)', () => {
    const config = loadConfig({ ...emailOnly, PUBLIC_URL: 'https://app.dozor.example', STATUS_LINK_KEYS: randomBytes(32).toString('base64'), STATUS_PUBLIC_URL: 'https://status.example.com' });
    expect(config.notifier?.statusLinks?.publicUrl).toBe('https://status.example.com');
    expect(config.notifier?.email?.brandOrigin).toBe('https://app.dozor.example');
    expect(loadConfig({ ...emailOnly, PUBLIC_URL: 'https://app.dozor.example:8443' }).notifier?.email?.brandOrigin).toBe('https://app.dozor.example:8443');
    expect(loadConfig({ ...emailOnly, PUBLIC_URL: 'http://127.0.0.1:5173' }).notifier?.email?.brandOrigin).toBe('http://127.0.0.1:5173');
    expect(loadConfig(emailOnly).notifier?.email?.brandOrigin).toBeNull();
    expect(loadConfig({ ...emailOnly, PUBLIC_URL: ' ' }).notifier?.email?.brandOrigin).toBeNull();
    // never a plain http origin outside loopback or a path: refused at start, like the link of an invite
    expect(failure({ ...emailOnly, PUBLIC_URL: 'http://app.dozor.example' })).toBe('PUBLIC_URL: https, or http on a loopback host');
    expect(failure({ ...emailOnly, PUBLIC_URL: 'https://app.dozor.example/brand' })).toBe('PUBLIC_URL: an origin only (scheme, host, port)');
  });

  it('email on: the keyring and PUBLIC_URL; the configuration shows key ids, never key material', () => {
    const config = loadConfig({ ...emailOnly, PUBLIC_URL: 'https://app.dozor.example' });
    expect(config.notifier?.invites?.keyring.activeKeyId).toBe('k1');
    expect(config.notifier?.invites?.publicUrl).toBe('https://app.dozor.example');
    expect(JSON.stringify(config)).not.toContain(KEY.slice('k1:active:'.length));
    expect(inspect(config, { depth: 10 })).not.toContain(KEY.slice('k1:active:'.length));
    // optional: without it the letter carries the invite code
    expect(loadConfig(emailOnly).notifier?.invites?.publicUrl).toBeNull();
    expect(loadConfig({ ...emailOnly, PUBLIC_URL: ' ' }).notifier?.invites?.publicUrl).toBeNull();
  });

  it('PUBLIC_URL has the rules of the API: an origin only, https, http on a loopback host', () => {
    for (const value of ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://[::1]:5173', 'https://app.dozor.example:8443', 'https://app.dozor.example/']) {
      expect(loadConfig({ ...emailOnly, PUBLIC_URL: value }).notifier?.invites?.publicUrl, value).toBe(new URL(value).origin);
    }
    for (const [value, message] of [
      ['app.dozor.example', 'PUBLIC_URL: not a URL'],
      ['https://app.dozor.example/web', 'PUBLIC_URL: an origin only (scheme, host, port)'],
      ['https://app.dozor.example/?x=1', 'PUBLIC_URL: an origin only (scheme, host, port)'],
      ['https://app.dozor.example/#x', 'PUBLIC_URL: an origin only (scheme, host, port)'],
      ['https://user:secret-pass@app.dozor.example', 'PUBLIC_URL: an origin only (scheme, host, port)'],
      ['http://app.secret-host.example', 'PUBLIC_URL: https, or http on a loopback host'],
      ['ftp://app.dozor.example', 'PUBLIC_URL: https, or http on a loopback host'],
    ] as const) {
      const error = failure({ ...emailOnly, PUBLIC_URL: value });
      expect(error, value).toBe(message);
      expect(error).not.toContain('secret');
    }
  });

  it('PUBLIC_URL is checked whenever it is set: a typo never waits for the first invite', () => {
    expect(failure({ ...base, PUBLIC_URL: 'http://app.dozor.example' })).toBe('PUBLIC_URL: https, or http on a loopback host');
    expect(failure({ ...webhookOnly, PUBLIC_URL: 'https://app.dozor.example/web' })).toBe('PUBLIC_URL: an origin only (scheme, host, port)');
    expect(loadConfig({ ...webhookOnly, PUBLIC_URL: 'https://app.dozor.example' }).notifier?.invites).toBeNull();
  });
});

describe('janitor (T-260)', () => {
  const DAY = 86_400_000;

  it('runs with the scheduler; the heartbeat window is the Q-120 interim 30 days and the companies per tick 100 unless set', () => {
    expect(loadConfig(base).janitor).toEqual({ heartbeatRunsRetentionMs: 30 * DAY, companiesPerTick: 100 });
    expect(HEARTBEAT_RUNS_DAYS_INTERIM_Q120).toBe(30);
    expect(loadConfig({ ...base, WORKER_SCHEDULER: 'off' }).janitor).toBeNull();
  });

  it('reads both settings, bounds included', () => {
    const config = loadConfig({ ...base, JANITOR_HEARTBEAT_RUNS_DAYS: '7', JANITOR_COMPANIES_PER_TICK: '2500' });
    expect(config.janitor).toEqual({ heartbeatRunsRetentionMs: 7 * DAY, companiesPerTick: 2500 });
    expect(loadConfig({ ...base, JANITOR_HEARTBEAT_RUNS_DAYS: '1', JANITOR_COMPANIES_PER_TICK: '1' }).janitor).toEqual({ heartbeatRunsRetentionMs: DAY, companiesPerTick: 1 });
    expect(loadConfig({ ...base, JANITOR_HEARTBEAT_RUNS_DAYS: '3650', JANITOR_COMPANIES_PER_TICK: '10000' }).janitor).toEqual({
      heartbeatRunsRetentionMs: 3650 * DAY,
      companiesPerTick: 10_000,
    });
  });

  it('refuses a malformed or out of range value, also with the scheduler off (a typo never waits for the next deploy)', () => {
    for (const value of ['0', '3651', '-1', '1.5', '30d', ' 30', 'NaN', '1e3', '0x10']) {
      expect(failure({ ...base, JANITOR_HEARTBEAT_RUNS_DAYS: value })).toBe('JANITOR_HEARTBEAT_RUNS_DAYS: must be 1..3650');
      expect(failure({ ...base, WORKER_SCHEDULER: 'off', JANITOR_HEARTBEAT_RUNS_DAYS: value })).toBe('JANITOR_HEARTBEAT_RUNS_DAYS: must be 1..3650');
    }
    for (const value of ['0', '10001', 'all']) expect(failure({ ...base, JANITOR_COMPANIES_PER_TICK: value })).toBe('JANITOR_COMPANIES_PER_TICK: must be 1..10000');
  });
});

describe('domain re-verification (T-277)', () => {
  const HOUR = 3_600_000;

  it('runs with the scheduler; the interim 6 hours and 72 hours and the deny list of the cloud checks unless set', () => {
    expect(loadConfig(base).domainReverify).toEqual({ intervalMs: 6 * HOUR, graceMs: 72 * HOUR, denyCidrs: [...CLOUD_POLICY.denyCidrs] });
    expect([DOMAIN_REVERIFY_INTERVAL_HOURS, DOMAIN_REVERIFY_GRACE_HOURS]).toEqual([6, 72]);
    expect(loadConfig({ ...base, WORKER_SCHEDULER: 'off' }).domainReverify).toBeNull();
  });

  it('reads the settings, bounds included; the deny list is added to the cloud one', () => {
    const config = loadConfig({ ...base, DOMAIN_REVERIFY_INTERVAL_HOURS: '24', DOMAIN_REVERIFY_GRACE_HOURS: '168', DOMAIN_REVERIFY_DENY_CIDRS: '203.0.113.0/24, 2001:db8::/32' });
    expect(config.domainReverify).toEqual({ intervalMs: 24 * HOUR, graceMs: 168 * HOUR, denyCidrs: [...CLOUD_POLICY.denyCidrs, '203.0.113.0/24', '2001:db8::/32'] });
    expect(loadConfig({ ...base, DOMAIN_REVERIFY_INTERVAL_HOURS: '1', DOMAIN_REVERIFY_GRACE_HOURS: '0' }).domainReverify).toMatchObject({ intervalMs: HOUR, graceMs: 0 });
    expect(loadConfig({ ...base, DOMAIN_REVERIFY_INTERVAL_HOURS: '720', DOMAIN_REVERIFY_GRACE_HOURS: '2160' }).domainReverify).toMatchObject({ intervalMs: 720 * HOUR, graceMs: 2160 * HOUR });
  });

  it('refuses a malformed or out of range value, also with the scheduler off', () => {
    for (const value of ['0', '721', '-1', '1.5', '6h', ' 6', 'NaN', '1e2']) {
      expect(failure({ ...base, DOMAIN_REVERIFY_INTERVAL_HOURS: value })).toBe('DOMAIN_REVERIFY_INTERVAL_HOURS: must be 1..720');
      expect(failure({ ...base, WORKER_SCHEDULER: 'off', DOMAIN_REVERIFY_INTERVAL_HOURS: value })).toBe('DOMAIN_REVERIFY_INTERVAL_HOURS: must be 1..720');
    }
    for (const value of ['2161', '-1', '72h', 'x']) expect(failure({ ...base, DOMAIN_REVERIFY_GRACE_HOURS: value })).toBe('DOMAIN_REVERIFY_GRACE_HOURS: must be 0..2160');
    for (const value of ['10.0.0.1', 'dozor.example', '203.0.113.0/33', '203.0.113.0/24,']) {
      expect(failure({ ...base, WORKER_SCHEDULER: 'off', DOMAIN_REVERIFY_DENY_CIDRS: value })).toMatch(/^DOMAIN_REVERIFY_DENY_CIDRS: /);
    }
  });
});

describe('the cloud probe (CLOUD_PROBE_*, T-355)', () => {
  it('defaults: the public resolvers, no deny list of Dozor own addresses outside production', () => {
    expect(loadConfig(base).cloudProbe).toEqual({
      denyCidrs: [],
      resolvers: [
        { address: '1.1.1.1', port: 53 },
        { address: '1.0.0.1', port: 53 },
      ],
    });
  });

  it('reads the resolvers and the deny list as the API does', () => {
    const config = loadConfig({ ...base, CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24', CLOUD_PROBE_RESOLVERS: '9.9.9.9, [2620:fe::fe]:5353' });
    expect(config.cloudProbe).toEqual({
      denyCidrs: ['203.0.113.0/24'],
      resolvers: [
        { address: '9.9.9.9', port: 53 },
        { address: '2620:fe::fe', port: 5353 },
      ],
    });
  });

  it('does not start in production without CLOUD_PROBE_DENY_CIDRS, also without locations', () => {
    expect(failure({ ...base, NODE_ENV: 'production' })).toMatch(/^CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(failure({ ...base, NODE_ENV: 'production', WORKER_SCHEDULER: 'off', WORKER_LOCATIONS: '' })).toMatch(/required in production/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24' }).cloudProbe?.denyCidrs).toEqual(['203.0.113.0/24']);
  });

  it.each([
    [{ CLOUD_PROBE_DENY_CIDRS: '10.0.0.0' }, /^CLOUD_PROBE_DENY_CIDRS: /],
    [{ CLOUD_PROBE_RESOLVERS: '10.0.0.1' }, /^CLOUD_PROBE_RESOLVERS: /],
    [{ CLOUD_PROBE_RESOLVERS: 'dns.google' }, /^CLOUD_PROBE_RESOLVERS: /],
    [{ CLOUD_PROBE_RESOLVERS: '8.8.8.8', CLOUD_PROBE_DENY_CIDRS: '8.8.8.0/24' }, /^CLOUD_PROBE_RESOLVERS: /],
  ])('refuses %j with a typed error that names the variable, never the value', (extra, message) => {
    const text = failure({ ...base, ...extra });
    expect(text).toMatch(message);
    expect(text).not.toContain('dns.google');
  });

  it('Dozor own addresses join the deny lists of the domain look-up and the webhooks', () => {
    const env = { ...webhookOnly, CLOUD_PROBE_DENY_CIDRS: '93.184.216.0/24', DOMAIN_REVERIFY_DENY_CIDRS: '198.51.100.0/24', NOTIFIER_WEBHOOK_DENY_CIDRS: '93.184.216.0/24' };
    const config = loadConfig(env);
    expect(config.domainReverify?.denyCidrs).toEqual(['198.51.100.0/24', '93.184.216.0/24']);
    expect(config.notifier?.webhook?.policy.denyCidrs).toEqual(['93.184.216.0/24']);
    const policy = createNetworkPolicy(config.notifier!.webhook!.policy);
    expect(NetworkPolicy.allowsAddress(policy, parseIp('93.184.216.9')!)).toBe(false);
    expect(NetworkPolicy.allowsAddress(policy, parseIp('93.184.215.14')!)).toBe(true);
  });
});
