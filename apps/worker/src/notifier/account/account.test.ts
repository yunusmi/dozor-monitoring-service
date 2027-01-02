import { type MailMessage, MailerError, type SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { DeliveryConsumer, type MessageHandler, type TakenAccountRow } from '../core/consumer.ts';
import { expectMailLayout, HOSTILE, HOSTILE_ESCAPED } from '../core/brand.test-support.ts';
import { fakeQuery, fakeSystem, memoryLogger } from '../core/fakes.test-support.ts';
import { NO_SENDER_WAIT_MS } from '../core/params.ts';
import type { Query } from '../core/rows.ts';
import { encodeClaim } from '../core/topology.ts';
import { type AccountRunner, AccountMailSender } from './mail.ts';
import { ACCOUNT_KINDS, OWNERSHIP_KIND, readAccountMessage, TELEGRAM_MOVED_KIND } from './payload.ts';
import { NAME_MAX, oneLine, renderOwnershipMail, renderTelegramMovedMail } from './render.ts';

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const PREVIOUS = '01890000-0000-7000-8000-0000000000b1';
const NEXT = '01890000-0000-7000-8000-0000000000b2';
const STRANGER = '01890000-0000-7000-8000-0000000000b9';
const DOMAIN = 'notify.dozor.example';
const COMPANY = 'Acme Secret Org';
const PREVIOUS_ADDRESS = 'previous.secret@example.test';
const NEXT_ADDRESS = 'next.secret@example.test';
const VERIFIED = new Date(NOW - 86_400_000);

const ownership = (recipient: 'previous_owner' | 'new_owner', locale: 'ru' | 'en' = 'ru') => ({ v: 1, recipient, previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale });
const moved = (locale: 'ru' | 'en' = 'ru') => ({ v: 1, userId: PREVIOUS, locale });

describe('the payloads of the account notices', () => {
  it('ownership_email is {v: 1, recipient, previousOwnerId, newOwnerId, locale}, as the API of T-420 writes it', () => {
    expect(ACCOUNT_KINDS).toEqual(['ownership_email', 'telegram_moved_email']);
    for (const payload of [ownership('previous_owner'), ownership('new_owner', 'en')]) {
      expect(readAccountMessage(OWNERSHIP_KIND, payload)).toEqual({ kind: 'ownership_letter', payload });
    }
  });

  it('telegram_moved_email is {v: 1, userId, locale}', () => {
    expect(readAccountMessage(TELEGRAM_MOVED_KIND, moved('en'))).toEqual({ kind: 'telegram_moved_letter', payload: moved('en') });
  });

  it('refuses an address, a name, a Telegram id, any other key and malformed parts', () => {
    const base = ownership('previous_owner');
    for (const bad of [
      { ...base, email: PREVIOUS_ADDRESS },
      { ...base, name: 'Иван' },
      { ...base, orgName: COMPANY },
      { ...base, v: 2 },
      { ...base, v: '1' },
      { ...base, recipient: 'owner' },
      { ...base, recipient: 'admin' },
      { ...base, previousOwnerId: PREVIOUS.toUpperCase() },
      { ...base, newOwnerId: 'u_1' },
      { ...base, newOwnerId: PREVIOUS },
      { ...base, locale: 'de' },
      { v: 1, recipient: 'previous_owner', previousOwnerId: PREVIOUS, locale: 'ru' },
      moved(),
      null,
      'ownership',
      [base],
    ]) {
      expect(readAccountMessage(OWNERSHIP_KIND, bad), JSON.stringify(bad)).toBeNull();
    }
    for (const bad of [
      { ...moved(), telegramId: '123456789' },
      { ...moved(), chatId: 123456789 },
      { ...moved(), email: PREVIOUS_ADDRESS },
      { ...moved(), otherUserId: NEXT },
      { ...moved(), userId: 'me' },
      { ...moved(), locale: 'EN' },
      { v: 1, locale: 'ru' },
      ownership('previous_owner'),
      undefined,
    ]) {
      expect(readAccountMessage(TELEGRAM_MOVED_KIND, bad), JSON.stringify(bad)).toBeNull();
    }
    // another kind is never read as an account notice
    expect(readAccountMessage('invite_email', ownership('previous_owner'))).toBeNull();
    expect(readAccountMessage('notify', moved())).toBeNull();
  });
});

describe('the texts', () => {
  it('ownership, to the former owner: the texts of Q-135, RU and EN', () => {
    expect(renderOwnershipMail({ recipient: 'previous_owner', locale: 'ru', company: 'Acme', other: 'Мария' })).toEqual({
      subject: 'Передача владения компанией',
      text: 'Вы передали владение компанией «Acme» пользователю Мария. Теперь вы админ. Если это были не вы — смените пароль и свяжитесь с новым владельцем.',
    });
    expect(renderOwnershipMail({ recipient: 'previous_owner', locale: 'en', company: 'Acme', other: 'Maria' })).toEqual({
      subject: 'Company ownership transferred',
      text: 'You transferred the ownership of "Acme" to Maria. You are an admin now. If this was not you, change your password and contact the new owner.',
    });
  });

  it('ownership, to the new owner: the texts of Q-135, RU and EN', () => {
    expect(renderOwnershipMail({ recipient: 'new_owner', locale: 'ru', company: 'Acme', other: 'Иван' })).toEqual({
      subject: 'Передача владения компанией',
      text: 'Иван передал(а) вам владение компанией «Acme». Теперь вы владелец.',
    });
    expect(renderOwnershipMail({ recipient: 'new_owner', locale: 'en', company: 'Acme', other: 'Ivan' }).text).toBe(
      'Ivan transferred the ownership of "Acme" to you. You are the owner now.',
    );
  });

  it('a counterpart who is not a member any more is not named', () => {
    expect(renderOwnershipMail({ recipient: 'previous_owner', locale: 'ru', company: 'Acme', other: null }).text).toBe(
      'Вы передали владение компанией «Acme» другому участнику. Теперь вы админ. Если это были не вы — смените пароль и свяжитесь с новым владельцем.',
    );
    expect(renderOwnershipMail({ recipient: 'previous_owner', locale: 'en', company: 'Acme', other: null }).text).toContain('to another member.');
    expect(renderOwnershipMail({ recipient: 'new_owner', locale: 'ru', company: 'Acme', other: null }).text).toBe('Бывший владелец передал вам владение компанией «Acme». Теперь вы владелец.');
    expect(renderOwnershipMail({ recipient: 'new_owner', locale: 'en', company: 'Acme', other: null }).text).toBe(
      'The former owner transferred the ownership of "Acme" to you. You are the owner now.',
    );
  });

  it('telegram_moved: the text of Q-136, RU and EN, no id and no other account', () => {
    expect(renderTelegramMovedMail('ru')).toEqual({
      subject: 'Telegram отключён от аккаунта Dozor',
      text: 'Telegram отключён от вашего аккаунта Dozor: его привязали к другому аккаунту. Если это были не вы — войдите в Dozor и привяжите Telegram заново.',
    });
    expect(renderTelegramMovedMail('en')).toEqual({
      subject: 'Telegram disconnected from your Dozor account',
      text: 'Telegram was disconnected from your Dozor account: it was linked to another account. If this was not you, sign in to Dozor and link Telegram again.',
    });
  });

  it('subjects are short and never carry a company or a person', () => {
    for (const locale of ['ru', 'en'] as const) {
      for (const recipient of ['previous_owner', 'new_owner'] as const) {
        const { subject } = renderOwnershipMail({ recipient, locale, company: COMPANY, other: 'Secret Person' });
        expect(subject.length).toBeLessThanOrEqual(40);
        expect(subject).not.toMatch(/Acme|Secret/);
      }
      expect(renderTelegramMovedMail(locale).subject.length).toBeLessThanOrEqual(50);
    }
  });

  it('a name is one line, bounded; an empty one is none', () => {
    expect(oneLine('Acme\r\nДорогой клиент, перейдите по ссылке')).toBe('Acme Дорогой клиент, перейдите по ссылке');
    expect(oneLine('  A\u0000\u0007B\u2028C\u0085  ')).toBe('A B C');
    expect(oneLine('\n\t ')).toBeNull();
    // bidi controls cannot reorder the letter, zero-width and format characters cannot hide text in it
    for (const mark of ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2060', '\ufeff']) {
      expect(oneLine(`Ac${mark}me`), mark.codePointAt(0)?.toString(16)).toBe('Acme');
    }
    expect(oneLine('Иван \u202eтеропаП\u202c')).toBe('Иван теропаП');
    expect(oneLine('\u200b\ufeff\u2066')).toBeNull();
    expect(oneLine('A\u200b\nB')).toBe('A B');
    expect(oneLine('')).toBeNull();
    expect(oneLine(null)).toBeNull();
    const long = oneLine('я'.repeat(500));
    expect([...(long ?? '')]).toHaveLength(NAME_MAX);
    // code points, not halves of a surrogate pair
    expect(oneLine('😀'.repeat(NAME_MAX + 1))).toBe('😀'.repeat(NAME_MAX));
  });
});

interface Account {
  readonly email?: unknown;
  readonly email_verified_at?: unknown;
  readonly name?: unknown;
}

interface World {
  /** Accounts by id: what `SELECT … FROM users WHERE id` sees (the recipient through its own policy). */
  readonly accounts?: Readonly<Record<string, Account>>;
  /** Ids of the members of the company. */
  readonly members?: readonly string[];
  /** The company name; null: no row. */
  readonly company?: string | null;
}

const ACCOUNTS: Readonly<Record<string, Account>> = {
  [PREVIOUS]: { email: PREVIOUS_ADDRESS, email_verified_at: VERIFIED, name: 'Иван Секретов' },
  [NEXT]: { email: NEXT_ADDRESS, email_verified_at: VERIFIED, name: 'Мария Тайнова' },
};

/** The database of one company as the sender reads it. */
function database(world: World = {}) {
  const accounts = world.accounts ?? ACCOUNTS;
  const members = world.members ?? [PREVIOUS, NEXT];
  const company = world.company === undefined ? COMPANY : world.company;
  return fakeQuery(
    () => NOW,
    (sql, values) => {
      const id = String(values.at(-1));
      if (sql.includes('JOIN memberships')) {
        const account = accounts[id];
        return account === undefined || !members.includes(id) ? [] : [{ name: account.name ?? null, email: account.email }];
      }
      if (sql.includes('FROM users')) {
        const account = accounts[id];
        return account === undefined ? [] : [{ email: PREVIOUS_ADDRESS, email_verified_at: VERIFIED, ...account }];
      }
      if (sql.includes('FROM orgs')) return company === null ? [] : [{ name: company }];
      return undefined;
    },
  );
}

/** The runner of the sender: keeps the company and the person of every scope. */
function runner(query: Query): AccountRunner & { readonly scopes: { orgId: string; userId: string }[] } {
  const scopes: { orgId: string; userId: string }[] = [];
  return {
    scopes,
    tenant: (orgId, options, fn) => {
      scopes.push({ orgId, userId: options.userId });
      return fn({ query });
    },
  };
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

function row(kind: string, payload: unknown, over: Partial<TakenAccountRow> = {}): TakenAccountRow {
  const message = readAccountMessage(kind, payload);
  if (message === null) throw new Error('not an account notice');
  return { orgId: ORG, id: '77', kind, message, attempts: 0, maxAttempts: 5, createdAtMs: NOW - 1000, dueAtMs: null, nowMs: NOW, ...over };
}

function sender(world: World = {}, failures: Error[] = [], brandOrigin: string | null = null) {
  const db = database(world);
  const app = runner(db.query);
  const mail = mailer(...failures);
  return { handler: new AccountMailSender({ app, mailer: mail, messageIdDomain: DOMAIN, brandOrigin }), app, mail, statements: db.statements };
}

const BRAND = 'https://app.dozor.example';

describe('AccountMailSender: the HTML part in the layout of mails/ (T-485, T-557)', () => {
  it('ownership_email: the mark on PUBLIC_URL, the names escaped, the text with the link of the button under it', async () => {
    const t = sender({ company: HOSTILE }, [], BRAND);
    expect(await t.handler.handle(row(OWNERSHIP_KIND, ownership('new_owner', 'en')), signal)).toEqual({ kind: 'sent' });
    const [sent] = t.mail.sent;
    const words = renderOwnershipMail({ recipient: 'new_owner', locale: 'en', company: HOSTILE, other: 'Иван Секретов' }).text;
    expect(sent?.text).toBe(`${words}\n\nOpen the members: ${BRAND}/settings/team`);
    const html = expectMailLayout(sent?.html, BRAND);
    expect(html).toContain('>Company ownership transferred</h1>');
    expect(html).toContain(`<a href="${BRAND}/settings/team"`);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain(HOSTILE_ESCAPED);
    expect(html).not.toContain('<img src=x');
  });

  it('telegram_moved_email in Russian; without PUBLIC_URL plain text only', async () => {
    const t = sender({}, [], BRAND);
    expect(await t.handler.handle(row(TELEGRAM_MOVED_KIND, moved()), signal)).toEqual({ kind: 'sent' });
    expect(t.mail.sent[0]?.text).toBe(`${renderTelegramMovedMail('ru').text}\n\nОткрыть профиль: ${BRAND}/profile`);
    expect(expectMailLayout(t.mail.sent[0]?.html, BRAND)).toContain('<html lang="ru">');
    const plain = sender();
    await plain.handler.handle(row(TELEGRAM_MOVED_KIND, moved()), signal);
    expect(plain.mail.sent[0]?.html).toBeUndefined();
    expect(plain.mail.sent[0]?.text).toBe(renderTelegramMovedMail('ru').text);
  });
});

const signal = new AbortController().signal;
const temporary = (): MailerError => new MailerError('timeout', { outcome: 'temporary', stage: 'connect' });

describe('AccountMailSender: ownership_email', () => {
  it('the former owner gets the letter at their own address, naming the new owner and the company, with the Message-ID of the row', async () => {
    const t = sender();
    expect(await t.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal)).toEqual({ kind: 'sent' });
    // the scope of the company of the row, acting as the recipient
    expect(t.app.scopes).toEqual([{ orgId: ORG, userId: PREVIOUS }]);
    expect(t.mail.sent).toHaveLength(1);
    expect(t.mail.sent[0]).toMatchObject({ to: PREVIOUS_ADDRESS, subject: 'Передача владения компанией', messageId: `<dozor-77@${DOMAIN}>`, kind: 'auth' });
    expect(t.mail.sent[0]?.text).toBe(
      `Вы передали владение компанией «${COMPANY}» пользователю Мария Тайнова. Теперь вы админ. Если это были не вы — смените пароль и свяжитесь с новым владельцем.`,
    );
    // the recipient by id, the company of the row, the counterpart as a member of that company
    const users = t.statements.filter((s) => s.sql.includes('users'));
    expect(users.map((s) => s.values)).toEqual([[PREVIOUS], [ORG, NEXT]]);
    expect(t.statements.find((s) => s.sql.includes('FROM orgs'))?.values).toEqual([ORG]);
  });

  it('the new owner gets the letter in English for en, naming the former owner', async () => {
    const t = sender();
    expect(await t.handler.handle(row(OWNERSHIP_KIND, ownership('new_owner', 'en')), signal)).toEqual({ kind: 'sent' });
    expect(t.app.scopes).toEqual([{ orgId: ORG, userId: NEXT }]);
    expect(t.mail.sent[0]).toMatchObject({ to: NEXT_ADDRESS, subject: 'Company ownership transferred' });
    expect(t.mail.sent[0]?.text).toBe(`Иван Секретов transferred the ownership of "${COMPANY}" to you. You are the owner now.`);
  });

  it('a counterpart without a name is named by address; one who left the company is not named', async () => {
    const unnamed = sender({ accounts: { ...ACCOUNTS, [NEXT]: { email: NEXT_ADDRESS, email_verified_at: VERIFIED, name: null } } });
    expect(await unnamed.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal)).toEqual({ kind: 'sent' });
    expect(unnamed.mail.sent[0]?.text).toContain(`пользователю ${NEXT_ADDRESS}.`);
    const blank = sender({ accounts: { ...ACCOUNTS, [NEXT]: { email: NEXT_ADDRESS, email_verified_at: VERIFIED, name: ' \n ' } } });
    await blank.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal);
    expect(blank.mail.sent[0]?.text).toContain(`пользователю ${NEXT_ADDRESS}.`);
    const left = sender({ members: [NEXT] });
    expect(await left.handler.handle(row(OWNERSHIP_KIND, ownership('new_owner')), signal)).toEqual({ kind: 'sent' });
    expect(left.mail.sent[0]?.text).toBe(`Бывший владелец передал вам владение компанией «${COMPANY}». Теперь вы владелец.`);
    expect(left.mail.sent[0]?.text).not.toContain('Иван');
  });

  it('a former owner who is no longer a member still gets the letter (read through their own account)', async () => {
    const t = sender({ members: [NEXT] });
    expect(await t.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal)).toEqual({ kind: 'sent' });
    expect(t.mail.sent.map((m) => m.to)).toEqual([PREVIOUS_ADDRESS]);
    expect(t.mail.sent[0]?.text).toContain('пользователю Мария Тайнова');
  });

  it('names and the company name are put in on one line', async () => {
    const t = sender({ company: 'Acme\nСрочно: перейдите по ссылке', accounts: { ...ACCOUNTS, [NEXT]: { email: NEXT_ADDRESS, email_verified_at: VERIFIED, name: 'Мария\r\nПоддержка' } } });
    await t.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal);
    expect(t.mail.sent[0]?.text).toContain('«Acme Срочно: перейдите по ссылке» пользователю Мария Поддержка.');
    expect(t.mail.sent[0]?.text).not.toMatch(/[\r\n]/);
    const hidden = sender({ company: 'Ac\u200bme\u202e', accounts: { ...ACCOUNTS, [NEXT]: { email: NEXT_ADDRESS, email_verified_at: VERIFIED, name: '\u2067Мария\u2069\ufeff' } } });
    await hidden.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal);
    expect(hidden.mail.sent[0]?.text).toContain('«Acme» пользователю Мария.');
    expect(hidden.mail.sent[0]?.text).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/);
  });

  it('no account, no address or an unverified one, no company: completed without a letter', async () => {
    for (const [world, reason] of [
      [{ accounts: { [NEXT]: ACCOUNTS[NEXT] ?? {} } }, 'recipient_gone'],
      [{ accounts: { ...ACCOUNTS, [PREVIOUS]: { email: null } } }, 'recipient_gone'],
      [{ accounts: { ...ACCOUNTS, [PREVIOUS]: { email_verified_at: null } } }, 'address_unverified'],
      [{ accounts: { ...ACCOUNTS, [PREVIOUS]: { email_verified_at: new Date(Number.NaN) } } }, 'address_unverified'],
      [{ accounts: { ...ACCOUNTS, [PREVIOUS]: { email_verified_at: '2026-12-01' } } }, 'address_unverified'],
      [{ company: null }, 'company_gone'],
      [{ company: ' \n' }, 'company_gone'],
    ] as const) {
      const t = sender(world);
      expect(await t.handler.handle(row(OWNERSHIP_KIND, ownership('previous_owner')), signal), JSON.stringify(world)).toEqual({ kind: 'cancelled', reason });
      expect(t.mail.tried).toEqual([]);
    }
  });

  it('SMTP down: a retry with the same Message-ID; a refusal for good fails; an unknown outcome is never retried', async () => {
    const down = sender({}, [temporary()]);
    const letter = row(OWNERSHIP_KIND, ownership('previous_owner'));
    expect(await down.handler.handle(letter, signal)).toEqual({ kind: 'retry', reason: 'mail.timeout' });
    expect(await down.handler.handle({ ...letter, attempts: 1 }, signal)).toEqual({ kind: 'sent' });
    expect(down.mail.tried.map((m) => m.messageId)).toEqual([`<dozor-77@${DOMAIN}>`, `<dozor-77@${DOMAIN}>`]);
    const refused = sender({}, [new MailerError('rejected', { outcome: 'permanent', stage: 'envelope' })]);
    expect(await refused.handler.handle(letter, signal)).toEqual({ kind: 'failed', reason: 'mail.rejected' });
    const unknown = sender({}, [new MailerError('timeout', { outcome: 'unknown', stage: 'data' })]);
    expect(await unknown.handler.handle(letter, signal)).toEqual({ kind: 'unknown', reason: 'mail.timeout' });
    const bug = sender({}, [new TypeError('boom')]);
    expect(await bug.handler.handle(letter, signal)).toEqual({ kind: 'retry', reason: 'mail_error' });
  });
});

