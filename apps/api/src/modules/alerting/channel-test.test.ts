// A webhook test resolves the name through the public resolvers of the cloud and refuses Dozor's own addresses (T-355).
import type { Dialer, DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import 'reflect-metadata';
import { Secret } from '@dozor/crypto/redact';
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH, brandedHtml, escapeHtml, textToHtml } from '@dozor/mailer/layout';
import { type MailMessage, MailerError, type SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { readChannelTest } from '../../../../worker/src/notifier/channel-test/payload.ts';
import type { EmailTexts } from '../../../../worker/src/notifier/core/render.ts';
import { alertHtml } from '../../../../worker/src/notifier/email/email.ts';
import { PROCESS_MAILER_SLOTS, SMTP_MAILER, type SmtpTransport } from '../mail/mailer.ts';
import { processMail } from '../mail/module.ts';
import { channelTestMailSlotsFromEnv } from '../mail/shares.ts';
import { CHANNEL_TESTER } from './tokens.ts';
import { apiModule, processChannelTestMailSlots } from './module.ts';
import { TEST_ALL } from './channels-test-all.ts';
import type { RegisterResult } from './telegram.ts';
import {
  CHANNEL_TEST_MAIL,
  channelAddresses,
  TEST_CAPS,
  TEST_COOLDOWN,
  EMAIL_TEST_TEXT,
  ProductionChannelTester,
  renderTestPreview,
  pushTestPayload,
  TEST_ERRORS,
  TestCooldown,
  TestMailShare,
  type TestRequest,
  telegramSendError,
  testMailHtml,
} from './channel-test.ts';

const OWN = '93.184.216.0/24';
const live = (): AbortSignal => new AbortController().signal;

function network(zone: Readonly<Record<string, readonly string[]>>): { direct: DnsTransport; dialer: Dialer; asked: DnsQuery[]; dialled: string[] } {
  const asked: DnsQuery[] = [];
  const dialled: string[] = [];
  return {
    asked,
    dialled,
    direct: {
      query: (query) => {
        asked.push(query);
        const answer = zone[`${query.type} ${query.name}`];
        return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
      },
    },
    dialer: {
      dial: (target) => {
        dialled.push(target.address);
        return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    },
  };
}

const webhook = (url: string) => ({ type: 'webhook' as const, url, secret: null });

describe('ProductionChannelTester network', () => {
  it('resolves the webhook host through the configured public resolvers, never the machine', async () => {
    const net = network({ 'A hooks.example.com': ['93.184.215.14'] });
    const tester = new ProductionChannelTester({ env: { CLOUD_PROBE_RESOLVERS: '9.9.9.9' }, direct: net.direct, dialer: net.dialer });
    expect(await tester.test(webhook('https://hooks.example.com/in'), live())).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
    expect(net.asked.length).toBeGreaterThan(0);
    expect(net.asked.every((q) => q.server?.address === '9.9.9.9' && q.server.port === 53)).toBe(true);
    expect(net.dialled).toEqual(['93.184.215.14']);
  });

  it('never dials Dozor own addresses (CLOUD_PROBE_DENY_CIDRS), by name or as a literal', async () => {
    const net = network({ 'A own.example.com': ['93.184.216.7'] });
    const tester = new ProductionChannelTester({ env: { CLOUD_PROBE_DENY_CIDRS: OWN }, direct: net.direct, dialer: net.dialer });
    const byName = await tester.test(webhook('https://own.example.com/in'), live());
    expect(byName.ok).toBe(false);
    expect(net.dialled).toEqual([]);
    expect(net.asked.every((q) => q.server !== null)).toBe(true);
    expect(await tester.test(webhook('https://93.184.216.7/in'), live())).toMatchObject({ ok: false });
    expect(net.dialled).toEqual([]);
    // without the deny list the same name is dialled: the refusal above is the deny list's
    const open = network({ 'A own.example.com': ['93.184.216.7'] });
    await new ProductionChannelTester({ env: {}, direct: open.direct, dialer: open.dialer }).test(webhook('https://own.example.com/in'), live());
    expect(open.dialled).toEqual(['93.184.216.7']);
  });

  it('T-450: reaches the ports of NOTIFIER_WEBHOOK_PORTS like the worker (any by default); refuses others naming the allowed ones', async () => {
    const zone = { 'A hooks.example.com': ['93.184.215.14'] };
    const dialled: string[] = [];
    const dialer: Dialer = {
      dial: (target) => {
        dialled.push(`${target.address}:${target.port}`);
        return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    };
    const tester = (env: Readonly<Record<string, string>>) => new ProductionChannelTester({ env, direct: network(zone).direct, dialer });

    // The default is the worker's: a webhook on 8443 is reached (it was refused before T-450, though the worker delivers to it).
    expect(await tester({}).test(webhook('https://hooks.example.com:8443/in'), live())).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
    expect(dialled).toEqual(['93.184.215.14:8443']);

    const only443 = tester({ NOTIFIER_WEBHOOK_PORTS: '443' });
    const refused443 = 'the address of the webhook is not allowed for a test (https on port 443 to a public address only)';
    expect(await only443.test(webhook('https://hooks.example.com:8443/in'), live())).toEqual({ ok: false, error: refused443 });
    expect(await only443.test(webhook('https://hooks.example.com/in'), live())).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
    expect(dialled).toEqual(['93.184.215.14:8443', '93.184.215.14:443']);

    const listed = tester({ NOTIFIER_WEBHOOK_PORTS: ' 443, 8000-8100 ' });
    expect(await listed.test(webhook('https://hooks.example.com:8100/in'), live())).toEqual({ ok: false, error: TEST_ERRORS.unreachable });
    expect(await listed.test(webhook('https://hooks.example.com:8101/in'), live())).toEqual({
      ok: false,
      error: 'the address of the webhook is not allowed for a test (https on ports 443, 8000-8100 to a public address only)',
    });
    expect(dialled.at(-1)).toBe('93.184.215.14:8100');
    expect(dialled).toHaveLength(3);
  });

  it('T-450: a malformed NOTIFIER_WEBHOOK_PORTS makes no tester, naming the variable, never the value', () => {
    expect(() => new ProductionChannelTester({ env: { NOTIFIER_WEBHOOK_PORTS: 'banana-split' } })).toThrow(/^NOTIFIER_WEBHOOK_PORTS: ports are 1\.\.65535$/);
    expect(() => new ProductionChannelTester({ env: { NOTIFIER_WEBHOOK_PORTS: '9000-8000' } })).toThrow(/NOTIFIER_WEBHOOK_PORTS/);
  });

  it('does not start in production without the deny list', () => {
    expect(() => new ProductionChannelTester({ env: { NODE_ENV: 'production' } })).toThrow(/CLOUD_PROBE_DENY_CIDRS is required in production/);
    expect(() => new ProductionChannelTester({ env: { NODE_ENV: 'production', CLOUD_PROBE_DENY_CIDRS: OWN } })).not.toThrow();
  });
});

// ---- T-333: the test sends of telegram (company bot) and email, the cooldown, the push payload ----

describe('TestCooldown', () => {
  it('one claim per key until the cooldown has passed; exactly at the end the key is free again', () => {
    let now = 1_000;
    const cooldown = new TestCooldown(60_000, { now: () => now });
    expect(cooldown.claim('a')).toBe(true);
    expect(cooldown.claim('a')).toBe(false);
    expect(cooldown.claim('b')).toBe(true);
    now += 59_999;
    expect(cooldown.claim('a')).toBe(false);
    now += 1;
    expect(cooldown.claim('a')).toBe(true);
    expect(cooldown.claim('a')).toBe(false);
  });

  it('bounded: with every room taken a new key is refused, an old one is never forgotten early; expired claims make room', () => {
    let now = 0;
    const cooldown = new TestCooldown(1_000, { now: () => now, max: 2 });
    expect(cooldown.claim('a')).toBe(true);
    now = 500;
    expect(cooldown.claim('b')).toBe(true);
    expect(cooldown.claim('c')).toBe(false);
    expect(cooldown.claim('a')).toBe(false);
    now = 1_000;
    // a expired, b still held
    expect(cooldown.claim('c')).toBe(true);
    expect(cooldown.claim('b')).toBe(false);
  });

  it('a clock that gives no finite number refuses (fails closed); a cooldown or room that is not a positive integer is refused', () => {
    expect(new TestCooldown(1_000, { now: () => Number.NaN }).claim('a')).toBe(false);
    expect(new TestCooldown(1_000, { now: () => Number.POSITIVE_INFINITY }).claim('a')).toBe(false);
    for (const ms of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => new TestCooldown(ms)).toThrow(RangeError);
    for (const max of [0, 1.5, Number.NaN]) expect(() => new TestCooldown(1_000, { max })).toThrow(RangeError);
  });
});

describe('channelAddresses', () => {
  it('the addresses of an email config, lower-cased, without repeats', () => {
    expect(channelAddresses({ addresses: ['Ops@Example.com', 'ops@example.com', 'b@example.com'] })).toEqual(['ops@example.com', 'b@example.com']);
  });

  it('null for anything that is not an email config of 1..20 addresses', () => {
    for (const config of [null, {}, { addresses: [] }, { addresses: 'a@b.c' }, { addresses: [1] }, { addresses: ['ab'] }, { addresses: ['a'.repeat(255)] }, { addresses: Array.from({ length: 21 }, (_, i) => `${String(i)}@x.io`) }]) {
      expect(channelAddresses(config)).toBeNull();
    }
  });
});

describe('pushTestPayload', () => {
  it('is exactly what the worker reads (ChannelTestSchema of notifier/channel-test), ids lower-cased', () => {
    const channelId = '0190A5B2-0000-7000-8000-00000000000C';
    const userId = '0190a5b2-0000-7000-8000-00000000000e';
    const payload = pushTestPayload(channelId, userId);
    expect(payload).toEqual({ v: 1, source: 'channel_test', channel: 'push', channelId: channelId.toLowerCase(), userId });
    expect(readChannelTest('notify', JSON.parse(JSON.stringify(payload)))).toEqual({ kind: 'channel_test', payload });
  });
});

interface Sent {
  readonly message: MailMessage;
  readonly signal: AbortSignal | undefined;
}

function mail(fail: (to: string) => Error | null = () => null): { transport: SmtpTransport; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    transport: {
      domain: 'notify.example.test',
      mailer: {
        send: (message, options) => {
          sent.push({ message, signal: options?.signal });
          const error = fail(message.to);
          return error === null ? Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind }) : Promise.reject(error);
        },
      },
    },
  };
}

