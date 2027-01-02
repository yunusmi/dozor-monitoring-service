import { notificationDedupKey } from '@dozor/core/notify';
import { checkSubject, type MailMessage, MailerError } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { expectMailLayout, HOSTILE, HOSTILE_ESCAPED } from '../core/brand.test-support.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { EMAIL_BODY_LIMIT } from '../core/params.ts';
import { type Delivery, type Notice, oncallSwapPayload } from '../core/payload.ts';
import { digestPayload } from '../digest/payload.ts';
import { alertMail, EmailSender, incidentUrl, mailAudienceOf, mailOutcome, mailThread, messageIdOf, threadRootId } from './email.ts';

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
    expect(t.sent[0]?.subject).toBe('Инцидент: API, Prod');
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
    expect(english.sent[0]?.subject).toBe('Incident: API, Prod');
    expect(english.sent[0]?.text).toContain('API is down');
    expect(english.statements.filter((s) => s.sql.includes('FROM users u'))).toHaveLength(1);
    for (const locale of ['ru', null, undefined, 'de', 5, 'EN']) {
      const t = setup({ addresses: [], locale });
      await t.sender.handle(personRow(), signal);
      expect(t.sent[0]?.subject).toBe('Инцидент: API, Prod');
      expect(t.sent[0]?.text).toContain('API не отвечает');
    }
  });

  it('a company channel has no language: Russian, and the locale of a user is not even read', async () => {
    const t = setup({ addresses: ['a@example.test'], locale: 'en' });
    await t.sender.handle(row('a@example.test'), signal);
    expect(t.sent[0]?.subject).toBe('Инцидент: API, Prod');
    expect(t.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
  });

  // T-326: the round branch builds its facts apart from the incident branch; both carry the language of the person
  it('a round_invalid page to a person is in their language; to an address of a channel it is Russian', async () => {
    const english = setup({ addresses: [], locale: 'en' });
    expect(await english.sender.handle(roundRow('person'), signal)).toEqual({ kind: 'sent' });
    expect(english.sent[0]?.subject).toBe('Check is not working: invalid round data: gateway');
    // T-557: the page of the admins in the layout of mails/: no incident, so no button; the start in the zone of the company (Moscow)
    expect(english.sent[0]?.text).toBe(
      'Needs attention\nCheck is not working: invalid round data: gateway\n\nService: gateway\nStarted: today at 15:00\nEnvironment: Prod\n\n--\nYou got this because you are an admin of this environment',
    );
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
    expect(sent.sent[0]?.subject).toBe('Incident: API, Prod');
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

  it('T-557: an alert with a tenant template: the sanitised template in the layout with the same button under it, values escaped', async () => {
    const template = '<p><b>{{check.title}}</b></p>';
    const plain = setup({ addresses: ['a@example.test'], title: HOSTILE, template });
    await plain.sender.handle(row('a@example.test'), signal);
    const t = setup({ addresses: ['a@example.test'], title: HOSTILE, template, brandOrigin: BRAND });
    expect(await t.sender.handle(row('a@example.test'), signal)).toEqual({ kind: 'sent' });
    // without PUBLIC_URL the template goes as its own HTML part, as before, and no part has a link
    const tenant = plain.sent[0]?.html ?? '';
    expect(tenant).toBe(`<p><b>${HOSTILE_ESCAPED}</b></p>`);
    expect(plain.sent[0]?.text).not.toContain('http');
    const html = expectMailLayout(t.sent[0]?.html, BRAND);
    expect(html).toContain(`\n${tenant}\n`);
    expect(html).toContain('<html lang="ru">');
    expect(html).not.toContain('<img src=x');
    // the template takes the place of the heading and the facts; the button, the note and the footer stay
    expect(html).not.toContain('<h1');
    expect(html).toContain(`<a href="${BRAND}/incidents/${INCIDENT}"`);
    expect(html).toContain('>Открыть инцидент</a>');
    expect(html).toContain('Взять инцидент можно на этой странице, в приложении или в Telegram');
    // the text part is the built-in one with the link, and the title in it is plain text
    expect(t.sent[0]?.text).toContain(`Открыть инцидент: ${BRAND}/incidents/${INCIDENT}`);
    expect(t.sent[0]?.text).toContain(`Проверка: ${HOSTILE}`);
  });

  it('T-557: an alert without a template: the layout of mails/down in the language of the person, the link in both parts', async () => {
    const t = setup({ addresses: [], locale: 'en', title: HOSTILE, brandOrigin: BRAND, failure: { check_error: 'HTTP 503 <b>', check_kind: 'http' } });
    expect(await t.sender.handle(personRow(), signal)).toEqual({ kind: 'sent' });
    const html = expectMailLayout(t.sent[0]?.html, BRAND);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<title>Incident: API, Prod</title>');
    expect(html).toContain('>Outage</span>');
    expect(html).toContain('>API is down</h1>');
    expect(html).toContain('>HTTP 503 &lt;b&gt;</p>');
    expect(html).toContain(HOSTILE_ESCAPED);
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>');
    expect(html).toContain(`<a href="${BRAND}/incidents/${INCIDENT}" style="display:inline-block;padding:13px 22px;`);
    expect(html).toContain(`<a href="${BRAND}/profile"`);
    // no "Take it" in a mail (owner decision: mail filters open links on their own)
    expect(html).not.toMatch(/\/ack|Take it|Беру/);
    expect(t.sent[0]?.text).toBe(
      [
        'Outage\nAPI is down',
        'HTTP 503 <b>',
        `Started: today at 15:00\nEnvironment: Prod\nCheck: ${HOSTILE}`,
        `Open the incident: ${BRAND}/incidents/${INCIDENT}`,
        'You can take the incident on that page, in the app or in Telegram',
        `--\nYou got this because you are on call now\nEmail settings: ${BRAND}/profile`,
      ].join('\n\n'),
    );
  });

  it('T-557: the times are in the zone of the person; an address of a channel and a person without a known zone read the zone of the company', async () => {
    const zoned = (timezone: unknown) =>
      fakeQuery(
        () => NOW,
        (sql) => {
          if (sql.includes('FROM user_contacts')) return [{ id: CONTACT, type: 'email', value: 'person@example.test', verified_at: new Date(NOW - 1000) }];
          if (sql.includes('FROM users u')) return [{ locale: 'en', timezone }];
          if (sql.includes('SELECT timezone FROM orgs')) return [{ timezone: 'Europe/Moscow' }];
          if (sql.includes('FROM message_templates')) return [];
          if (sql.includes('FROM incidents i'))
            return [{ id: INCIDENT, number: 12, title: 'API down', status: 'triggered', severity: 'critical', env_id: ENV, env_name: 'Prod', service_name: 'API', started_at: new Date(NOW - 60_000) }];
          return undefined;
        },
      );
    const sendWith = async (timezone: unknown): Promise<string> => {
      const { query } = zoned(timezone);
      const sent: MailMessage[] = [];
      const sender = new EmailSender({
        app: fakeTenant(query),
        logger: memoryLogger(),
        messageIdDomain: 'notify.dozor.example',
        mailer: { send: (m) => (sent.push(m), Promise.resolve({ status: 'sent', messageId: '', kind: 'notification' })) },
      });
      await sender.handle(personRow(), signal);
      return sent[0]?.text ?? '';
    };
    expect(await sendWith('Asia/Tokyo')).toContain('Started: today at 20:59');
    expect(await sendWith('Mars/Olympus')).toContain('Started: today at 14:59');
    expect(await sendWith(null)).toContain('Started: today at 14:59');
  });

  it('T-557: a reason and the cause the engine grouped it under; escalation and recovery have their own words', () => {
    const texts = { subject: 's', text: 't', problems: [] };
    const facts = { event: 'critical', incidentNumber: 12, title: 'payments-api · http', severity: 'critical', envName: 'production', serviceName: 'payments-api', startedAtMs: NOW, timeZone: 'UTC', locale: 'ru', checkError: 'Приходит 503 вместо 200', checkKind: 'http' } as const;
    const mail = { audience: 'on_call', incidentId: INCIDENT, nowMs: NOW + 5 * 60_000, resolvedAtMs: null, likelyCause: 'postgres-main', handledBy: null, alsoAffected: 0, timeZone: 'UTC', person: true } as const;
    const down = alertMail(texts, facts, mail, BRAND);
    // texts.subject is the built-in subject of render.ts; a company template changes only the body
    const custom = alertMail({ ...texts, subject: 'Критический инцидент #12: payments-api', html: '<p>Custom</p>' }, facts, mail, BRAND);
    expect(custom.subject).toBe('Инцидент: payments-api, production');
    expect(custom.html).toContain('<title>Инцидент: payments-api, production</title>');
    expect(custom.html).toContain('<p>Custom</p>');
    expect(down.subject).toBe('Инцидент: payments-api, production');
    expect(down.text).toContain('Приходит 503 вместо 200. Похоже, из-за postgres-main');
    expect(down.html).toContain('Приходит 503 вместо 200, с 12:00');
    // without a cause the engine knows: no "Похоже" at all
    expect(alertMail(texts, facts, { ...mail, likelyCause: null }, BRAND).text).not.toContain('Похоже');
    const esc = alertMail(texts, { ...facts, event: 'escalation' }, { ...mail, audience: 'escalation' }, BRAND);
    expect(esc.subject).toBe('Инцидент: payments-api, production');
    expect(esc.text).toContain('Вы получили письмо, потому что вы следующий в очереди');
    const up = alertMail(texts, { ...facts, event: 'recovery' }, { ...mail, audience: 'recovery', resolvedAtMs: NOW + 14 * 60_000, handledBy: 'Аня Ковалёва', alsoAffected: 2 }, BRAND);
    expect(up.subject).toBe('Инцидент: payments-api, production');
    expect(up.text).toContain('Не отвечал 14 минут, с 12:00 до 12:14');
    expect(up.text).toContain('Кто чинил: Аня Ковалёва\nЗатронуло: ещё 2 сервиса');
    expect(up.text).toContain(`Посмотреть, что было: ${BRAND}/incidents/${INCIDENT}`);
    // an address of a company channel: why it came, and no personal settings
    const channel = alertMail(texts, facts, { ...mail, audience: 'channel', person: false }, BRAND);
    expect(channel.text).toContain('Письмо пришло, потому что этот адрес получает алерты компании');
    expect(channel.text).not.toContain('/profile');
  });

  it('T-557: without PUBLIC_URL there is no button, no link and no layout; a tenant template too large for the layout goes as it is', () => {
    const facts = { event: 'critical', incidentNumber: 12, title: 'API down', severity: 'critical', envName: 'Prod', serviceName: 'API', startedAtMs: NOW, timeZone: 'UTC' } as const;
    const mail = { audience: 'on_call', incidentId: INCIDENT, nowMs: NOW, resolvedAtMs: null, likelyCause: null, handledBy: null, alsoAffected: 0, timeZone: 'UTC', person: true } as const;
    for (const origin of [null, undefined, '', 'http://app.dozor.example', 'https://app.dozor.example/path']) {
      const plain = alertMail({ subject: 's', text: 't', problems: [] }, facts, mail, origin);
      expect(plain.html).toBeUndefined();
      expect(plain.text).not.toMatch(/https?:|Открыть инцидент|Настроить письма/);
      expect(plain.text).toContain('API не отвечает');
      expect(incidentUrl(origin, INCIDENT)).toBeNull();
    }
    const big = { subject: 's', text: 't', html: `<p>${'x'.repeat(EMAIL_BODY_LIMIT - 10)}</p>`, problems: [] };
    expect(alertMail(big, facts, mail, BRAND).html).toBe(big.html);
    expect(alertMail(big, facts, mail, BRAND).text).toContain(`${BRAND}/incidents/${INCIDENT}`);
  });

  it('T-557: why the mail came follows the target and the audience', () => {
    const channel = row('a@example.test');
    const person = personRow();
    if (channel.message.kind !== 'delivery' || person.message.kind !== 'delivery') throw new Error('a delivery was expected');
    expect(mailAudienceOf(channel.message.payload)).toBe('channel');
    expect(mailAudienceOf(person.message.payload)).toBe('on_call');
    const withAudience = (audience: 'escalation' | 'recovery' | 'admins') => {
      if (person.message.kind !== 'delivery') throw new Error('a delivery was expected');
      const payload = person.message.payload;
      if (payload.subject.type !== 'incident') throw new Error('an incident was expected');
      return mailAudienceOf({ ...payload, subject: { ...payload.subject, audience } });
    };
    expect(withAudience('escalation')).toBe('escalation');
    expect(withAudience('recovery')).toBe('recovery');
    expect(withAudience('admins')).toBe('admins');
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

// ---- T-564: the recovery mail in the thread of the outage mail (MESSAGES.md line 21) ----

describe('mail threads', () => {
  const DOMAIN = 'notify.dozor.example';
  type Audience = 'step0' | 'repeat' | 'escalation' | 'incident' | 'recovery';
  /** The key the fan-out writes (core notificationDedupKey, as notifier/core/audience.ts builds it). */
  const keyOf = (event: 'warning' | 'critical' | 'escalation' | 'recovery', recipient: string, ruleStep = 0, step = 0, repeat = 0) =>
    notificationDedupKey({ orgId: ORG, subjectId: `${INCIDENT}#70`, event, recipient, deviceId: null, step, ruleStep, repeat });

  const threadRow = (options: {
    event: 'warning' | 'critical' | 'escalation' | 'recovery';
    address?: string;
    person?: boolean;
    audience?: Audience;
    severity?: 'warning' | 'critical';
    ruleStep?: number;
    id?: string;
    key?: string;
  }): TakenRow => {
    const address = options.address ?? 'a@example.test';
    const recipient = options.person === true ? `user:${USER}:${CONTACT}` : CHANNEL;
    const audience = options.audience ?? (options.event === 'recovery' ? 'recovery' : options.event === 'escalation' ? 'escalation' : 'step0');
    const payload: Delivery = {
      v: 1,
      source: 'delivery',
      parent: '70',
      key: options.key ?? keyOf(options.event, recipient, options.ruleStep ?? 0),
      channel: 'email',
      event: options.event,
      subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: options.severity ?? 'critical', reason: 'opened', audience },
      target: options.person === true ? { type: 'contact', userId: USER, contactId: CONTACT } : { type: 'channel', channelId: CHANNEL, address },
      cancelOnAck: false,
    };
    return { orgId: ORG, id: options.id ?? '77', kind: 'notify', attempts: 0, maxAttempts: 5, createdAtMs: NOW, dueAtMs: null, nowMs: NOW, message: { kind: 'delivery', payload } };
  };
  const deliveryOf = (taken: TakenRow): Delivery => {
    if (taken.message.kind !== 'delivery') throw new Error('a delivery was expected');
    return taken.message.payload;
  };
  const SAFE_ID = /^<[A-Za-z0-9][A-Za-z0-9._+-]{0,127}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,120}[A-Za-z0-9])?>$/;

  it('the outage mail gets a stable id per incident and mailbox; the recovery mail follows it up', async () => {
    const t = setup({ addresses: ['a@example.test', 'b@example.test'] });
    expect(await t.sender.handle(threadRow({ event: 'critical', id: '77' }), signal)).toEqual({ kind: 'sent' });
    expect(await t.sender.handle(threadRow({ event: 'critical', id: '78' }), signal)).toEqual({ kind: 'sent' });
    expect(await t.sender.handle(threadRow({ event: 'recovery', id: '79' }), signal)).toEqual({ kind: 'sent' });
    const [down, again, up] = t.sent;
    const root = threadRootId(INCIDENT, 'critical', 'a@example.test', DOMAIN);
    expect(root).toMatch(new RegExp(`^<dozor-${INCIDENT}\\.critical\\.[0-9a-f]{22}@notify\\.dozor\\.example>$`));
    // the same id for every attempt and every other row of the same first page (a retry after unknown is recognisable)
    expect(down?.messageId).toBe(root);
    expect(again?.messageId).toBe(root);
    expect(down).not.toHaveProperty('inReplyTo');
    expect(down).not.toHaveProperty('references');
    // the recovery keeps the id of its row and points at the outage mail
    expect(up?.messageId).toBe('<dozor-79@notify.dozor.example>');
    expect(up?.inReplyTo).toBe(root);
    expect(up?.references).toEqual([threadRootId(INCIDENT, 'warning', 'a@example.test', DOMAIN), root]);
  });

  it('the id is per incident, per outage event and per mailbox (case of the address aside); it never shows the address', () => {
    const root = threadRootId(INCIDENT, 'critical', 'a@example.test', DOMAIN);
    expect(threadRootId(INCIDENT, 'critical', 'A@Example.TEST', DOMAIN)).toBe(root);
    expect(threadRootId(INCIDENT, 'critical', 'b@example.test', DOMAIN)).not.toBe(root);
    expect(threadRootId(INCIDENT, 'warning', 'a@example.test', DOMAIN)).not.toBe(root);
    expect(threadRootId(ENV, 'critical', 'a@example.test', DOMAIN)).not.toBe(root);
    expect(root).not.toContain('example.test');
    // the longest domain EmailSender takes still gives an id the mailer accepts (200 characters, 128 before the @)
    const longest = `${'a'.repeat(61)}.${'b'.repeat(60)}`;
    expect(() => new EmailSender({ app: fakeTenant(fakeQuery(() => NOW, () => undefined).query), logger: memoryLogger(), messageIdDomain: longest, mailer: { send: () => Promise.reject(new Error('unused')) } })).not.toThrow();
    const id = threadRootId(INCIDENT, 'critical', 'a@example.test', longest);
    expect(id.length).toBeLessThanOrEqual(200);
    expect(id).toMatch(SAFE_ID);
  });

  it('a person and an address of a channel each get the thread of their own mailbox', async () => {
    const t = setup({ addresses: ['ops@example.test'] });
    await t.sender.handle(threadRow({ event: 'critical', person: true }), signal);
    await t.sender.handle(threadRow({ event: 'recovery', person: true }), signal);
    await t.sender.handle(threadRow({ event: 'critical', address: 'ops@example.test' }), signal);
    await t.sender.handle(threadRow({ event: 'recovery', address: 'ops@example.test' }), signal);
    const person = threadRootId(INCIDENT, 'critical', 'person@example.test', DOMAIN);
    const channel = threadRootId(INCIDENT, 'critical', 'ops@example.test', DOMAIN);
    expect(t.sent.map((m) => [m.to, m.messageId, m.inReplyTo])).toEqual([
      ['person@example.test', person, undefined],
      ['person@example.test', '<dozor-77@notify.dozor.example>', person],
      ['ops@example.test', channel, undefined],
      ['ops@example.test', '<dozor-77@notify.dozor.example>', channel],
    ]);
  });

  it('a warning incident: the warning mail opens the thread and the recovery answers it', () => {
    const down = mailThread(deliveryOf(threadRow({ event: 'warning', severity: 'warning' })), 'a@example.test', '77', DOMAIN);
    const up = mailThread(deliveryOf(threadRow({ event: 'recovery', severity: 'warning' })), 'a@example.test', '78', DOMAIN);
    const warning = threadRootId(INCIDENT, 'warning', 'a@example.test', DOMAIN);
    expect(down).toEqual({ messageId: warning });
    expect(up).toEqual({ messageId: '<dozor-78@notify.dozor.example>', inReplyTo: warning, references: [threadRootId(INCIDENT, 'critical', 'a@example.test', DOMAIN), warning] });
  });

  it('only the first page opens the thread: a repeat, a later step of a personal rule, an escalation and an unknown key keep the id of their row', () => {
    const own = { messageId: '<dozor-77@notify.dozor.example>' };
    const thread = (taken: TakenRow) => mailThread(deliveryOf(taken), 'a@example.test', '77', DOMAIN);
    expect(thread(threadRow({ event: 'critical', audience: 'repeat' }))).toEqual(own);
    expect(thread(threadRow({ event: 'critical', audience: 'incident' }))).toEqual(own);
    expect(thread(threadRow({ event: 'critical', person: true, ruleStep: 1 }))).toEqual(own);
    expect(thread(threadRow({ event: 'escalation' }))).toEqual(own);
    expect(thread(threadRow({ event: 'critical', key: keyOf('critical', CHANNEL, 0, 1) }))).toEqual(own);
    expect(thread(threadRow({ event: 'critical', key: keyOf('critical', CHANNEL, 0, 0, 2) }))).toEqual(own);
    expect(thread(threadRow({ event: 'critical', key: 'email:a@example.test|1:0|1:0|1:0' }))).toEqual(own);
    // the control: the first page of the same incident does open it
    expect(thread(threadRow({ event: 'critical' }))).toEqual({ messageId: threadRootId(INCIDENT, 'critical', 'a@example.test', DOMAIN) });
  });

  it('a page about no incident (round_invalid) and the broken policy page are not threaded', async () => {
    const t = setup({ addresses: ['a@example.test'] });
    await t.sender.handle(roundRow('channel'), signal);
    await t.sender.handle(row('a@example.test', false, 'escalation_invalid'), signal);
    for (const mail of t.sent) {
      expect(mail.messageId).toBe('<dozor-77@notify.dozor.example>');
      expect(mail).not.toHaveProperty('inReplyTo');
      expect(mail).not.toHaveProperty('references');
    }
  });

  it('a tenant template keeps its body; only the headers of the thread are added', async () => {
    const template = '<p><b>{{check.title}}</b></p>';
    const t = setup({ addresses: ['a@example.test'], title: HOSTILE, template });
    await t.sender.handle(threadRow({ event: 'recovery' }), signal);
    const plain = setup({ addresses: ['a@example.test'], title: HOSTILE, template });
    await plain.sender.handle(row('a@example.test'), signal);
    expect(t.sent[0]?.html).toBe(`<p><b>${HOSTILE_ESCAPED}</b></p>`);
    expect(t.sent[0]?.html).toBe(plain.sent[0]?.html);
    expect(t.sent[0]?.inReplyTo).toBe(threadRootId(INCIDENT, 'critical', 'a@example.test', DOMAIN));
  });

  it('every id of the thread is one safe Message-ID: no CR, LF, space or address, whatever the address looks like', () => {
    for (const address of ['leak@example.test', 'Leak.B+tag@Example.Test', "o'leak@example.test"]) {
      const up = mailThread(deliveryOf(threadRow({ event: 'recovery', address })), address, '79', DOMAIN);
      for (const id of [up.messageId, up.inReplyTo, ...(up.references ?? [])]) {
        expect(id).toMatch(SAFE_ID);
        expect(id).not.toMatch(/[\r\n\s]/);
        expect(id?.toLowerCase()).not.toMatch(/leak|example\.test/);
      }
    }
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
    // T-564: a notice is about no incident: no thread headers
    expect(sent[0]).not.toHaveProperty('inReplyTo');
    expect(sent[0]).not.toHaveProperty('references');
    expect(sent[0]?.html).toBeUndefined();
    expect(sent[0]?.text.split('\n')[0]).toBe('Shift swap request from Anna');
    expect(checkSubject(sent[0]?.subject ?? '')).toBeNull();
  });

  it('T-557: a notice (here the digest) in the layout of mails/, with the button to the overview in both parts', async () => {
    const plain = noticeSetup();
    await plain.sender.handle(noticeRow(toChannel(digest)), new AbortController().signal);
    const { sender, sent } = noticeSetup({ brandOrigin: BRAND });
    expect(await sender.handle(noticeRow(toChannel(digest)), new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(sent[0]?.text).toBe(`${plain.sent[0]?.text ?? ''}\n\nОткрыть обзор: ${BRAND}/`);
    expect(plain.sent[0]?.html).toBeUndefined();
    const html = expectMailLayout(sent[0]?.html, BRAND);
    expect(html).toContain('<html lang="ru">');
    expect(html).toContain('>Дайджест Dozor за 09.12.2026</h1>');
    expect(html).toContain(`<a href="${BRAND}/" style="display:inline-block;`);
    // an address of a company channel: why it came, no personal settings
    expect(html).toContain('Письмо пришло, потому что этот адрес получает письма компании');
    expect(html).not.toContain('/profile');
  });

  it('T-557: a swap notice to a person: the facts of the swap, the button to on-call and the settings link, in their language', async () => {
    const { sender, sent } = noticeSetup({ locale: 'en', brandOrigin: BRAND });
    expect(await sender.handle(noticeRow(toPerson(swap)), new AbortController().signal)).toEqual({ kind: 'sent' });
    const html = expectMailLayout(sent[0]?.html, BRAND);
    expect(html).toContain('>Shift swap request from Anna</h1>');
    expect(html).toContain('>Schedule</td>');
    expect(html).toContain('>Backend</td>');
    expect(html).toContain(`<a href="${BRAND}/oncall" style="display:inline-block;`);
    expect(html).toContain(`<a href="${BRAND}/profile"`);
    expect(sent[0]?.text).toContain(`Open on-call: ${BRAND}/oncall`);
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
