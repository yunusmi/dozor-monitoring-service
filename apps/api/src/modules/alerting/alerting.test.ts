// Pure rules of the alerting module: routes, templates (normaliseTemplate), personal rules with the limits of Q-52, channel answers and
// audit snapshots, the webhook test headers, and the Telegram webhook constants.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PERSONAL_RULE_LIMITS } from '@dozor/contracts/me';
import { telegramWebhookSecret, verifyTelegramWebhookSecret, verifyWebhook } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import { ApiError, type Member } from '../../app/index.ts';
import { splitUrl, telegramRegisterError, testHeaders, TEST_ERRORS, webhookResult } from './channel-test.ts';
import { channelAnswer, channelAudit, maskedUrl, revealsUrls, secretRefsOf, testPlace } from './channels.ts';
import {
  normaliseTemplate,
  PERSONAL_LIMITS,
  RECOVERY_WITHOUT_CHOICE_INTERIM,
  recoveryInForce,
  requestedRoutes,
  routesAnswer,
  routesDiff,
  templateToStore,
  userRulesAnswer,
  userRulesToStore,
} from './documents.ts';
import { StoredDataError } from './store.ts';
import { HttpTelegramBots, httpsOrigin, pendingTelegramBots, TELEGRAM_ALLOWED_UPDATES, telegramBotsFromEnv, telegramWebhookPath } from './telegram.ts';

const C1 = '0190a5b0-0000-7000-8000-000000000001';
const C2 = '0190a5b0-0000-7000-8000-000000000002';

function refusal(fn: () => unknown): { code: string; field: string | undefined } {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return { code: error.code, field: error.field };
    throw error;
  }
  throw new Error('not refused');
}

describe('routes', () => {
  it('a repeated pair is refused with its index; ids are compared in lower case', () => {
    expect(refusal(() => requestedRoutes([{ event: 'critical', channel_id: C1 }, { event: 'critical', channel_id: C1.toUpperCase() }]))).toEqual({ code: 'validation_failed', field: 'body.routes.1' });
  });

  it('only the difference is written; the answer is sorted', () => {
    const stored = [{ event: 'warning', channelId: C1 }, { event: 'critical', channelId: C1 }];
    const wanted = [{ event: 'critical', channelId: C1 }, { event: 'critical', channelId: C2 }];
    expect(routesDiff(stored, wanted)).toEqual({ removed: [{ event: 'warning', channelId: C1 }], added: [{ event: 'critical', channelId: C2 }] });
    expect(routesAnswer(wanted).routes.map((r) => r.channel_id)).toEqual([C1, C2]);
  });
});