const CHANNEL = '0190a5b2-0000-7000-8000-00000000000c';
const email = (to: readonly string[], skipped = false, channelId = CHANNEL): TestRequest => ({ type: 'email', channelId, to, skipped });

describe('ProductionChannelTester email', () => {
  it('mails the fixed text to each member address, one after the other, with a Message-ID of its own on the domain of the mailer', async () => {
    const m = mail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    expect(await tester.test(email(['anna@example.com', 'boris@example.com']), live())).toEqual({ ok: true, error: null });
    expect(m.sent.map((s) => s.message.to)).toEqual(['anna@example.com', 'boris@example.com']);
    for (const { message, signal } of m.sent) {
      expect(message).toMatchObject({ subject: EMAIL_TEST_TEXT.subject, text: EMAIL_TEST_TEXT.text, kind: 'notification' });
      expect(message.messageId).toMatch(/^<dozor-test-[0-9a-f-]{36}@notify\.example\.test>$/);
      expect(signal).toBeDefined();
    }
    expect(new Set(m.sent.map((s) => s.message.messageId)).size).toBe(2);
  });

  it('per channel cooldown: a second test of the channel within the cooldown sends nothing, another channel is not held', async () => {
    let now = 0;
    const m = mail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport, cooldown: new TestCooldown(TEST_COOLDOWN.cooldownMs, { now: () => now }) });
    expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: true, error: null });
    expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    // the same channel by another spelling of its id is the same channel
    expect(await tester.test(email(['anna@example.com'], false, CHANNEL.toUpperCase()), live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(await tester.test(email(['anna@example.com'], false, '0190a5b2-0000-7000-8000-0000000000ff'), live())).toEqual({ ok: true, error: null });
    expect(m.sent).toHaveLength(2);
    now = TEST_COOLDOWN.cooldownMs;
    expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: true, error: null });
    expect(m.sent).toHaveLength(3);
  });

  it('a mail server that refuses keeps the cooldown; nothing of the address or the answer is in the result', async () => {
    const m = mail((to) => (to === 'boris@example.com' ? new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' }) : null));
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    const result = await tester.test(email(['anna@example.com', 'boris@example.com', 'vera@example.com']), live());
    expect(result).toEqual({ ok: false, error: TEST_ERRORS.mailFailed });
    expect(JSON.stringify(result)).not.toContain('example.com');
    expect(m.sent.map((s) => s.message.to)).toEqual(['anna@example.com', 'boris@example.com']);
    expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
  });

  it('other addresses of the channel were skipped: the members got the test, the answer says the others did not', async () => {
    const m = mail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    expect(await tester.test(email(['anna@example.com'], true), live())).toEqual({ ok: false, error: TEST_ERRORS.emailSomeSkipped });
    expect(m.sent).toHaveLength(1);
  });

  it('no member address: nothing sent and no cooldown taken; no mailer: nothing sent', async () => {
    const m = mail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    expect(await tester.test(email([], true), live())).toEqual({ ok: false, error: TEST_ERRORS.emailNoMember });
    expect(m.sent).toEqual([]);
    expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: true, error: null });
    expect(await new ProductionChannelTester({ env: {} }).test(email(['anna@example.com']), live())).toEqual({ ok: false, error: TEST_ERRORS.mailOff });
  });

  it('a stopped test sends no further mail and answers timedOut', async () => {
    const stop = new AbortController();
    const m = mail(() => {
      stop.abort();
      return new MailerError('aborted', { outcome: 'temporary', stage: 'connect' });
    });
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    expect(await tester.test(email(['anna@example.com', 'boris@example.com']), stop.signal)).toEqual({ ok: false, error: TEST_ERRORS.timedOut });
    expect(m.sent).toHaveLength(1);
  });
});