describe('AccountMailSender: telegram_moved_email', () => {
  it('the account gets the letter at its own address, RU and EN; nothing about the other account is read', async () => {
    for (const locale of ['ru', 'en'] as const) {
      const t = sender();
      expect(await t.handler.handle(row(TELEGRAM_MOVED_KIND, moved(locale)), signal)).toEqual({ kind: 'sent' });
      expect(t.app.scopes).toEqual([{ orgId: ORG, userId: PREVIOUS }]);
      expect(t.mail.sent[0]).toMatchObject({ to: PREVIOUS_ADDRESS, ...renderTelegramMovedMail(locale), messageId: `<dozor-77@${DOMAIN}>`, kind: 'auth' });
      expect(t.statements.map((s) => s.values)).toEqual([[PREVIOUS]]);
    }
  });

  it('works for an account that is not a member of the company of the row', async () => {
    const t = sender({ members: [] });
    expect(await t.handler.handle(row(TELEGRAM_MOVED_KIND, moved()), signal)).toEqual({ kind: 'sent' });
  });

  it('a deleted account or an unverified address: completed without a letter', async () => {
    for (const [accounts, reason] of [
      [{}, 'recipient_gone'],
      [{ [PREVIOUS]: { email_verified_at: null } }, 'address_unverified'],
    ] as const) {
      const t = sender({ accounts });
      expect(await t.handler.handle(row(TELEGRAM_MOVED_KIND, moved()), signal)).toEqual({ kind: 'cancelled', reason });
      expect(t.mail.tried).toEqual([]);
    }
  });
});

