import { checkSubject, type MailMessage, MailerError } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { expectBranded, HOSTILE, HOSTILE_ESCAPED } from '../core/brand.test-support.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { EMAIL_BODY_LIMIT } from '../core/params.ts';
import { type Notice, oncallSwapPayload } from '../core/payload.ts';
import { digestPayload } from '../digest/payload.ts';
import { alertHtml, EmailSender, mailOutcome, messageIdOf } from './email.ts';

const BRAND = 'https://app.dozor.example';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const ENV = '01890000-0000-7000-8000-000000000003';
const CHANNEL = '01890000-0000-7000-8000-0000000000a1';
const NOW = Date.UTC(2026, 11, 5, 12, 0);

describe('mailOutcome', () => {
  it('temporary is retried, permanent fails, unknown is never retried, anything else is a retried bug', () => {
    expect(mailOutcome(new MailerError('timeout', { outcome: 'temporary', stage: 'connect' }))).toEqual({ kind: 'retry', reason: 'mail.timeout' });
    expect(mailOutcome(new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' }))).toEqual({ kind: 'failed', reason: 'mail.rejected' });
    expect(mailOutcome(new MailerError('timeout', { outcome: 'unknown', stage: 'data' }))).toEqual({ kind: 'unknown', reason: 'mail.timeout' });
    expect(mailOutcome(new Error('x'))).toEqual({ kind: 'retry', reason: 'mail_error' });
  });

  it('the Message-ID of a row is the same for every attempt', () => {
    expect(messageIdOf('42', 'notify.dozor.example')).toBe('<dozor-42@notify.dozor.example>');
  });
});

const USER = '01890000-0000-7000-8000-0000000000b1';
const CONTACT = '01890000-0000-7000-8000-0000000000c1';

function setup(options: {
  addresses: readonly string[];
  status?: string;
  title?: string;
  fail?: MailerError;
  locale?: unknown;
  template?: string;
  /** T-485: PUBLIC_URL, the origin of the brand images. */
  brandOrigin?: string;
  /** T-431: the last failure read with the incident (check_error, check_kind). */
  failure?: Readonly<Record<string, unknown>>;
}) {
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM notification_channels')) return [{ id: CHANNEL, type: 'email', enabled: true, config: { addresses: options.addresses } }];
      if (sql.includes('FROM user_contacts')) return [{ id: CONTACT, type: 'email', value: 'person@example.test', verified_at: new Date(NOW - 1000) }];
      if (sql.includes('FROM users u')) return [{ locale: options.locale }];
      if (sql.includes('SELECT timezone FROM orgs')) return [{ timezone: 'Europe/Moscow' }];
      if (sql.includes('FROM environments e')) return [{ service_name: 'gateway', env_name: 'Prod' }];
      if (sql.includes('FROM message_templates')) return options.template === undefined ? [] : [{ body: options.template }];
      if (sql.includes('FROM incidents i'))
        return [
          {
            id: INCIDENT,
            number: 12,
            title: options.title ?? 'API down',
            status: options.status ?? 'triggered',
            severity: 'critical',
            env_id: ENV,
            env_name: 'Prod',
            service_name: 'API',
            started_at: new Date(NOW),
            escalation_policy_snapshot: {},
            escalation_plan_base: 0,
            escalation_level: 0,
            ...options.failure,
          },
        ];
      return undefined;
    },
  );
  const sent: MailMessage[] = [];
  const logger = memoryLogger();
  const sender = new EmailSender({
    app: fakeTenant(query),
    logger,
    messageIdDomain: 'notify.dozor.example',
    brandOrigin: options.brandOrigin ?? null,
    mailer: {
      send: (message) => {
        if (options.fail !== undefined) return Promise.reject(options.fail);
        sent.push(message);
        return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
      },
    },
  });
  return { sender, sent, statements, logger };
}

