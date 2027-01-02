// Unit tests of the status page mail (T-271): payloads, texts, links, the mail sender and the fan-out against a fake database.
import { randomBytes } from 'node:crypto';
import { MailerError } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import type { TakenStatusRow } from '../core/consumer.ts';
import { HOSTILE, HOSTILE_ESCAPED } from '../core/brand.test-support.ts';
import { fakeQuery, fakeSystem, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { CHILDREN_SQL } from './children.ts';
import { StatusFanout } from './fanout.ts';
import { KEEP_UNSUBSCRIBE_HASH, publicOrigin, readLinkKeys, UNSUBSCRIBE_HASHES, unsubscribeLink, unsubscribeUrl } from './links.ts';
import { StatusMailSender } from './mail.ts';
import { maintenanceGroup, readStatusMessage, type StatusDelivery, type StatusMessage, type StatusSubject } from './payload.ts';
import { formatInstant, maintenanceTexts, updateTexts } from './render.ts';
import { MaintenanceSweep } from './sweep.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const PAGE = '01890000-0000-7000-8000-000000000002';
const SUB = '01890000-0000-7000-8000-000000000003';
const UPDATE = '01890000-0000-7000-8000-000000000004';
const WINDOW = '01890000-0000-7000-8000-000000000005';
const KEYS = [randomBytes(32)];
const LINKS = { keys: KEYS, publicUrl: 'https://status.example.test' };

/** A raw child payload for the reader: the subject is anything, so bad shapes can be fed in. */
const child = (subject: unknown = { type: 'update', updateId: UPDATE }) => ({ v: 1, source: 'delivery', parent: '17', pageId: PAGE, subscriberId: SUB, subject });
/** A typed child payload for the handlers. */
const delivery = (subject: StatusSubject = { type: 'update', updateId: UPDATE }, parent = '17'): StatusDelivery => ({ v: 1, source: 'delivery', parent, pageId: PAGE, subscriberId: SUB, subject });

function taken(message: StatusMessage): TakenStatusRow {
  return { orgId: ORG, id: '42', kind: 'status_email', message, attempts: 0, maxAttempts: 5, createdAtMs: NOW - 1000, dueAtMs: null, nowMs: NOW };
}

describe('payloads', () => {
  it('reads the two shapes and refuses anything else (strict, ids only)', () => {
    expect(readStatusMessage({ v: 1, source: 'status_update', pageId: PAGE, updateId: UPDATE })?.kind).toBe('status_update');
    expect(readStatusMessage(child())?.kind).toBe('status_delivery');
    const maintenance = child({ type: 'maintenance', maintenanceId: WINDOW, startsAt: NOW });
    expect(readStatusMessage({ ...maintenance, parent: maintenanceGroup(WINDOW, NOW) })?.kind).toBe('status_delivery');
    // The typed fixtures of the handler tests below are valid payloads too.
    expect(readStatusMessage(delivery())).toEqual({ kind: 'status_delivery', payload: delivery() });
    const later = { type: 'maintenance' as const, maintenanceId: WINDOW, startsAt: NOW + 3_600_000 };
    expect(readStatusMessage(delivery(later, maintenanceGroup(WINDOW, later.startsAt)))?.kind).toBe('status_delivery');
    for (const bad of [
      null,
      'x',
      { ...child(), to: 'a@example.test' },
      { ...child(), parent: 'maintenance:x:1' },
      { ...child(), parent: '0' },
      { ...child(), subscriberId: 'not-a-uuid' },
      child({ type: 'maintenance', maintenanceId: WINDOW, startsAt: Number.NaN }),
      child({ type: 'maintenance', maintenanceId: WINDOW, startsAt: 5 }),
      { v: 2, source: 'status_update', pageId: PAGE, updateId: UPDATE },
      { v: 1, source: 'incident' },
    ]) {
      expect(readStatusMessage(bad)).toBeNull();
    }
  });
});

describe('links', () => {
  it('makes the lasting unsubscribe token of the API layout (v2): the same for every mail under one key; refuses bad ids and keys', () => {
    const { token, hash } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    expect(token).toMatch(/^v2\.[A-Za-z0-9_-]{66}\.[A-Za-z0-9_-]{43}$/);
    expect(token.length).toBeLessThanOrEqual(300);
    const payload = Buffer.from(token.split('.')[1] ?? '', 'base64url');
    expect(payload[0]).toBe(2);
    // company, page and subscriber, in this order: the API finds the page by them, never by the slug
    expect(payload.subarray(1, 17).toString('hex')).toBe(ORG.replaceAll('-', ''));
    expect(payload.subarray(17, 33).toString('hex')).toBe(PAGE.replaceAll('-', ''));
    expect(payload.subarray(33, 49).toString('hex')).toBe(SUB.replaceAll('-', ''));
    expect(hash).toHaveLength(32);
    expect(unsubscribeLink(KEYS, ORG, PAGE, SUB)).toEqual({ token, hash });
    // only the first key makes links; another first key, another subscriber: another token and hash
    expect(unsubscribeLink([...KEYS, randomBytes(32)], ORG, PAGE, SUB).token).toBe(token);
    expect(unsubscribeLink([randomBytes(32), ...KEYS], ORG, PAGE, SUB).token).not.toBe(token);
    expect(unsubscribeLink(KEYS, ORG, PAGE, UPDATE).hash.equals(hash)).toBe(false);
    expect(() => unsubscribeLink(KEYS, 'x', PAGE, SUB)).toThrow(TypeError);
    expect(() => unsubscribeLink(KEYS, ORG, PAGE.replace('0189', '018A'), SUB)).toThrow(TypeError);
    expect(() => unsubscribeLink([], ORG, PAGE, SUB)).toThrow(TypeError);
    expect(unsubscribeUrl('https://s.example', 'a b', token)).toBe(`https://s.example/a%20b/subscription?unsubscribe=${token}`);
    const short = randomBytes(8).toString('base64');
    expect(() => readLinkKeys(short)).toThrow(/STATUS_LINK_KEYS/);
    expect(() => readLinkKeys(short)).not.toThrow(new RegExp(short.replace(/[+/=]/g, '.')));
    expect(readLinkKeys(' ')).toBeNull();
    expect(publicOrigin('https://status.example/x')).toBe('https://status.example');
    expect(publicOrigin('http://status.example')).toBeNull();
    expect(publicOrigin('http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321');
    expect(publicOrigin('not a url')).toBeNull();
  });

  it('STATUS_LINK_KEYS by the rules of the API (T-435): canonical base64, at least 32 random bytes; the position, never a value', () => {
    const text = randomBytes(32).toString('base64');
    expect(readLinkKeys(` ${text} , ${randomBytes(40).toString('base64')}`)).toHaveLength(2);
    expect(() => readLinkKeys(`${text.slice(0, 10)}!${text.slice(10)}`)).toThrow(/^STATUS_LINK_KEYS: key 1 is not canonical base64$/);
    expect(() => readLinkKeys(text.replace(/=+$/, ''))).toThrow(/key 1 is not canonical/);
    expect(() => readLinkKeys(`${text},,${text}`)).toThrow(/key 2 is not canonical/);
    expect(() => readLinkKeys(`${text},${randomBytes(31).toString('base64')}`)).toThrow(/key 2 is shorter than 32 bytes/);
    expect(() => readLinkKeys(`${text},${Buffer.alloc(32, 7).toString('base64')}`)).toThrow(/key 2 is not random/);
    expect(() => readLinkKeys(Buffer.from('correct horse battery staple 2026!').toString('base64'))).toThrow(/key 1 is not random/);
    expect(() => readLinkKeys(Array.from({ length: 5 }, () => text).join(','))).toThrow(/at most 4 keys/);
    expect(() => readLinkKeys(`${text.slice(0, 20)}*${text.slice(20)}`)).not.toThrow(new RegExp(text.slice(0, 20).replace(/[+/=]/g, '.')));
  });
});

describe('texts', () => {
  const page = { name: 'Acme\r\nBcc: x@y', url: 'https://s/acme', unsubscribeUrl: 'https://s/acme/subscription?unsubscribe=t', timeZone: 'Europe/Berlin' };

  it('an update: one-line subject, Russian first, the unsubscribe link, control characters gone', () => {
    const t = updateTexts(page, { state: 'identified', message: 'Нашли\u0000 причину\r\nчиним‮', atMs: NOW });
    expect(t.subject).toBe('Обновление статуса «Acme Bcc: x@y»: Причина найдена');
    expect(t.text).toContain('https://s/acme/subscription?unsubscribe=t');
    expect(t.text.indexOf('Состояние')).toBeLessThan(t.text.indexOf('State: Identified'));
    expect(t.text).toContain('Нашли причину\nчиним');
    expect(t.text).not.toMatch(/[\u0000\r‮]/);
    expect(t.text).toContain('2026-12-05 13:00 (Europe/Berlin, UTC+01:00)');
  });

  it('maintenance: title, start and end, unsubscribe link; an unknown zone is UTC', () => {
    const t = maintenanceTexts({ ...page, timeZone: 'Mars/Base' }, { title: 'DB upgrade', message: '', startsAtMs: NOW, endsAtMs: NOW + 3_600_000 });
    expect(t.subject).toBe('Плановые работы «Acme Bcc: x@y»: DB upgrade');
    expect(t.text).toContain('Начало: 2026-12-05 12:00 (UTC, UTC+00:00)');
    expect(t.text).toContain('Окончание: 2026-12-05 13:00 (UTC, UTC+00:00)');
    expect(t.text).toContain('Unsubscribe: https://s/acme/subscription?unsubscribe=t');
    expect(formatInstant(NOW, 'America/New_York')).toBe('2026-12-05 07:00 (America/New_York, UTC-05:00)');
  });
});

/** A fake company: the rows the sender reads. */
function senderFor(
  rows: { subscriber?: Record<string, unknown>; page?: Record<string, unknown>; update?: Record<string, unknown>; window?: Record<string, unknown> },
  send: () => Promise<unknown> = () => Promise.resolve(),
  brandOrigin: string | null = null,
) {
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM subscribers')) return rows.subscriber === undefined ? [] : [rows.subscriber];
      if (sql.includes('FROM status_pages')) return rows.page === undefined ? [] : [rows.page];
      if (sql.includes('FROM status_updates')) return rows.update === undefined ? [] : [rows.update];
      if (sql.includes('FROM maintenance_windows')) return rows.window === undefined ? [] : [rows.window];
      if (sql.includes('timezone')) return [{ timezone: 'UTC' }];
      return undefined;
    },
  );
  const sent: { to: string; subject: string; text: string; html?: string; messageId: string }[] = [];
  const sender = new StatusMailSender({
    app: fakeTenant(query),
    logger: memoryLogger(),
    links: LINKS,
    messageIdDomain: 'notify.example.test',
    brandOrigin,
    mailer: {
      send: async (message) => {
        sent.push(message);
        await send();
        return { status: 'sent', messageId: message.messageId ?? '', kind: 'notification' };
      },
    },
  });
  return { sender, sent, statements };
}