describe('the HTML part of the test mail (T-492)', () => {
  const ORIGIN = 'https://dozor.example.test';

  it('renders the selected template with safe examples inside a labelled test, preserving the plain part', async () => {
    const preview = renderTestPreview('<p>{{service.name}}: {{check.error}}</p>');
    if (!preview) throw new Error('expected a preview');
    expect(preview).toContain('gateway: HTTP 503 &lt;upstream timeout&gt;');
    const m = mail();
    const tester = new ProductionChannelTester({ env: { PUBLIC_URL: ORIGIN } }, { transport: m.transport });
    const request = { type: 'email', channelId: CHANNEL, to: ['anna@example.com'], skipped: false, preview } as const;
    expect(await tester.test(request, live())).toEqual({ ok: true, error: null });
    const bodyHtml = textToHtml(EMAIL_TEST_TEXT.text) + preview;
    expect(m.sent[0]?.message).toMatchObject({
      ...EMAIL_TEST_TEXT,
      html: brandedHtml({ origin: ORIGIN, lang: 'ru', title: EMAIL_TEST_TEXT.subject, bodyHtml }),
    });
    expect(testMailHtml(null, preview)).toBe(bodyHtml);
  });

  it('rejects empty or invalid previews and never passes through tenant scripts', () => {
    for (const source of ['', '  ', '{{not.known}}', 'legacy\u0000text', '<script>alert(1)</script>']) expect(renderTestPreview(source)).toBeNull();
  });

  it('with PUBLIC_URL: the Dozor layout with absolute brand image URLs around the escaped text; the text part is unchanged', async () => {
    const m = mail();
    const tester = new ProductionChannelTester({ env: { PUBLIC_URL: ORIGIN } }, { transport: m.transport });
    expect(await tester.test(email(['anna@example.com', 'boris@example.com']), live())).toEqual({ ok: true, error: null });
    expect(m.sent).toHaveLength(2);
    for (const { message } of m.sent) {
      expect(message.text).toBe(EMAIL_TEST_TEXT.text);
      expect(message.subject).toBe(EMAIL_TEST_TEXT.subject);
      const html = message.html ?? '';
      expect(html).toContain(`<img src="${ORIGIN}${BRAND_HEADER_PATH}"`);
      expect(html).toContain(`<img src="${ORIGIN}${BRAND_FOOTER_PATH}"`);
      expect(html).toContain('<html lang="ru">');
      expect(html).toContain(`<title>${escapeHtml(EMAIL_TEST_TEXT.subject)}</title>`);
      // both parts say the same: every paragraph of the text, escaped
      for (const paragraph of EMAIL_TEST_TEXT.text.split('\n\n').map((p) => p.trim())) expect(html).toContain(`>${escapeHtml(paragraph)}</p>`);
      // no relative, data or cid image
      expect(html).not.toMatch(/src="(?!https:\/\/)/);
    }
  });

  it('is the HTML of a real alert mail of a built-in text (worker notifier/email alertHtml), not a layout of its own', () => {
    const texts: EmailTexts = { subject: EMAIL_TEST_TEXT.subject, text: EMAIL_TEST_TEXT.text, problems: [] };
    const alert = alertHtml(texts, ORIGIN, 'ru');
    expect(testMailHtml(ORIGIN)).toBe(alert);
    expect(testMailHtml(ORIGIN)).toBe(brandedHtml({ origin: ORIGIN, lang: 'ru', title: EMAIL_TEST_TEXT.subject, bodyHtml: textToHtml(EMAIL_TEST_TEXT.text) }));
  });

  it('escapes what it shows: markup in the text never becomes markup', () => {
    // the fixed text has nothing to escape today; the paragraphs are textToHtml's, which escapes
    expect(textToHtml('a <b> & "c"')).toBe('<p style="margin:0 0 16px;">a &lt;b&gt; &amp; &quot;c&quot;</p>');
    expect(testMailHtml(ORIGIN)).not.toContain('<b>');
  });

  it('without a usable origin there is no HTML part: plain text only, as before', async () => {
    expect(testMailHtml(null)).toBeUndefined();
    expect(testMailHtml('http://dozor.example.test')).toBeUndefined();
    for (const [network, extra] of [
      [{ env: {} }, {}],
      [{ env: { PUBLIC_URL: '' } }, {}],
      // an explicit null wins over the env
      [{ env: { PUBLIC_URL: ORIGIN } }, { brandOrigin: null }],
    ] as const) {
      const m = mail();
      const tester = new ProductionChannelTester(network, { transport: m.transport, ...extra });
      expect(await tester.test(email(['anna@example.com']), live())).toEqual({ ok: true, error: null });
      expect(m.sent).toHaveLength(1);
      expect(m.sent[0]?.message.text).toBe(EMAIL_TEST_TEXT.text);
      expect(m.sent[0]?.message).not.toHaveProperty('html');
    }
  });

  it('an explicit origin is used as it is; a malformed PUBLIC_URL makes no tester (the rule of sign-in)', async () => {
    const m = mail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport, brandOrigin: 'http://localhost:5173' });
    await tester.test(email(['anna@example.com']), live());
    expect(m.sent[0]?.message.html).toContain('<img src="http://localhost:5173/brand/email-header-1200x200.png"');
    expect(() => new ProductionChannelTester({ env: { PUBLIC_URL: 'http://dozor.example.test' } }, { transport: null })).toThrow(/PUBLIC_URL/);
    expect(() => new ProductionChannelTester({ env: { PUBLIC_URL: `${ORIGIN}/app` } }, { transport: null })).toThrow(/PUBLIC_URL/);
  });
});