const row = (address: string, cancelOnAck = false, event: 'critical' | 'escalation_invalid' = 'critical'): TakenRow => ({
  orgId: ORG,
  id: '77',
  kind: 'notify',
  attempts: 0,
  maxAttempts: 5,
  createdAtMs: NOW,
  dueAtMs: null,
  nowMs: NOW,
  message: {
    kind: 'delivery',
    payload: {
      v: 1,
      source: 'delivery',
      parent: '70',
      key: `email:${address}`,
      channel: 'email',
      event,
      subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'channel', channelId: CHANNEL, address },
      cancelOnAck,
    },
  },
});

const signal = new AbortController().signal;

const personRow = (cancelOnAck = false): TakenRow => {
  const base = row('person@example.test', cancelOnAck);
  if (base.message.kind !== 'delivery') throw new Error('a delivery was expected');
  return { ...base, message: { kind: 'delivery', payload: { ...base.message.payload, target: { type: 'contact', userId: USER, contactId: CONTACT } } } };
};

/** A round_invalid page (no incident) to a person or to an address of a channel. */
const roundRow = (target: 'person' | 'channel'): TakenRow => {
  const base = target === 'person' ? personRow() : row('a@example.test');
  if (base.message.kind !== 'delivery') throw new Error('a delivery was expected');
  const subject = { type: 'round_invalid', checkId: INCIDENT, envId: ENV, roundAt: NOW, field: 'incident.status' } as const;
  return { ...base, message: { kind: 'delivery', payload: { ...base.message.payload, event: 'round_invalid', subject } } };
};