describe('templates', () => {
  it('normaliseTemplate: CRLF and lone CR become LF (the cases of the worker, T-052)', () => {
    expect(normaliseTemplate('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(normaliseTemplate('\r\r\n')).toBe('\n\n');
  });

  it('stored normalised and only when core can render it; a webhook takes no template', () => {
    expect(templateToStore('telegram', '{{env.name}}\r\nok')).toBe('{{env.name}}\nok');
    expect(refusal(() => templateToStore('email', '{{nope}}'))).toEqual({ code: 'validation_failed', field: 'body.body' });
    expect(refusal(() => templateToStore('webhook', 'x'))).toEqual({ code: 'validation_failed', field: 'params.channel' });
  });
});

describe('personal rules (Q-52)', () => {
  const rule = (steps: { channel: 'push' | 'telegram' | 'email'; delay_s: number }[], severity: 'warning' | 'critical' = 'critical') => ({ severity, steps, quiet_hours: null, only_on_shift: false });

  it('the limits are those of the worker: 10 steps, 60 minutes', () => {
    expect(PERSONAL_LIMITS).toEqual({ maxSteps: 10, maxDelayS: 3600 });
  });

  it('a delay over the limit is refused at its step; the limit itself passes', () => {
    expect(refusal(() => userRulesToStore([rule([{ channel: 'push', delay_s: 0 }, { channel: 'email', delay_s: 3601 }])]))).toEqual({ code: 'validation_failed', field: 'body.rules.0.steps.1.delay_s' });
    expect(userRulesToStore([rule([{ channel: 'email', delay_s: 3600 }])])).toHaveLength(1);
  });

  it('more than 10 steps, a repeated severity and an empty quiet window are refused', () => {
    const eleven = Array.from({ length: 11 }, () => ({ channel: 'push' as const, delay_s: 0 }));
    expect(refusal(() => userRulesToStore([rule(eleven)]))).toEqual({ code: 'validation_failed', field: 'body.rules.0.steps' });
    expect(refusal(() => userRulesToStore([rule([{ channel: 'push', delay_s: 0 }]), rule([{ channel: 'push', delay_s: 0 }])]))).toEqual({ code: 'validation_failed', field: 'body.rules.1.severity' });
    const quiet = { ...rule([{ channel: 'push', delay_s: 0 }]), quiet_hours: { from: '10:00', to: '10:00' } };
    expect(refusal(() => userRulesToStore([quiet]))).toEqual({ code: 'validation_failed', field: 'body.rules.0.quiet_hours' });
  });

  it('stored as the worker reads it (delay_s, quiet hours with an optional zone) and answered critical first', () => {
    const [stored] = userRulesToStore([{ ...rule([{ channel: 'push', delay_s: 5 }], 'warning'), quiet_hours: { from: '22:00', to: '07:00', timezone: 'Europe/Moscow' } }]);
    expect(stored).toEqual({ severity: 'warning', steps: [{ channel: 'push', delay_s: 5 }], quietHours: { from: '22:00', to: '07:00', timezone: 'Europe/Moscow' }, onlyOnShift: false });
    const answer = userRulesAnswer([
      { severity: 'warning', steps: [{ channel: 'push', delay_s: 5 }], quietHours: null, onlyOnShift: true },
      { severity: 'critical', steps: [{ channel: 'email', delay_s: 0 }], quietHours: { from: '22:00', to: '07:00' }, onlyOnShift: false },
    ]);
    expect(answer.rules.map((r) => (r as { severity: string }).severity)).toEqual(['critical', 'warning']);
  });

  it('the limits are those of the contracts (PERSONAL_RULE_LIMITS, which the clients check)', () => {
    expect(PERSONAL_LIMITS).toEqual(PERSONAL_RULE_LIMITS);
  });

  it('T-416: a stored rule of another shape fails closed (StoredDataError), never left out of the answer', () => {
    const good = { severity: 'critical', steps: [{ channel: 'email', delay_s: 0 }], quietHours: null, onlyOnShift: false };
    expect(userRulesAnswer([good]).rules).toHaveLength(1);
    for (const bad of [
      { ...good, steps: { channel: 'email', delay_s: 0 } },
      { ...good, steps: null },
      { ...good, steps: 'email' },
      { ...good, steps: [{ channel: 'email', delay_s: 0 }, 'push'] },
      { ...good, steps: [null] },
      { ...good, steps: [[]] },
      { ...good, quietHours: '22:00-07:00' },
      { ...good, quietHours: ['22:00', '07:00'] },
    ]) {
      expect(() => userRulesAnswer([good, bad]), JSON.stringify(bad)).toThrow(StoredDataError);
    }
  });
});

describe('the recovery switch (T-416)', () => {
  it('in force: the stored choice, else the interim default (true) for a member who never chose', () => {
    expect(RECOVERY_WITHOUT_CHOICE_INTERIM).toBe(true);
    expect(recoveryInForce(false)).toBe(false);
    expect(recoveryInForce(true)).toBe(true);
    expect(recoveryInForce(null)).toBe(true);
    expect(recoveryInForce(null, false)).toBe(false);
    expect(recoveryInForce(true, false)).toBe(true);
  });

  it('the default is the answer of the worker for a member who never chose (KEEP IN STEP: deliver is true, skip is false)', () => {
    const params = readFileSync(new URL('../../../../worker/src/notifier/core/params.ts', import.meta.url), 'utf8');
    const worker = /export const RECOVERY_WITHOUT_CHOICE_INTERIM: RecoveryWithoutChoice = '(deliver|skip)';/.exec(params)?.[1];
    expect(worker).toBeDefined();
    expect(RECOVERY_WITHOUT_CHOICE_INTERIM).toBe(worker === 'deliver');
  });
});

describe('channels', () => {
  const row = { id: C1, name: 'Hooks', type: 'webhook', enabled: true, createdAt: new Date(0), config: { url: 'https://hooks.example.com/T/B/token', hmac_secret: { secret: 'hook-key' } } };

  it('the answer carries the config (references only); the audit snapshot carries neither the URL nor addresses', () => {
    expect(channelAnswer(row, true)).toMatchObject({ id: C1, config: row.config, created_at: '1970-01-01T00:00:00.000Z' });
    const audit = channelAudit(row);
    expect(JSON.stringify(audit)).not.toContain('hooks.example.com');
    expect(audit).toMatchObject({ secret_refs: { hmac_secret: 'hook-key' }, config_keys: ['hmac_secret', 'url'] });
    expect(JSON.stringify(channelAudit({ ...row, type: 'email', config: { addresses: ['person@example.com'] } }))).not.toContain('person@');
  });

  it('a caller who may not manage channels reads scheme and host of the URL only; the rest of the config is whole', () => {
    const masked = channelAnswer(row, false);
    expect(masked).toMatchObject({ config: { url: 'https://hooks.example.com/…', hmac_secret: { secret: 'hook-key' } } });
    expect(JSON.stringify(masked)).not.toContain('token');
    expect(JSON.stringify(masked)).not.toContain('/T/B');
    expect(channelAnswer({ ...row, type: 'email', config: { addresses: ['a@example.com'] } }, false)).toMatchObject({ config: { addresses: ['a@example.com'] } });
  });

  it('maskedUrl: user info, port, path, query and fragment never survive; what is not a URL shows nothing', () => {
    expect(maskedUrl('https://user:pw@hooks.slack.com:8443/services/T/B/x?k=v#f')).toBe('https://hooks.slack.com:8443/…');
    expect(maskedUrl('https://discord.com/api/webhooks/1/abc')).toBe('https://discord.com/…');
    expect(maskedUrl('not a url with a-token')).toBe('…');
    expect(maskedUrl('mailto:x@example.com')).toBe('…');
    expect(maskedUrl('')).toBe('…');
  });

  it('maskedUrl: only http: and https: show a host; any other scheme shows nothing, also with user info in it', () => {
    expect(maskedUrl('ftp://tok@host.example.com/')).toBe('…');
    expect(maskedUrl('ftp://host.example.com/x')).toBe('…');
    expect(maskedUrl('wss://hooks.example.com/socket?token=t')).toBe('…');
    expect(maskedUrl('custom-scheme://tok@hooks.example.com/x')).toBe('…');
    expect(maskedUrl('file:///etc/passwd')).toBe('…');
    expect(maskedUrl('javascript:alert(1)')).toBe('…');
    expect(maskedUrl('http://hooks.example.com/secret-path')).toBe('http://hooks.example.com/…');
    // scheme and host are normalised by the URL parser: upper case never becomes a way around the list
    expect(maskedUrl('HTTPS://Hooks.Example.COM/x')).toBe('https://hooks.example.com/…');
    expect(maskedUrl('FTP://tok@host/')).toBe('…');
  });

  it('maskedUrl: an IPv6 host keeps its brackets and port; a zone id or a broken address shows nothing', () => {
    expect(maskedUrl('https://[2001:db8::1]/hook/tok')).toBe('https://[2001:db8::1]/…');
    expect(maskedUrl('https://user:pw@[2001:DB8:0:0:0:0:0:1]:8443/hook?tok=1')).toBe('https://[2001:db8::1]:8443/…');
    expect(maskedUrl('https://[fe80::1%25eth0]/x')).toBe('…');
    expect(maskedUrl('https://[2001:db8::1/x')).toBe('…');
    expect(maskedUrl('ftp://[2001:db8::1]/x')).toBe('…');
  });

  it('maskedUrl: very long input is bounded; a long path or query is cut, a host longer than a DNS name is not echoed', () => {
    const token = 'x'.repeat(100_000);
    expect(maskedUrl(`https://hooks.example.com/${token}?k=${token}#${token}`)).toBe('https://hooks.example.com/…');
    expect(maskedUrl(`https://${token}:${token}@hooks.example.com/x`)).toBe('https://hooks.example.com/…');
    const label = 'a'.repeat(63);
    const longest = `${label}.${label}.${label}.${'a'.repeat(61)}`;
    expect(longest).toHaveLength(253);
    expect(maskedUrl(`https://${longest}/x`)).toBe(`https://${longest}/…`);
    expect(maskedUrl(`https://${longest}a/x`)).toBe('…');
    expect(maskedUrl(`https://${'b'.repeat(100_000)}.example.com/x`)).toBe('…');
    expect(maskedUrl(token)).toBe('…');
  });

  it('revealsUrls: only a member who may manage channels; a token or any non-member (null) never', () => {
    const member = (role: Member['role']): Member => ({ userId: C1, role, envScope: null });
    expect(revealsUrls(member('owner'))).toBe(true);
    expect(revealsUrls(member('admin'))).toBe(true);
    expect(revealsUrls(member('engineer'))).toBe(false);
    expect(revealsUrls(member('viewer'))).toBe(false);
    expect(revealsUrls(null)).toBe(false);
  });

  it('references: hmac_secret and bot_token at the top level only', () => {
    expect(secretRefsOf({ hmac_secret: { secret: 'a' }, bot_token: { secret: 'b' }, nested: { hmac_secret: { secret: 'c' } } }).map((r) => r.path)).toEqual([
      'body.config.hmac_secret.secret',
      'body.config.bot_token.secret',
    ]);
  });

  it('a test uses the default value, else the first environment by id', () => {
    expect(testPlace({ id: 'x', name: 'n', type: 'token', valueEnvIds: [C2, null] })).toBeNull();
    expect(testPlace({ id: 'x', name: 'n', type: 'token', valueEnvIds: [C2, C1] })).toBe(C1);
    expect(testPlace({ id: 'x', name: 'n', type: 'token', valueEnvIds: [] })).toBeUndefined();
  });
});

describe('channel test', () => {
  it('the headers of the worker scheme; the signature verifies over an empty body', () => {
    const secret = new Secret('whsec-0123456789abcdef-long');
    const now = 1_800_000_000_000;
    const headers = testHeaders(secret, now, 'dozor-test-1');
    expect(headers.map((h) => h.name)).toEqual(['X-Dozor-Event', 'X-Dozor-Delivery', 'X-Dozor-Signature']);
    const signature = headers[2];
    expect(signature?.secret).toBe(true);
    const canonical = `dozor-webhook-v1
${String(now / 1000)}
dozor-test-1
`;
    expect(verifyWebhook({ header: signature?.value ?? '', canonical, secrets: [secret], nowSec: now / 1000, toleranceSec: 300 })).toBe(true);
    expect(testHeaders(null, now, 'dozor-test-2').map((h) => h.name)).toEqual(['X-Dozor-Event', 'X-Dozor-Delivery']);
  });

  it('a URL is split for the checker; the outcome names a class, never the target', () => {
    expect(splitUrl('https://h.example.com/a/b?x=1')).toEqual({ baseUrl: 'https://h.example.com', path: '/a/b?x=1' });
    expect(splitUrl('not a url')).toBeNull();
    expect(webhookResult('response', 204)).toEqual({ ok: true, error: null });
    expect(webhookResult('response', 500)).toEqual({ ok: false, error: TEST_ERRORS.status });
    expect(webhookResult('refused', null)).toEqual({ ok: false, error: TEST_ERRORS.refused });
    expect(webhookResult('timeout', null)).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
  });

  it('a company bot whose webhook was not registered says why: the token refused or Telegram unreachable, never "not available"', () => {
    expect(telegramRegisterError('refused')).toEqual({ ok: false, error: TEST_ERRORS.botRefused });
    expect(telegramRegisterError('unreachable')).toEqual({ ok: false, error: TEST_ERRORS.botUnreachable });
    expect(telegramRegisterError('not_configured')).toEqual({ ok: false, error: TEST_ERRORS.unsupported });
    expect(TEST_ERRORS.botRefused).toMatch(/refused the bot token/);
    expect(TEST_ERRORS.botUnreachable).toMatch(/could not be reached/);
    for (const error of [TEST_ERRORS.botRefused, TEST_ERRORS.botUnreachable]) expect(error).not.toBe(TEST_ERRORS.unsupported);
    // a reason this module does not know (a wider registrar) still fails, never answers ok
    expect(telegramRegisterError('later' as never)).toEqual({ ok: false, error: TEST_ERRORS.botUnreachable });
  });
});

describe('telegram (T-053 interface)', () => {
  it('the webhook path of a company bot and the updates it asks for', () => {
    expect(telegramWebhookPath(C1.toUpperCase())).toBe(`/api/v1/telegram/webhook/${C1}`);
    expect(TELEGRAM_ALLOWED_UPDATES).toEqual(['callback_query', 'message']);
  });

  const MASTER = 'm'.repeat(40);
  const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);

  it('registered with an https PUBLIC_URL (Telegram takes https webhooks only); TELEGRAM_WEBHOOK_SECRET is not needed (T-301)', () => {
    expect(telegramBotsFromEnv({}, KEYRING)).toBe(pendingTelegramBots);
    expect(telegramBotsFromEnv({ TELEGRAM_WEBHOOK_SECRET: MASTER }, KEYRING)).toBe(pendingTelegramBots);
    expect(telegramBotsFromEnv({ PUBLIC_URL: 'http://127.0.0.1:5173' }, KEYRING)).toBe(pendingTelegramBots);
    expect(telegramBotsFromEnv({ PUBLIC_URL: 'https://dozor.example.com' }, KEYRING).enabled).toBe(true);
    expect(telegramBotsFromEnv({ TELEGRAM_WEBHOOK_SECRET: MASTER, PUBLIC_URL: 'https://dozor.example.com' }, KEYRING).enabled).toBe(true);
    expect(httpsOrigin('https://dozor.example.com/')).toBe('https://dozor.example.com');
  });

  it('the body of setWebhook: the URL of the channel, its keyring secret (T-301), the updates; no token', () => {
    const bots = new HttpTelegramBots({ keyring: KEYRING, publicOrigin: 'https://dozor.example.com' });
    const request = bots.webhookRequest(C1);
    expect(request).toEqual({ url: `https://dozor.example.com/api/v1/telegram/webhook/${C1}`, secret_token: telegramWebhookSecret(KEYRING, C1).expose(), allowed_updates: ['callback_query', 'message'] });
    // what the webhook gate checks: this channel's secret, not another channel's
    expect(verifyTelegramWebhookSecret(KEYRING, C1, request.secret_token)).toBe(true);
    expect(verifyTelegramWebhookSecret(KEYRING, C2, request.secret_token)).toBe(false);
    expect(request.secret_token).not.toContain(MASTER);
  });
});
