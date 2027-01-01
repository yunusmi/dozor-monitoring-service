import { randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { type Keyring, parseKeyring } from '@dozor/crypto/keyring';
import { issueToken } from '@dozor/crypto/tokens';
import { type MailMessage, MailerError, type SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { DeliveryConsumer, type MessageHandler, type TakenInviteRow } from '../core/consumer.ts';
import { expectMailLayout, HOSTILE, HOSTILE_ESCAPED } from '../core/brand.test-support.ts';
import { fakeQuery, fakeSystem, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { NO_SENDER_WAIT_MS } from '../core/params.ts';
import { encodeClaim } from '../core/topology.ts';
import { InviteMailSender } from './mail.ts';
import { INVITE_KIND, readInviteMessage } from './payload.ts';
import { inviteLink, renderInviteMail } from './render.ts';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const OTHER_ORG = '01890000-0000-7000-8000-000000000009';
const INVITE = '01890000-0000-7000-8000-0000000000a1';
const OTHER_INVITE = '01890000-0000-7000-8000-0000000000a2';
const ADDRESS = 'invitee.secret@example.test';
const ORG_NAME = 'Acme Secret Org';
const EXPIRES = new Date(NOW + 7 * 86_400_000);
const PUBLIC_URL = 'https://app.dozor.example';
const DOMAIN = 'notify.dozor.example';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);

/** An issued invite token and the payload the API writes for it (orgs/invite-delivery.ts invitePayload). */
function issued(options: { orgId?: string; inviteId?: string; ring?: Keyring; locale?: 'ru' | 'en' } = {}) {
  const token = issueToken('invite');
  const sealed = encrypt(options.ring ?? keyring, { purpose: 'invite-token', orgId: options.orgId ?? ORG, inviteId: options.inviteId ?? INVITE }, token.token);
  return { token: token.token.expose(), hash: token.hash, payload: { v: 1, inviteId: INVITE, locale: options.locale ?? 'ru', token: sealed.toString('base64') } };
}

describe('the payload of an invite_email row', () => {
  const { payload } = issued();

  it('is {v: 1, inviteId, locale, token}, nothing else', () => {
    expect(INVITE_KIND).toBe('invite_email');
    expect(readInviteMessage(payload)).toEqual({ kind: 'invite_letter', payload });
    expect(readInviteMessage({ ...payload, locale: 'en' })?.payload.locale).toBe('en');
  });

  it('refuses an address, a link or any other key, and malformed parts', () => {
    for (const bad of [
      { ...payload, email: ADDRESS },
      { ...payload, to: ADDRESS },
      { ...payload, link: `${PUBLIC_URL}/invites/accept#token=x` },
      { ...payload, v: 2 },
      { ...payload, inviteId: 'inv_1' },
      { ...payload, inviteId: INVITE.toUpperCase() },
      { ...payload, locale: 'de' },
      { ...payload, token: '' },
      { ...payload, token: 'dz_inv_plain' },
      { ...payload, token: 'A'.repeat(255) },
      { v: 1, inviteId: INVITE, locale: 'ru' },
      null,
      'invite',
      [payload],
    ]) {
      expect(readInviteMessage(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('the text of the letter', () => {
  const facts = { orgName: 'Acme', expiresAtMs: EXPIRES.getTime(), token: 'dz_inv_abc' };

  it('Russian first; the link carries the token in the fragment, encoded', () => {
    const { subject, text } = renderInviteMail({ ...facts, locale: 'ru' }, PUBLIC_URL);
    expect(subject).toBe('Приглашение в Dozor');
    expect(text).toContain('«Acme»');
    expect(text).toContain(`${PUBLIC_URL}/invites/accept#token=dz_inv_abc`);
    expect(text).toContain(`(действует до ${EXPIRES.toISOString().slice(0, 10)})`);
    expect(inviteLink(PUBLIC_URL, 'a b&c')).toBe(`${PUBLIC_URL}/invites/accept#token=a%20b%26c`);
  });

  it('English for en; without PUBLIC_URL the invite code instead of the link', () => {
    const en = renderInviteMail({ ...facts, locale: 'en' }, null);
    expect(en.subject).toBe('Invitation to Dozor');
    expect(en.text).toContain('Invite code: dz_inv_abc');
    expect(en.text).not.toContain('/invites/accept');
    expect(renderInviteMail({ ...facts, locale: 'ru' }, null).text).toContain('Код приглашения: dz_inv_abc');
    // The company name stays in the body: a subject never carries text of a company.
    const ru = renderInviteMail({ ...facts, locale: 'ru' }, PUBLIC_URL);
    expect(`${ru.subject}${en.subject}`).not.toContain('Acme');
  });
});

interface InviteRowFacts {
  readonly email?: unknown;
  readonly token_hash?: unknown;
  readonly expires_at?: unknown;
  readonly accepted_at?: unknown;
}

/** The database of one company: the invite (null: gone) and the company name (null: no row). */
function database(invite: InviteRowFacts | null, orgName: string | null = ORG_NAME) {
  return fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM invites')) return invite === null ? [] : [{ email: ADDRESS, expires_at: EXPIRES, accepted_at: null, ...invite }];
      if (sql.includes('FROM orgs')) return orgName === null ? [] : [{ name: orgName }];
      return undefined;
    },
  );
}

/** A mailer that fails with `failures` in turn, then sends. */
function mailer(...failures: Error[]) {
  const sent: MailMessage[] = [];
  const tried: MailMessage[] = [];
  return {
    sent,
    tried,
    send: (message: MailMessage): Promise<SendResult> => {
      tried.push(message);
      const failure = failures.shift();
      if (failure !== undefined) return Promise.reject(failure);
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
    },
  };
}

const row = (payload: ReturnType<typeof issued>['payload'], over: Partial<TakenInviteRow> = {}): TakenInviteRow => {
  const message = readInviteMessage(payload);
  if (message === null) throw new Error('not an invite payload');
  return { orgId: ORG, id: '42', kind: INVITE_KIND, message, attempts: 0, maxAttempts: 5, createdAtMs: NOW - 1000, dueAtMs: null, nowMs: NOW, ...over };
};

function sender(invite: InviteRowFacts | null, options: { orgName?: string | null; publicUrl?: string | null; ring?: Keyring; failures?: Error[] } = {}) {
  const db = database(invite, options.orgName === undefined ? ORG_NAME : options.orgName);
  const tenant = fakeTenant(db.query);
  const mail = mailer(...(options.failures ?? []));
  const handler = new InviteMailSender({
    app: tenant,
    mailer: mail,
    keyring: options.ring ?? keyring,
    publicUrl: options.publicUrl === undefined ? PUBLIC_URL : options.publicUrl,
    messageIdDomain: DOMAIN,
  });
  return { handler, mail, tenant, statements: db.statements };
}

const signal = new AbortController().signal;
const temporary = (): MailerError => new MailerError('timeout', { outcome: 'temporary', stage: 'connect' });

describe('InviteMailSender', () => {
  it('sends the letter to the address of the invite, in the scope of its company, with the Message-ID of the row', async () => {
    const letter = issued();
    const t = sender({ token_hash: letter.hash });
    expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'sent' });
    expect(t.tenant.orgs).toEqual([ORG]);
    expect(t.statements.every((s) => s.values[0] === ORG)).toBe(true);
    expect(t.mail.sent).toHaveLength(1);
    const [sent] = t.mail.sent;
    expect(sent).toMatchObject({ to: ADDRESS, subject: 'Приглашение в Dozor', messageId: `<dozor-42@${DOMAIN}>`, kind: 'invite' });
    expect(sent?.text).toContain(`«${ORG_NAME}»`);
    expect(sent?.text).toContain(`${PUBLIC_URL}/invites/accept#token=${letter.token}`);
  });

  it('T-557: the HTML part in the layout of mails/invite beside the unchanged text; the company name escaped, the link the button', async () => {
    const letter = issued({ locale: 'en' });
    const t = sender({ token_hash: letter.hash }, { orgName: HOSTILE });
    expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'sent' });
    const [sent] = t.mail.sent;
    expect(sent?.text).toBe(renderInviteMail({ orgName: HOSTILE, expiresAtMs: EXPIRES.getTime(), locale: 'en', token: letter.token }, PUBLIC_URL).text);
    const html = expectMailLayout(sent?.html, PUBLIC_URL);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain(`>You are invited to ${HOSTILE_ESCAPED}</h1>`);
    expect(html).toContain('>until December 17</td>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(`<a href="${PUBLIC_URL}/invites/accept#token=${letter.token}" style="display:inline-block;`);
    expect(html).toContain('>Accept the invite</a>');
    // without PUBLIC_URL there is no origin for the images: plain text only, as before
    const plain = sender({ token_hash: letter.hash }, { publicUrl: null });
    await plain.handler.handle(row(letter.payload), signal);
    expect(plain.mail.sent[0]?.html).toBeUndefined();
  });

  it('English for an English sender; without PUBLIC_URL the invite code', async () => {
    const letter = issued({ locale: 'en' });
    const t = sender({ token_hash: letter.hash }, { publicUrl: null });
    expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'sent' });
    expect(t.mail.sent[0]?.subject).toBe('Invitation to Dozor');
    expect(t.mail.sent[0]?.text).toContain(`Invite code: ${letter.token}`);
  });

  it('SMTP down: a retry with the same Message-ID; a refusal for good fails; an unknown outcome is never retried', async () => {
    const letter = issued();
    const down = sender({ token_hash: letter.hash }, { failures: [temporary()] });
    expect(await down.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'retry', reason: 'mail.timeout' });
    expect(await down.handler.handle(row(letter.payload, { attempts: 1 }), signal)).toEqual({ kind: 'sent' });
    expect(down.mail.tried.map((m) => m.messageId)).toEqual([`<dozor-42@${DOMAIN}>`, `<dozor-42@${DOMAIN}>`]);
    const refused = sender({ token_hash: letter.hash }, { failures: [new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' })] });
    expect(await refused.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'failed', reason: 'mail.rejected' });
    const unknown = sender({ token_hash: letter.hash }, { failures: [new MailerError('timeout', { outcome: 'unknown', stage: 'data' })] });
    expect(await unknown.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'unknown', reason: 'mail.timeout' });
  });

  it('a resend or a replacement (another token for the invite) cancels the older row; nothing is sent', async () => {
    const older = issued();
    const newer = issued();
    const t = sender({ token_hash: newer.hash });
    expect(await t.handler.handle(row(older.payload), signal)).toEqual({ kind: 'cancelled', reason: 'invite_replaced' });
    expect(await t.handler.handle(row(newer.payload), signal)).toEqual({ kind: 'sent' });
    expect(t.mail.tried).toHaveLength(1);
    expect(t.mail.sent[0]?.text).toContain(newer.token);
    expect(t.mail.sent[0]?.text).not.toContain(older.token);
  });

  it('an invite that is gone, accepted or expired (exactly at the expiry too) gets no letter', async () => {
    const letter = issued();
    for (const [invite, reason] of [
      [null, 'invite_gone'],
      [{ token_hash: letter.hash, email: null }, 'invite_gone'],
      [{ token_hash: letter.hash, accepted_at: new Date(NOW - 1) }, 'invite_accepted'],
      [{ token_hash: letter.hash, expires_at: new Date(NOW) }, 'invite_expired'],
      [{ token_hash: letter.hash, expires_at: new Date(NOW - 1) }, 'invite_expired'],
      [{ token_hash: letter.hash, expires_at: new Date(Number.NaN) }, 'invite_gone'],
      [{ token_hash: letter.hash, expires_at: 'tomorrow' }, 'invite_gone'],
    ] as const) {
      const t = sender(invite);
      expect(await t.handler.handle(row(letter.payload), signal), JSON.stringify(invite)).toEqual({ kind: 'cancelled', reason });
      expect(t.mail.tried).toEqual([]);
    }
    const alive = sender({ token_hash: letter.hash, expires_at: new Date(NOW + 1) });
    expect(await alive.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'sent' });
  });

  it('a company without a name row gets no letter', async () => {
    const letter = issued();
    const t = sender({ token_hash: letter.hash }, { orgName: null });
    expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'cancelled', reason: 'invite_gone' });
    expect(t.mail.tried).toEqual([]);
  });

  it('a token sealed for another invite or company, under another key, or a hash that is not bytes: never sent', async () => {
    const otherInvite = issued({ inviteId: OTHER_INVITE });
    const otherOrg = issued({ orgId: OTHER_ORG });
    const otherKey = issued({ ring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`) });
    for (const letter of [otherInvite, otherOrg, otherKey]) {
      const t = sender({ token_hash: letter.hash });
      expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'failed', reason: 'token_unreadable' });
      expect(t.mail.tried).toEqual([]);
    }
    const letter = issued();
    for (const hash of [null, undefined, letter.hash.toString('hex'), Buffer.alloc(32)]) {
      const t = sender({ token_hash: hash });
      expect(await t.handler.handle(row(letter.payload), signal)).toEqual({ kind: 'cancelled', reason: 'invite_replaced' });
      expect(t.mail.tried).toEqual([]);
    }
  });

  it('the link base is an origin', () => {
    const make = (publicUrl: string) => new InviteMailSender({ app: fakeTenant(database(null).query), mailer: mailer(), keyring, publicUrl, messageIdDomain: DOMAIN });
    for (const bad of ['https://app.dozor.example/', 'https://app.dozor.example/web', 'app.dozor.example', '']) expect(() => make(bad), bad).toThrow(RangeError);
    expect(() => make('http://127.0.0.1:5173')).not.toThrow();
  });
});

describe('an invite_email row through the consumer (T-251)', () => {
  /** The consumer with the real sender on a database with one taken invite_email row; `attempts` of that row. */
  function through(letter: ReturnType<typeof issued>, options: { attempts?: number; failures?: Error[]; invite?: boolean; tokenHash?: Buffer } = {}) {
    const writes: (readonly unknown[])[] = [];
    const { query } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('RETURNING kind, payload'))
          return [{ kind: INVITE_KIND, payload: letter.payload, attempts: options.attempts ?? 0, max_attempts: 5, created_at: new Date(NOW - 1000), due_at: null }];
        if (sql.includes('RETURNING 1 AS written')) {
          writes.push(values);
          return [{ written: 1 }];
        }
        if (sql.includes('FROM invites')) return [{ email: ADDRESS, token_hash: options.tokenHash ?? letter.hash, expires_at: EXPIRES, accepted_at: null }];
        if (sql.includes('FROM orgs')) return [{ name: ORG_NAME }];
        return undefined;
      },
    );
    const mail = mailer(...(options.failures ?? []));
    const logger = memoryLogger();
    const notify: MessageHandler = { handle: () => Promise.reject(new Error('an invite row reached a notify handler')) };
    const invite = new InviteMailSender({ app: fakeTenant(query), mailer: mail, keyring, publicUrl: PUBLIC_URL, messageIdDomain: DOMAIN });
    const consumer = new DeliveryConsumer({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      handlers: { fanout: notify, channels: { email: notify }, ...(options.invite === false ? {} : { invite }) },
      logger,
    });
    return { consumer, writes, mail, logger };
  }
  const claim = { v: 1 as const, orgId: ORG, id: '42', claimedAt: NOW - 500, leaseUntil: NOW + 59_500 };
  const state = (values: readonly unknown[] | undefined) => ({ status: values?.[2], attempts: values?.[3], nextRetryAt: values?.[4] });

  it('SMTP down at invite time: the row stays pending with a backoff; the next attempt delivers the letter', async () => {
    const letter = issued();
    const first = through(letter, { failures: [temporary()] });
    expect(await first.consumer.process(encodeClaim(claim))).toBe('done');
    expect(first.mail.sent).toEqual([]);
    const retry = state(first.writes[0]);
    expect(retry.status).toBe('pending');
    expect(retry.attempts).toBe(1);
    expect(retry.nextRetryAt).toBeInstanceOf(Date);
    expect((retry.nextRetryAt as Date).getTime()).toBeGreaterThan(NOW);
    // the relay claims it again after the backoff: this time the server answers
    const second = through(letter, { attempts: 1 });
    expect(await second.consumer.process(encodeClaim(claim))).toBe('done');
    expect(second.mail.sent.map((m) => m.to)).toEqual([ADDRESS]);
    expect(state(second.writes[0])).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('a resend meanwhile: the older row is written expired (cancelled), no attempt counted, nothing sent', async () => {
    const t = through(issued(), { tokenHash: issued().hash });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(state(t.writes[0])).toMatchObject({ status: 'expired', attempts: 0 });
    expect(t.mail.tried).toEqual([]);
    expect(t.logger.lines.find((l) => l.event === 'notifier.cancelled')?.fields).toMatchObject({ reason: 'invite_replaced', kind: 'invite_letter' });
  });

  it('no invite sender here: the row waits for another instance, no attempt counted', async () => {
    const t = through(issued(), { invite: false });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(state(t.writes[0])).toEqual({ status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(t.mail.tried).toEqual([]);
  });

  it('the log carries ids and codes only: never the address, the token, its envelope, the link or the company name', async () => {
    const letter = issued();
    const runs = [through(letter, { failures: [temporary()] }), through(letter, { attempts: 1 }), through(letter, { tokenHash: issued().hash })];
    for (const run of runs) expect(await run.consumer.process(encodeClaim(claim))).toBe('done');
    const logged = JSON.stringify(runs.flatMap((run) => run.logger.lines));
    expect(logged).toContain('42');
    for (const secret of [ADDRESS, 'invitee', letter.token, letter.payload.token, '/invites/accept', ORG_NAME, 'Secret']) expect(logged).not.toContain(secret);
  });

  it('a row that is not an invite letter is unreadable: failed at once, never sent', async () => {
    const letter = issued();
    const t = through({ ...letter, payload: { ...letter.payload, email: ADDRESS } as unknown as typeof letter.payload });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('unreadable');
    expect(state(t.writes[0]).status).toBe('failed');
    expect(t.mail.tried).toEqual([]);
  });
});