/** A transport whose every send is held until the test settles it (in the order they came). */
function heldMail(): { transport: SmtpTransport; sent: MailMessage[]; held: number; finish: (error?: Error) => void } {
  const sent: MailMessage[] = [];
  const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
  return {
    sent,
    get held() {
      return pending.length;
    },
    transport: {
      domain: 'notify.example.test',
      mailer: {
        send: (message) => {
          sent.push(message);
          return new Promise<SendResult>((resolve, reject) => {
            pending.push({ resolve: () => resolve({ status: 'sent', messageId: message.messageId, kind: message.kind }), reject });
          });
        },
      },
    },
    finish: (error?: Error) => {
      const next = pending.shift();
      if (next === undefined) throw new Error('nothing is being sent');
      if (error === undefined) next.resolve();
      else next.reject(error);
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const channel = (n: number): string => `0190a5b2-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('the share of channel tests in the process mailer (T-446)', () => {
  it('defaults: 1 send of the 8, at most half of the mailer by CHANNEL_TEST_MAIL_SLOTS, 16 waiting', () => {
    expect(CHANNEL_TEST_MAIL).toEqual({ slots: 1, maxSlots: 4, maxWaiting: 16 });
    expect(CHANNEL_TEST_MAIL.maxSlots).toBe(PROCESS_MAILER_SLOTS / 2);
    expect(CHANNEL_TEST_MAIL.maxWaiting).toBe(TEST_CAPS.perProcess * TEST_ALL.concurrency);
  });

  it('CHANNEL_TEST_MAIL_SLOTS: absent or blank is the default, 1..4 inclusive (spaces trimmed)', () => {
    expect(channelTestMailSlotsFromEnv({})).toBe(1);
    expect(channelTestMailSlotsFromEnv({ CHANNEL_TEST_MAIL_SLOTS: '  ' })).toBe(1);
    expect(channelTestMailSlotsFromEnv({ CHANNEL_TEST_MAIL_SLOTS: '1' })).toBe(1);
    expect(channelTestMailSlotsFromEnv({ CHANNEL_TEST_MAIL_SLOTS: ' 4 ' })).toBe(4);
  });

  it.each(['0', '5', '8', '-1', '+2', '1.5', '1e0', 'two', 'NaN', 'Infinity', '0x2', '9'.repeat(40)])(
    'CHANNEL_TEST_MAIL_SLOTS=%s refuses to start; the message names the variable, not the value',
    (value) => {
      let message = '';
      try {
        channelTestMailSlotsFromEnv({ CHANNEL_TEST_MAIL_SLOTS: value });
      } catch (error: unknown) {
        message = error instanceof TypeError ? error.message : '';
      }
      expect(message).toBe('CHANNEL_TEST_MAIL_SLOTS: a whole number from 1 to 4');
    },
  );

  it('the alerting module of the process refuses a sum of shares over the mailer, and takes one that fills it exactly', () => {
    expect(processChannelTestMailSlots({ NODE_ENV: 'production' })).toBe(1);
    expect(processChannelTestMailSlots({ CHANNEL_TEST_MAIL_SLOTS: '2', AUTH_MAIL_UNCONFIRMED_SLOTS: '1' })).toBe(2);
    expect(() => processChannelTestMailSlots({ CHANNEL_TEST_MAIL_SLOTS: '2' })).toThrow(
      'STATUS_MAIL_SLOTS, AUTH_MAIL_UNCONFIRMED_SLOTS, AUTH_MAIL_ACCOUNT_SLOTS and CHANNEL_TEST_MAIL_SLOTS: together at most 8, the sends of the mailer',
    );
    expect(() => processChannelTestMailSlots({ STATUS_MAIL_SLOTS: '2' })).toThrow(/together at most 8/);
    expect(() => processChannelTestMailSlots({ CHANNEL_TEST_MAIL_SLOTS: 'x' })).toThrow(/^CHANNEL_TEST_MAIL_SLOTS/);
  });

  it('TestMailShare refuses slots that are not whole numbers of at least 1 (never fails open), and the tester with it', () => {
    for (const slots of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new TestMailShare(slots)).toThrow(RangeError);
      expect(() => new ProductionChannelTester({ env: {} }, { transport: null, slots })).toThrow(RangeError);
    }
    expect(() => new TestMailShare(1, -1)).toThrow(RangeError);
    expect(() => new TestMailShare(1, Number.NaN)).toThrow(RangeError);
  });

  it('TestMailShare: a free send at once; then waiters in order; a release passes the send to the first waiter; release is idempotent', async () => {
    const share = new TestMailShare(1, 2);
    const first = await share.take(live());
    expect(first).not.toBeNull();
    const order: string[] = [];
    const second = share.take(live()).then((r) => (order.push('second'), r));
    const third = share.take(live()).then((r) => (order.push('third'), r));
    expect(await share.take(live())).toBeNull(); // the list of 2 is full
    expect(share.waiting).toBe(2);
    first?.();
    first?.(); // a second release changes nothing
    await flush();
    expect(order).toEqual(['second']);
    expect(share.taken).toBe(1);
    expect(share.waiting).toBe(1);
    (await second)?.();
    (await third)?.();
    expect(order).toEqual(['second', 'third']);
    expect(share.taken).toBe(0);
    expect(share.waiting).toBe(0);
  });

  it('TestMailShare: a waiter whose signal aborts leaves the list with null and never holds a send; an aborted signal gets none', async () => {
    const share = new TestMailShare(1, 4);
    expect(await share.take(AbortSignal.abort())).toBeNull();
    const held = await share.take(live());
    const stop = new AbortController();
    const waiting = share.take(stop.signal);
    const after = share.take(live());
    stop.abort();
    expect(await waiting).toBeNull();
    expect(share.waiting).toBe(1);
    held?.();
    const next = await after;
    expect(next).not.toBeNull();
    expect(share.taken).toBe(1);
    next?.();
    expect(share.taken).toBe(0);
  });

  it('a second e-mail test while the share is taken waits, then mails when the first one is done; never more test sends than the share', async () => {
    const m = heldMail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    const first = tester.test(email(['anna@example.com', 'boris@example.com'], false, channel(1)), live());
    const second = tester.test(email(['vera@example.com'], false, channel(2)), live());
    await flush();
    expect(m.sent.map((s) => s.to)).toEqual(['anna@example.com']);
    m.finish();
    await flush();
    // the first test holds the share between its own letters: the second still waits
    expect(m.sent.map((s) => s.to)).toEqual(['anna@example.com', 'boris@example.com']);
    m.finish();
    expect(await first).toEqual({ ok: true, error: null });
    await flush();
    expect(m.sent.map((s) => s.to)).toEqual(['anna@example.com', 'boris@example.com', 'vera@example.com']);
    m.finish();
    expect(await second).toEqual({ ok: true, error: null });
  });

  it('a test that gets no send within its time answers mailBusy, sends nothing and keeps no cooldown: tried again later, it mails', async () => {
    const m = heldMail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    const first = tester.test(email(['anna@example.com'], false, channel(1)), live());
    const stop = new AbortController();
    const second = tester.test(email(['vera@example.com'], false, channel(2)), stop.signal);
    await flush();
    stop.abort();
    const result = await second;
    expect(result).toEqual({ ok: false, error: TEST_ERRORS.mailBusy });
    expect(JSON.stringify(result)).not.toContain('example.com');
    expect(m.sent.map((s) => s.to)).toEqual(['anna@example.com']);
    m.finish();
    expect(await first).toEqual({ ok: true, error: null });
    const again = tester.test(email(['vera@example.com'], false, channel(2)), live());
    await flush();
    m.finish();
    expect(await again).toEqual({ ok: true, error: null });
  });

  it('beyond the waiting list a test answers mailBusy at once', async () => {
    const m = heldMail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport });
    const stop = new AbortController();
    const running = tester.test(email(['anna@example.com'], false, channel(0)), stop.signal);
    const waiting = Array.from({ length: CHANNEL_TEST_MAIL.maxWaiting }, (_, i) => tester.test(email(['anna@example.com'], false, channel(i + 1)), stop.signal));
    expect(await tester.test(email(['anna@example.com'], false, channel(99)), live())).toEqual({ ok: false, error: TEST_ERRORS.mailBusy });
    stop.abort();
    m.finish();
    expect(await running).toEqual({ ok: true, error: null });
    for (const result of await Promise.all(waiting)) expect(result).toEqual({ ok: false, error: TEST_ERRORS.mailBusy });
    expect(m.sent).toHaveLength(1);
  });

  it('CHANNEL_TEST_MAIL_SLOTS=2: two tests mail at once, the third waits', async () => {
    const m = heldMail();
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport, slots: 2 });
    const tests = [1, 2, 3].map((n) => tester.test(email([`p${n}@example.com`], false, channel(n)), live()));
    await flush();
    expect(m.held).toBe(2);
    m.finish();
    await flush();
    expect(m.held).toBe(2);
    m.finish();
    m.finish();
    for (const result of await Promise.all(tests)) expect(result).toEqual({ ok: true, error: null });
  });

  it('a failed, a stopped and a cooled-down test each give the send back', async () => {
    const m = heldMail();
    let now = 0;
    const tester = new ProductionChannelTester({ env: {} }, { transport: m.transport, cooldown: new TestCooldown(TEST_COOLDOWN.cooldownMs, { now: () => now }) });
    const failing = tester.test(email(['anna@example.com'], false, channel(1)), live());
    await flush();
    m.finish(new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' }));
    expect(await failing).toEqual({ ok: false, error: TEST_ERRORS.mailFailed });
    // the same channel again: the cooldown answers and the send is given back at once
    expect(await tester.test(email(['anna@example.com'], false, channel(1)), live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    const stop = new AbortController();
    const stopped = tester.test(email(['anna@example.com', 'boris@example.com'], false, channel(2)), stop.signal);
    await flush();
    stop.abort();
    m.finish(new MailerError('aborted', { outcome: 'temporary', stage: 'connect' }));
    expect(await stopped).toEqual({ ok: false, error: TEST_ERRORS.timedOut });
    now = TEST_COOLDOWN.cooldownMs;
    const last = tester.test(email(['vera@example.com'], false, channel(3)), live());
    await flush();
    expect(m.held).toBe(1);
    m.finish();
    expect(await last).toEqual({ ok: true, error: null });
  });
});

describe('ProductionChannelTester telegram and push', () => {
  const TOKEN = '123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456';
  const bot = { token: new Secret(TOKEN), chat: { chatId: '-100500', topicId: null } };
  const answering = (status: number, body: string) => {
    const urls: string[] = [];
    return { urls, telegram: { apiOrigin: 'http://127.0.0.1:1', fetch: (url: string) => (urls.push(url), Promise.resolve({ status, text: () => Promise.resolve(body) })) } };
  };

  it('a company bot sends the test message; each failure answers its fixed sentence, never the token or the chat', async () => {
    const ok = answering(200, '{"ok":true}');
    expect(await new ProductionChannelTester({ env: {}, telegram: ok.telegram }).test({ type: 'telegram', channelId: CHANNEL, bot, register: null }, live())).toEqual({ ok: true, error: null });
    expect(ok.urls).toEqual([`http://127.0.0.1:1/bot${TOKEN}/sendMessage`]);
    for (const [status, error] of [
      [401, TEST_ERRORS.botRefused],
      [403, TEST_ERRORS.chatRefused],
      [429, TEST_ERRORS.telegramBusy],
      [502, TEST_ERRORS.telegramUnreachable],
    ] as const) {
      const failing = answering(status, '{"ok":false,"description":"chat -100500"}');
      const result = await new ProductionChannelTester({ env: {}, telegram: failing.telegram }).test({ type: 'telegram', channelId: CHANNEL, bot, register: null }, live());
      expect(result).toEqual({ ok: false, error });
      expect(JSON.stringify(result)).not.toMatch(/100500|123456/);
    }
  });

  it('per channel cooldown: a looped test reaches Telegram once (registration and message); another channel is not held', async () => {
    let now = 0;
    const t = answering(200, '{"ok":true}');
    const registrations: string[] = [];
    const register = (signal: AbortSignal): Promise<RegisterResult> => {
      registrations.push(signal.aborted ? 'aborted' : 'live');
      return Promise.resolve({ ok: true });
    };
    const tester = new ProductionChannelTester({ env: {}, telegram: t.telegram }, { transport: null, cooldown: new TestCooldown(TEST_COOLDOWN.cooldownMs, { now: () => now }) });
    const request = { type: 'telegram', channelId: CHANNEL, bot, register } as const;
    expect(await tester.test(request, live())).toEqual({ ok: true, error: null });
    for (let i = 0; i < 5; i += 1) expect(await tester.test({ ...request, channelId: CHANNEL.toUpperCase() }, live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(registrations).toEqual(['live']);
    expect(t.urls).toHaveLength(1);
    expect(await tester.test({ ...request, channelId: '0190a5b2-0000-7000-8000-0000000000ff' }, live())).toEqual({ ok: true, error: null });
    now = TEST_COOLDOWN.cooldownMs - 1;
    expect(await tester.test(request, live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    now = TEST_COOLDOWN.cooldownMs;
    expect(await tester.test(request, live())).toEqual({ ok: true, error: null });
    expect(t.urls).toHaveLength(3);
  });

  it('a registration that fails answers why, sends no message and keeps the cooldown', async () => {
    const t = answering(200, '{"ok":true}');
    const tester = new ProductionChannelTester({ env: {}, telegram: t.telegram });
    const refused = { type: 'telegram', channelId: CHANNEL, bot, register: () => Promise.resolve<RegisterResult>({ ok: false, reason: 'refused' }) } as const;
    expect(await tester.test(refused, live())).toEqual({ ok: false, error: TEST_ERRORS.botRefused });
    expect(t.urls).toEqual([]);
    expect(await tester.test({ ...refused, register: null }, live())).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(t.urls).toEqual([]);
  });

  it('push (the row is written in step 1): unsupported here, nothing sent', async () => {
    const t = answering(200, '{"ok":true}');
    const tester = new ProductionChannelTester({ env: {}, telegram: t.telegram });
    expect(await tester.test({ type: 'push', channelId: CHANNEL }, live())).toEqual({ ok: false, error: TEST_ERRORS.unsupported });
    expect(t.urls).toEqual([]);
  });

  it('telegramSendError: every reason is a failure with its sentence', () => {
    expect(telegramSendError('token_refused')).toEqual({ ok: false, error: TEST_ERRORS.botRefused });
    expect(telegramSendError('chat_refused')).toEqual({ ok: false, error: TEST_ERRORS.chatRefused });
    expect(telegramSendError('rate_limited')).toEqual({ ok: false, error: TEST_ERRORS.telegramBusy });
    expect(telegramSendError('unreachable')).toEqual({ ok: false, error: TEST_ERRORS.telegramUnreachable });
  });
});

describe('the production wiring of the tester (module.ts)', () => {
  it('the alerting module of the process imports processMail and gives its SMTP_MAILER to a ProductionChannelTester that mails with it', async () => {
    const imports: unknown = Reflect.getMetadata('imports', apiModule.module);
    expect(imports).toEqual([processMail]);
    const providers: unknown = Reflect.getMetadata('providers', apiModule.module);
    const provider: unknown = Array.isArray(providers) ? providers.find((p: unknown) => typeof p === 'object' && p !== null && Reflect.get(p, 'provide') === CHANNEL_TESTER) : undefined;
    expect(provider).toMatchObject({ inject: [SMTP_MAILER] });
    if (typeof provider !== 'object' || provider === null) throw new Error('no CHANNEL_TESTER provider');
    const factory: unknown = Reflect.get(provider, 'useFactory');
    if (typeof factory !== 'function') throw new Error('the tester is not made by a factory');
    const m = mail();
    const made: unknown = Reflect.apply(factory, undefined, [m.transport]);
    expect(made).toBeInstanceOf(ProductionChannelTester);
    if (!(made instanceof ProductionChannelTester)) throw new Error('not a ProductionChannelTester');
    expect(await made.test(email(['anna@example.com']), live())).toEqual({ ok: true, error: null });
    expect(m.sent.map((s) => s.message.to)).toEqual(['anna@example.com']);
  });
});