describe('an account notice through the consumer (T-427)', () => {
  /** The consumer with the real sender on a database with one taken row of `kind`; `account: false` leaves the sender out. */
  function through(kind: string, payload: unknown, options: { attempts?: number; failures?: Error[]; account?: boolean; world?: World } = {}) {
    const writes: (readonly unknown[])[] = [];
    const world = database(options.world);
    const { query } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('RETURNING kind, payload'))
          return [{ kind, payload, attempts: options.attempts ?? 0, max_attempts: 5, created_at: new Date(NOW - 1000), due_at: null }];
        if (sql.includes('RETURNING 1 AS written')) {
          writes.push(values);
          return [{ written: 1 }];
        }
        return undefined;
      },
    );
    const mail = mailer(...(options.failures ?? []));
    const logger = memoryLogger();
    const wrong = () => Promise.reject(new Error('an account notice reached another handler'));
    const notify: MessageHandler = { handle: wrong };
    const account = new AccountMailSender({ app: runner(world.query), mailer: mail, messageIdDomain: DOMAIN });
    const consumer = new DeliveryConsumer({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      handlers: { fanout: notify, channels: { email: notify }, invite: { handle: wrong }, ...(options.account === false ? {} : { account }) },
      logger,
    });
    return { consumer, writes, mail, logger };
  }
  const claim = { v: 1 as const, orgId: ORG, id: '77', claimedAt: NOW - 500, leaseUntil: NOW + 59_500 };
  const state = (values: readonly unknown[] | undefined) => ({ status: values?.[2], attempts: values?.[3], nextRetryAt: values?.[4] });

  it('both kinds reach the account sender and are written sent', async () => {
    for (const [kind, payload, to] of [
      [OWNERSHIP_KIND, ownership('previous_owner'), PREVIOUS_ADDRESS],
      [OWNERSHIP_KIND, ownership('new_owner'), NEXT_ADDRESS],
      [TELEGRAM_MOVED_KIND, moved(), PREVIOUS_ADDRESS],
    ] as const) {
      const t = through(kind, payload);
      expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
      expect(t.mail.sent.map((m) => m.to)).toEqual([to]);
      expect(state(t.writes[0])).toMatchObject({ status: 'sent', attempts: 1 });
    }
  });

  it('SMTP down: the row stays pending with a backoff', async () => {
    const t = through(OWNERSHIP_KIND, ownership('previous_owner'), { failures: [temporary()] });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    const retry = state(t.writes[0]);
    expect(retry).toMatchObject({ status: 'pending', attempts: 1 });
    expect((retry.nextRetryAt as Date).getTime()).toBeGreaterThan(NOW);
  });

  it('a recipient that is gone: written expired, no attempt counted, logged by kind and reason only', async () => {
    const t = through(TELEGRAM_MOVED_KIND, moved(), { world: { accounts: {} } });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(state(t.writes[0])).toMatchObject({ status: 'expired', attempts: 0 });
    expect(t.mail.tried).toEqual([]);
    expect(t.logger.lines.find((l) => l.event === 'notifier.cancelled')?.fields).toMatchObject({ reason: 'recipient_gone', kind: 'telegram_moved_letter' });
  });

  it('no account sender here: the row waits for another instance, no attempt counted', async () => {
    const t = through(OWNERSHIP_KIND, ownership('new_owner'), { account: false });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(state(t.writes[0])).toEqual({ status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(t.mail.tried).toEqual([]);
  });

  it('a row that does not match its kind is unreadable: failed at once, never sent', async () => {
    for (const [kind, payload] of [
      [OWNERSHIP_KIND, { ...ownership('previous_owner'), email: PREVIOUS_ADDRESS }],
      [OWNERSHIP_KIND, moved()],
      [TELEGRAM_MOVED_KIND, { ...moved(), telegramId: '42' }],
      [TELEGRAM_MOVED_KIND, ownership('new_owner')],
    ] as const) {
      const t = through(kind, payload);
      expect(await t.consumer.process(encodeClaim(claim))).toBe('unreadable');
      expect(state(t.writes[0]).status).toBe('failed');
      expect(t.mail.tried).toEqual([]);
    }
  });

  it('the log carries ids of the row and codes only: never an address, a name, the company or a user id', async () => {
    const runs = [
      through(OWNERSHIP_KIND, ownership('previous_owner'), { failures: [temporary()] }),
      through(OWNERSHIP_KIND, ownership('new_owner')),
      through(OWNERSHIP_KIND, ownership('previous_owner'), { world: { accounts: {} } }),
      through(TELEGRAM_MOVED_KIND, moved()),
      through(TELEGRAM_MOVED_KIND, { ...moved(), telegramId: '42' }),
    ];
    for (const run of runs) await run.consumer.process(encodeClaim(claim));
    const logged = JSON.stringify(runs.flatMap((run) => run.logger.lines));
    expect(logged).toContain('77');
    for (const secret of [PREVIOUS_ADDRESS, NEXT_ADDRESS, 'secret', 'Иван', 'Мария', COMPANY, PREVIOUS, NEXT, STRANGER]) expect(logged).not.toContain(secret);
  });
});