const active = { value: 'reader@example.test', type: 'email', confirmed_at: new Date(NOW - 86_400_000), unsubscribed_at: null };
const page = { name: 'Acme', slug: 'acme', options: {} };
const update = { state: 'resolved', message: 'All good', at: new Date(NOW - 60_000) };
const signal = new AbortController().signal;

describe('the mail to one subscriber', () => {
  it('a confirmed subscriber gets the update with a working unsubscribe link and a stable Message-ID', async () => {
    const { sender, sent } = senderFor({ subscriber: active, page, update });
    expect(await sender.handle(taken({ kind: 'status_delivery', payload: delivery() }), signal)).toEqual({ kind: 'sent' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('reader@example.test');
    expect(sent[0]?.messageId).toBe('<dozor-42@notify.example.test>');
    const { token } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    expect(sent[0]?.text).toContain(`https://status.example.test/acme/subscription?unsubscribe=${token}`);
  });

  it('T-557: the HTML part in the layout of mails/status: as the company, no image, the customer text escaped, the text unchanged', async () => {
    const brand = 'https://app.dozor.example';
    const hostile = { ...update, message: `Чиним ${HOSTILE}` };
    const { sender, sent } = senderFor({ subscriber: active, page: { ...page, name: HOSTILE }, update: hostile }, undefined, brand);
    expect(await sender.handle(taken({ kind: 'status_delivery', payload: delivery() }), signal)).toEqual({ kind: 'sent' });
    const { token } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    const unsubscribe = `https://status.example.test/acme/subscription?unsubscribe=${token}`;
    const facts = { name: HOSTILE, url: 'https://status.example.test/acme', unsubscribeUrl: unsubscribe, timeZone: 'UTC' };
    expect(sent[0]?.text).toBe(updateTexts(facts, { state: 'resolved', message: hostile.message, atMs: NOW - 60_000 }).text);
    const html = sent[0]?.html ?? '';
    expect(html).toContain('<html lang="ru">');
    // the company writes: its name on top instead of the Dozor mark, so there is no image at all; "Работает на Dozor" at the bottom
    expect(html).not.toMatch(/<img |data:|cid:/);
    expect(html).toContain(`<span style="font-size:17px;font-weight:600;color:#24262c;">${HOSTILE_ESCAPED}</span>`);
    expect(html).toContain('Работает на Dozor');
    expect(html).toContain('>Решено</span>');
    expect(html).toContain(`Чиним ${HOSTILE_ESCAPED}`);
    expect(html).not.toContain('<img src=x');
    // the button to the page and the unsubscribe link, both on the status host
    expect(html).toContain('<a href="https://status.example.test/acme" style="display:inline-block;');
    expect(html).toContain(`<a href="${unsubscribe}"`);
    expect(html).toContain('max-width:600px');
    // without PUBLIC_URL: plain text only, as before
    const plain = senderFor({ subscriber: active, page, update });
    await plain.sender.handle(taken({ kind: 'status_delivery', payload: delivery() }), signal);
    expect(plain.sent[0]?.html).toBeUndefined();
  });

  it('stores the hash of the link before the mail leaves (T-270), for this subscriber only, never the token', async () => {
    const kept = <S extends { sql: string }>(statements: readonly S[]): S[] => statements.filter((s) => /unsubscribe_links/.test(s.sql));
    const storedAtSend: number[] = [];
    const run = senderFor({ subscriber: active, page, update }, () => {
      storedAtSend.push(kept(run.statements).length);
      return Promise.resolve();
    });
    expect(await run.sender.handle(taken({ kind: 'status_delivery', payload: delivery() }), signal)).toEqual({ kind: 'sent' });
    const { token, hash } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    // the hash of this subscriber's link written (and the older ones pruned), done when the mail was handed to the mailer
    expect(storedAtSend).toEqual([2]);
    const [insert, prune] = kept(run.statements);
    expect(insert?.sql).toBe(KEEP_UNSUBSCRIBE_HASH[0]);
    expect(insert?.values).toEqual([ORG, SUB, hash]);
    expect(prune?.sql).toBe(KEEP_UNSUBSCRIBE_HASH[1]);
    expect(prune?.values).toEqual([ORG, SUB, hash, UNSUBSCRIBE_HASHES]);
    // the token itself is never written
    const secret = token.split('.')[2] ?? '';
    expect(secret).toHaveLength(43);
    expect(JSON.stringify(run.statements)).not.toContain(secret);
  });

  it('nothing is stored for a subscriber who gets no mail', async () => {
    const { sender, statements } = senderFor({ subscriber: { ...active, unsubscribed_at: new Date(NOW - 1) }, page, update });
    expect(await sender.handle(taken({ kind: 'status_delivery', payload: delivery() }), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    expect(statements.some((s) => /unsubscribe_links/.test(s.sql))).toBe(false);
  });

  it('unconfirmed, stopped, gone, of no channel, page off: nothing is sent, one reason, no address in it', async () => {
    const message: StatusMessage = { kind: 'status_delivery', payload: delivery() };
    for (const subscriber of [
      { ...active, confirmed_at: null },
      { ...active, unsubscribed_at: new Date(NOW - 1) },
      { ...active, type: 'rss' },
      { ...active, type: 'pager' },
      undefined,
    ]) {
      const { sender, sent } = senderFor({ ...(subscriber === undefined ? {} : { subscriber }), page, update });
      expect(await sender.handle(taken(message), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
      expect(sent).toHaveLength(0);
    }
    const off = senderFor({ subscriber: active, page: { ...page, options: { subscriptions: false } }, update });
    expect(await off.sender.handle(taken(message), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    const gone = senderFor({ subscriber: active, page });
    expect(await gone.sender.handle(taken(message), signal)).toEqual({ kind: 'cancelled', reason: 'subject_gone' });
  });

  it('maintenance: sent while the window keeps its start; moved or over is not sent', async () => {
    const subject = { type: 'maintenance' as const, maintenanceId: WINDOW, startsAt: NOW + 3_600_000 };
    const message: StatusMessage = { kind: 'status_delivery', payload: delivery(subject, maintenanceGroup(WINDOW, subject.startsAt)) };
    const window = { title: 'DB', message: 'm', starts_at: new Date(subject.startsAt), ends_at: new Date(subject.startsAt + 3_600_000) };
    expect(await senderFor({ subscriber: active, page, window }).sender.handle(taken(message), signal)).toEqual({ kind: 'sent' });
    const moved = senderFor({ subscriber: active, page, window: { ...window, starts_at: new Date(subject.startsAt + 1) } });
    expect(await moved.sender.handle(taken(message), signal)).toEqual({ kind: 'cancelled', reason: 'subject_gone' });
    const over = senderFor({ subscriber: active, page, window: { ...window, ends_at: new Date(NOW) } });
    expect(await over.sender.handle(taken(message), signal)).toEqual({ kind: 'cancelled', reason: 'subject_gone' });
  });

  it('mailer outcomes: temporary retries, permanent fails, unknown is never retried', async () => {
    const message: StatusMessage = { kind: 'status_delivery', payload: delivery() };
    const fail = (outcome: 'temporary' | 'permanent' | 'unknown') => () => Promise.reject(new MailerError('rejected', { outcome, stage: 'data' }));
    expect((await senderFor({ subscriber: active, page, update }, fail('temporary')).sender.handle(taken(message), signal)).kind).toBe('retry');
    expect((await senderFor({ subscriber: active, page, update }, fail('permanent')).sender.handle(taken(message), signal)).kind).toBe('failed');
    expect((await senderFor({ subscriber: active, page, update }, fail('unknown')).sender.handle(taken(message), signal)).kind).toBe('unknown');
  });
});

describe('the fan-out of an update', () => {
  function fanoutFor(rows: { page?: boolean; update?: Record<string, unknown>; incident?: Record<string, unknown>; components?: Record<string, unknown>[] }) {
    const { query, statements } = fakeQuery(
      () => NOW,
      (sql) => {
        if (sql.includes('FROM status_pages')) return rows.page === false ? [] : [{ id: PAGE }];
        if (sql.includes('FROM status_updates')) return rows.update === undefined ? [] : [rows.update];
        if (sql.includes('FROM incidents')) return rows.incident === undefined ? [] : [rows.incident];
        if (sql.includes('FROM status_components')) return rows.components ?? [];
        if (sql === CHILDREN_SQL) return [{ n: 3 }];
        return undefined;
      },
    );
    return { fanout: new StatusFanout({ app: fakeTenant(query), logger: memoryLogger() }), statements };
  }
  const parent: StatusMessage = { kind: 'status_update', payload: { v: 1, source: 'status_update', pageId: PAGE, updateId: UPDATE } };

  it('locks the page, writes the children of the touched components, groups them by the parent row', async () => {
    const t = fanoutFor({ update: { incident_id: WINDOW }, incident: { root_service_id: SUB }, components: [{ id: UPDATE }] });
    expect(await t.fanout.handle(taken(parent))).toEqual({ kind: 'sent' });
    expect(t.statements.some((s) => s.sql.includes('FROM status_pages') && s.sql.includes('FOR NO KEY UPDATE'))).toBe(true);
    const write = t.statements.find((s) => s.sql === CHILDREN_SQL);
    expect(write?.values).toEqual([ORG, '42', PAGE, JSON.stringify({ type: 'update', updateId: UPDATE }), [UPDATE]]);
  });

  it('an update without an incident goes to the whole page; page or update gone is cancelled', async () => {
    const notice = fanoutFor({ update: { incident_id: null } });
    await notice.fanout.handle(taken(parent));
    expect(notice.statements.find((s) => s.sql === CHILDREN_SQL)?.values[4]).toBeNull();
    expect(await fanoutFor({ page: false }).fanout.handle(taken(parent))).toEqual({ kind: 'cancelled', reason: 'page_gone' });
    expect(await fanoutFor({}).fanout.handle(taken(parent))).toEqual({ kind: 'cancelled', reason: 'update_gone' });
  });

  it('only the parent is fanned out', async () => {
    expect(await fanoutFor({}).fanout.handle(taken({ kind: 'status_delivery', payload: delivery() }))).toEqual({ kind: 'failed', reason: 'not_a_fanout' });
  });
});

describe('MaintenanceSweep stop (T-271 review I-1)', () => {
  const ORGS = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003'];

  function sweepWith(onOrg: (orgId: string) => void): { sweep: MaintenanceSweep; visited: string[] } {
    const list = fakeQuery(() => Date.UTC(2026, 11, 9), (sql) => (sql.startsWith('SELECT id FROM orgs') ? ORGS.map((id) => ({ id })) : undefined));
    const inner = fakeQuery(() => Date.UTC(2026, 11, 9));
    const visited: string[] = [];
    const app = {
      tenant: <T>(orgId: string, _options: { readonly timeoutMs?: number }, fn: (scope: { readonly query: typeof inner.query }) => Promise<T>): Promise<T> => {
        visited.push(orgId);
        onOrg(orgId);
        return fn({ query: inner.query });
      },
    };
    const sweep = new MaintenanceSweep({ system: fakeSystem(list.query), app, logger: memoryLogger() });
    return { sweep, visited };
  }

  it('a tick called directly walks every company of the batch', async () => {
    const { sweep, visited } = sweepWith(() => undefined);
    expect((await sweep.tick()).orgs).toBe(3);
    expect(visited).toEqual(ORGS);
  });

  it('stop() during a pass ends it after the current company', async () => {
    const stops: Promise<void>[] = [];
    const { sweep, visited } = sweepWith((orgId) => {
      if (orgId === ORGS[0]) stops.push(sweep.stop());
    });
    const report = await sweep.tick();
    await Promise.all(stops);
    expect(stops).toHaveLength(1);
    expect(visited).toEqual([ORGS[0]]);
    expect(report.orgs).toBe(1);
  });
});