describe('EmailSender', () => {
  it('sends one mail to the one address of the row, with a valid subject and the Message-ID of the row', async () => {
    const t = setup({ addresses: ['a@example.test', 'b@example.test'] });
    expect(await t.sender.handle(row('b@example.test'), signal)).toEqual({ kind: 'sent' });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]?.to).toBe('b@example.test');
    expect(t.sent[0]?.messageId).toBe('<dozor-77@notify.dozor.example>');
    expect(checkSubject(t.sent[0]?.subject ?? '')).toBeNull();
    expect(t.sent[0]?.subject).toContain('#12');
  });

  it('a broken policy copy page has its built-in text and never reads a tenant template', async () => {
    const t = setup({ addresses: ['a@example.test'] });
    expect(await t.sender.handle(row('a@example.test', false, 'escalation_invalid'), signal)).toEqual({ kind: 'sent' });
    expect(t.sent[0]?.subject).toContain('Копия политики эскалации инцидента #12 повреждена');
    expect(t.statements.some((s) => s.sql.includes('message_templates'))).toBe(false);
    // the control: an ordinary event does read the template
    const control = setup({ addresses: ['a@example.test'] });
    await control.sender.handle(row('a@example.test'), signal);
    expect(control.statements.some((s) => s.sql.includes('message_templates'))).toBe(true);
  });

  it('a person gets the subject and text in their language: en is English, ru and anything else Russian', async () => {
    const english = setup({ addresses: [], locale: 'en' });
    expect(await english.sender.handle(personRow(), signal)).toEqual({ kind: 'sent' });
    expect(english.sent[0]?.subject).toBe('Critical incident #12: API down');
    expect(english.sent[0]?.text).toContain('Service: API');
    expect(english.statements.filter((s) => s.sql.includes('FROM users u'))).toHaveLength(1);
    for (const locale of ['ru', null, undefined, 'de', 5, 'EN']) {
      const t = setup({ addresses: [], locale });
      await t.sender.handle(personRow(), signal);
      expect(t.sent[0]?.subject).toBe('Критический инцидент #12: API down');
      expect(t.sent[0]?.text).toContain('Сервис: API');
    }
  });

  it('a company channel has no language: Russian, and the locale of a user is not even read', async () => {
    const t = setup({ addresses: ['a@example.test'], locale: 'en' });
    await t.sender.handle(row('a@example.test'), signal);
    expect(t.sent[0]?.subject).toBe('Критический инцидент #12: API down');
    expect(t.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
  });

  // T-326: the round branch builds its facts apart from the incident branch; both carry the language of the person
  it('a round_invalid page to a person is in their language; to an address of a channel it is Russian', async () => {
    const english = setup({ addresses: [], locale: 'en' });
    expect(await english.sender.handle(roundRow('person'), signal)).toEqual({ kind: 'sent' });
    expect(english.sent[0]?.subject).toBe('Check is not working: invalid round data: gateway');
    expect(english.sent[0]?.text).toBe('Check is not working: invalid round data: gateway\nService: gateway\nEnvironment: Prod\nStarted: 2026-12-05T12:00:00.000Z');
    const russian = setup({ addresses: [], locale: 'ru' });
    await russian.sender.handle(roundRow('person'), signal);
    expect(russian.sent[0]?.subject).toBe('Проверка не работает: неверные данные раунда: gateway');
    const channel = setup({ addresses: ['a@example.test'], locale: 'en' });
    await channel.sender.handle(roundRow('channel'), signal);
    expect(channel.sent[0]?.subject).toBe('Проверка не работает: неверные данные раунда: gateway');
    expect(channel.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
  });

  // T-326: a delivery cancelled by the acknowledgement reads nothing it does not need, the language among it
  it('the language is read after the acknowledgement check: a cancelled personal step never reads it', async () => {
    const t = setup({ addresses: [], status: 'acknowledged', locale: 'en' });
    expect(await t.sender.handle(personRow(true), signal)).toEqual({ kind: 'cancelled', reason: 'incident_acknowledged' });
    expect(t.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
    // the control: a step that goes out reads it once, after the incident
    const sent = setup({ addresses: [], locale: 'en' });
    expect(await sent.sender.handle(personRow(true), signal)).toEqual({ kind: 'sent' });
    const order = sent.statements.map((s) => s.sql);
    expect(order.filter((sql) => sql.includes('FROM users u'))).toHaveLength(1);
    expect(order.findIndex((sql) => sql.includes('FROM users u'))).toBeGreaterThan(order.findIndex((sql) => sql.includes('FROM incidents i')));
    expect(sent.sent[0]?.subject).toBe('Critical incident #12: API down');
  });

  // T-431: the last failure comes with the incident (one statement) and fills {{check.error}} of the tenant's template
  it('{{check.error}}: the denial in the language of the person, the stored error otherwise, empty without a failure; read with the incident', async () => {
    const template = '<p>{{check.title}}: {{check.error}}</p>';
    const english = setup({ addresses: [], locale: 'en', template, failure: { check_error: 'auth_failed', check_kind: 'k8s' } });
    expect(await english.sender.handle(personRow(), signal)).toEqual({ kind: 'sent' });
    expect(english.sent[0]?.html).toBe('<p>API down: access denied (401): check or renew the token</p>');
    const incidentReads = english.statements.filter((s) => s.sql.includes('FROM incidents i'));
    expect(incidentReads).toHaveLength(1);
    expect(incidentReads[0]?.sql).toContain('FROM check_results_of_org r');
    expect(english.statements.filter((s) => s.sql.includes('check_results'))).toHaveLength(1);
    // a company channel has no language: Russian words
    const channel = setup({ addresses: ['a@example.test'], template, failure: { check_error: 'forbidden', check_kind: 'postgres' } });
    await channel.sender.handle(row('a@example.test'), signal);
    expect(channel.sent[0]?.html).toBe('<p>API down: доступ запрещён: у учётной записи нет прав</p>');
    const stored = setup({ addresses: ['a@example.test'], template, failure: { check_error: 'HTTP 503 <b>', check_kind: 'http' } });
    await stored.sender.handle(row('a@example.test'), signal);
    expect(stored.sent[0]?.html).toBe('<p>API down: HTTP 503 &lt;b&gt;</p>');
    const none = setup({ addresses: ['a@example.test'], template, failure: { check_error: null, check_kind: 'http' } });
    await none.sender.handle(row('a@example.test'), signal);
    expect(none.sent[0]?.html).toBe('<p>API down: </p>');
    // the error is a text of the message only: never in the log
    expect(JSON.stringify([english.logger.lines, stored.logger.lines])).not.toMatch(/HTTP 503|auth_failed|access denied/);
  });

  it('T-485: an alert with a tenant template: the sanitised template inside the layout, values escaped, the built-in text unchanged', async () => {
    const template = '<p><b>{{check.title}}</b></p>';
    const plain = setup({ addresses: ['a@example.test'], title: HOSTILE, template });
    await plain.sender.handle(row('a@example.test'), signal);
    const t = setup({ addresses: ['a@example.test'], title: HOSTILE, template, brandOrigin: BRAND });
    expect(await t.sender.handle(row('a@example.test'), signal)).toEqual({ kind: 'sent' });
    expect(t.sent[0]?.text).toBe(plain.sent[0]?.text);
    // without a brand origin the template goes as its own HTML part, as before
    const tenant = plain.sent[0]?.html ?? '';
    expect(tenant).toContain(HOSTILE_ESCAPED);
    const html = expectBranded(t.sent[0]?.html, BRAND);
    expect(html).toContain(`\n${tenant}\n`);
    expect(html).toContain('<html lang="ru">');
    expect(html).not.toContain('<img src=x');
  });

  it('T-485: an alert without a template: the built-in text as paragraphs in the layout, in the language of the person', async () => {
    const t = setup({ addresses: [], locale: 'en', title: HOSTILE, brandOrigin: BRAND });
    expect(await t.sender.handle(personRow(), signal)).toEqual({ kind: 'sent' });
    const plain = setup({ addresses: [], locale: 'en', title: HOSTILE });
    await plain.sender.handle(personRow(), signal);
    expect(t.sent[0]?.text).toBe(plain.sent[0]?.text);
    expect(plain.sent[0]?.html).toBeUndefined();
    const html = expectBranded(t.sent[0]?.html, BRAND);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain(HOSTILE_ESCAPED);
    expect(html).not.toContain('<img src=x');
  });

  it('T-485: a tenant template too large for the layout still goes, as its own HTML part', () => {
    const texts = { subject: 's', text: 't', html: `<p>${'x'.repeat(EMAIL_BODY_LIMIT - 10)}</p>`, problems: [] };
    expect(alertHtml(texts, BRAND, 'ru')).toBe(texts.html);
    expect(alertHtml({ subject: 's', text: 't', problems: [] }, null, 'ru')).toBeUndefined();
  });

  it('an address removed from the channel meanwhile gets nothing', async () => {
    const t = setup({ addresses: ['a@example.test'] });
    expect(await t.sender.handle(row('b@example.test'), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    expect(t.sent).toEqual([]);
  });

  it('a delivery that stops on acknowledgement is cancelled once the incident is acknowledged', async () => {
    const t = setup({ addresses: ['a@example.test'], status: 'acknowledged' });
    expect(await t.sender.handle(row('a@example.test', true), signal)).toEqual({ kind: 'cancelled', reason: 'incident_acknowledged' });
    expect(t.sent).toEqual([]);
  });

  it('an empty title still gives a valid subject', async () => {
    const t = setup({ addresses: ['a@example.test'], title: '\u0000\r\n  ' });
    await t.sender.handle(row('a@example.test'), signal);
    expect(checkSubject(t.sent[0]?.subject ?? '')).toBeNull();
  });

  it('a mail result unknown is shown on the incident as a note and is not retried', async () => {
    const t = setup({ addresses: ['a@example.test'], fail: new MailerError('timeout', { outcome: 'unknown', stage: 'data' }) });
    expect(await t.sender.handle(row('a@example.test'), signal)).toEqual({ kind: 'unknown', reason: 'mail.timeout' });
    const note = t.statements.find((s) => s.sql.includes('INSERT INTO incident_events'));
    expect(note?.values[2]).toBe(INCIDENT);
    expect(JSON.parse(String(note?.values[3]))).toEqual({ kind: 'delivery_unknown', channel: 'email', outboxId: '77' });
    // T-378: its incident.event for the panel in the same statement (env and instant put in by the database)
    expect(note?.sql).toMatch(/^WITH ev AS \(INSERT INTO incident_events .*'note', NULL.* RETURNING incident_id, at\),\s+rt AS \(INSERT INTO outbox/s);
    const realtime: unknown = JSON.parse(String(note?.values[4]));
    expect(realtime).toEqual({
      v: 1,
      event: {
        type: 'incident.event',
        org_id: ORG,
        env_id: '00000000-0000-4000-8000-000000000000',
        at: '2000-01-01T00:00:00.000Z',
        data: { incident_id: INCIDENT, event_id: note?.values[1], event_type: 'note' },
      },
    });
    // the note carries keys only, never the address
    expect(JSON.stringify(note?.values)).not.toContain('a@example.test');
  });

  it('a refused recipient fails only its own row', async () => {
    const t = setup({ addresses: ['a@example.test'], fail: new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' }) });
    expect(await t.sender.handle(row('a@example.test'), signal)).toEqual({ kind: 'failed', reason: 'mail.rejected' });
    expect(t.statements.some((s) => s.sql.includes('incident_events'))).toBe(false);
  });
});

// ---- notices (T-340): swap notices, digests, shift reminders, SLO burn alerts ----

describe('EmailSender notices', () => {
  const FROM = '01890000-0000-7000-8000-0000000000b2';
  const SCHEDULE = '01890000-0000-7000-8000-0000000000e1';
  const STARTS = Date.UTC(2026, 11, 10, 9);
  const swap = oncallSwapPayload({ event: 'oncall.swap.requested', userId: USER, requestId: SCHEDULE, scheduleId: SCHEDULE, fromUserId: FROM, toUserId: USER, startsAt: STARTS, endsAt: STARTS + 86_400_000 });
  const digest = digestPayload({ date: '2026-12-09', slotAt: NOW, timezone: 'Europe/Moscow', sections: [], envs: [], moreEnvs: 0, sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: false });

  function noticeSetup(options: { locale?: string; member?: boolean; verified?: boolean; addresses?: readonly string[]; fail?: MailerError; brandOrigin?: string } = {}) {
    const { query, statements } = fakeQuery(
      () => NOW,
      (sql) => {
        if (sql.includes('FROM notification_channels')) return [{ id: CHANNEL, type: 'email', enabled: true, config: { addresses: options.addresses ?? ['ops@example.test'] } }];
        if (sql.includes('FROM user_contacts'))
          return [{ id: CONTACT, type: 'email', value: 'person@example.test', verified_at: options.verified === false ? null : new Date(NOW - 1000) }];
        if (sql.includes('SELECT u.locale, u.timezone')) return options.member === false ? [] : [{ locale: options.locale ?? 'ru', timezone: 'UTC' }];
        if (sql.includes('SELECT u.id, u.name')) return [{ id: FROM, name: 'Anna' }];
        if (sql.includes('FROM schedules')) return [{ name: 'Backend' }];
        return undefined;
      },
    );
    const sent: MailMessage[] = [];
    const sender = new EmailSender({
      app: fakeTenant(query),
      logger: memoryLogger(),
      messageIdDomain: 'notify.dozor.example',
      ...(options.brandOrigin === undefined ? {} : { brandOrigin: options.brandOrigin }),
      mailer: {
        send: (message) => {
          if (options.fail !== undefined) return Promise.reject(options.fail);
          sent.push(message);
          return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
        },
      },
    });
    return { sender, sent, statements };
  }

  const noticeRow = (notice: Notice): TakenRow => ({ orgId: ORG, id: '91', kind: 'notify', attempts: 0, maxAttempts: 5, createdAtMs: NOW, dueAtMs: null, nowMs: NOW, message: { kind: 'notice', payload: notice } });
  const toPerson = (about: Notice['about']): Notice => ({ v: 1, source: 'notice', parent: '90', key: 'k', channel: 'email', about, target: { type: 'contact', userId: USER, contactId: CONTACT } });
  const toChannel = (about: Notice['about'], address = 'ops@example.test'): Notice => ({
    v: 1,
    source: 'notice',
    parent: '90',
    key: 'k',
    channel: 'email',
    about,
    target: { type: 'channel', channelId: CHANNEL, address },
  });

  it('mails a swap notice to the verified address of the person, plain text in their language, with the Message-ID of the row', async () => {
    const { sender, sent } = noticeSetup({ locale: 'en' });
    expect(await sender.handle(noticeRow(toPerson(swap)), new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'person@example.test', subject: 'Shift swap request from Anna', messageId: '<dozor-91@notify.dozor.example>', kind: 'notification' });
    expect(sent[0]?.html).toBeUndefined();
    expect(sent[0]?.text.split('\n')[0]).toBe('Shift swap request from Anna');
    expect(checkSubject(sent[0]?.subject ?? '')).toBeNull();
  });

  it('T-485: a notice (here the digest) gets the branded HTML part of its unchanged text, without a lang (the texts carry none)', async () => {
    const plain = noticeSetup();
    await plain.sender.handle(noticeRow(toChannel(digest)), new AbortController().signal);
    const { sender, sent } = noticeSetup({ brandOrigin: BRAND });
    expect(await sender.handle(noticeRow(toChannel(digest)), new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(sent[0]?.text).toBe(plain.sent[0]?.text);
    expect(plain.sent[0]?.html).toBeUndefined();
    const html = expectBranded(sent[0]?.html, BRAND);
    expect(html).toContain('<html>\n');
    expect(html).toContain('Дайджест Dozor за 09.12.2026');
  });

  it('mails the digest to an address of the channel, in Russian', async () => {
    const { sender, sent } = noticeSetup();
    expect(await sender.handle(noticeRow(toChannel(digest)), new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([['ops@example.test', 'Дайджест Dozor за 09.12.2026']]);
  });

  it('cancels a notice whose recipient is gone: a contact unverified, a member who left, an address no longer on the channel', async () => {
    for (const [notice, options] of [
      [toPerson(swap), { verified: false }],
      [toPerson(swap), { member: false }],
      [toChannel(digest, 'old@example.test'), {}],
    ] as const) {
      const { sender, sent } = noticeSetup(options);
      expect(await sender.handle(noticeRow(notice), new AbortController().signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
      expect(sent).toEqual([]);
    }
  });

  it('a mailer error is the outcome of the mailer, and an unknown result writes no note (there is no incident)', async () => {
    const unknown = noticeSetup({ fail: new MailerError('timeout', { outcome: 'unknown', stage: 'data' }) });
    expect(await unknown.sender.handle(noticeRow(toPerson(swap)), new AbortController().signal)).toEqual({ kind: 'unknown', reason: 'mail.timeout' });
    expect(unknown.statements.some((s) => s.sql.includes('incident_events'))).toBe(false);
    const temporary = noticeSetup({ fail: new MailerError('timeout', { outcome: 'temporary', stage: 'connect' }) });
    expect(await temporary.sender.handle(noticeRow(toChannel(digest)), new AbortController().signal)).toEqual({ kind: 'retry', reason: 'mail.timeout' });
  });

  it('a notice of another channel is not an email', async () => {
    const { sender, sent } = noticeSetup();
    expect(await sender.handle(noticeRow({ ...toPerson(swap), channel: 'push' }), new AbortController().signal)).toEqual({ kind: 'failed', reason: 'not_an_email' });
    expect(sent).toEqual([]);
  });
});
