// startNotifier passes the letters of invites (T-251) and the account notices (T-427, wired by T-430) to its delivery consumer: a taken row
// of kind invite_email reaches `inviteMail`, ownership_email and telegram_moved_email reach `accountMail`; without the handler the row waits
// for an instance that has it (no attempt counted, notifier.no_sender). Fake database and broker; the real consumer of the notifier.
import { afterEach, describe, expect, it } from 'vitest';
import { OWNERSHIP_KIND, TELEGRAM_MOVED_KIND } from '../account/payload.ts';
import { INVITE_KIND } from '../invite/payload.ts';
import type { AccountHandler, DeliveryOutcome, InviteHandler, TakenAccountRow, TakenInviteRow } from './consumer.ts';
import { fakeQuery, fakeSavepointTenant, fakeSystem, memoryLogger } from './fakes.test-support.ts';
import { type NotifierDeps, type RunningNotifier, startNotifier } from './index.ts';
import { INTERIM_NOTIFIER_POLICY, NO_SENDER_WAIT_MS } from './params.ts';
import { INTERIM_PERSON_NOTICE_POLICY } from '../oncall/params.ts';
import { encodeClaim } from './topology.ts';

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const PREVIOUS = '01890000-0000-7000-8000-0000000000b1';
const NEXT = '01890000-0000-7000-8000-0000000000b2';
const INVITE = '01890000-0000-7000-8000-0000000000c1';

const ownership = { v: 1, recipient: 'previous_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'ru' };
const moved = { v: 1, userId: PREVIOUS, locale: 'en' };
const invite = { v: 1, inviteId: INVITE, locale: 'ru', token: 'QUJDRA==' };

const claim = { v: 1 as const, orgId: ORG, id: '77', claimedAt: NOW - 500, leaseUntil: NOW + 59_500 };

/** A handler that keeps the rows it got and answers `sent`. */
class Recorder<Row> {
  readonly rows: Row[] = [];

  handle(row: Row): Promise<DeliveryOutcome> {
    this.rows.push(row);
    return Promise.resolve({ kind: 'sent' });
  }
}

const running: RunningNotifier[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((notifier) => notifier.stop(0)));
});

/** startNotifier on a database with one taken row of `kind`; `mail` are the optional handlers given to it. */
function notifierWith(kind: string, payload: unknown, mail: Pick<NotifierDeps, 'accountMail' | 'inviteMail'>) {
  const writes: (readonly unknown[])[] = [];
  const { query } = fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql.includes('RETURNING kind, payload'))
        return [{ kind, payload, attempts: 0, max_attempts: 5, created_at: new Date(NOW - 1000), due_at: null }];
      if (sql.includes('RETURNING 1 AS written')) {
        writes.push(values);
        return [{ written: 1 }];
      }
      return undefined;
    },
  );
  const logger = memoryLogger();
  const notifier = startNotifier({
    app: fakeSavepointTenant(query),
    system: fakeSystem(query),
    broker: { onConnect: () => undefined, publish: () => Promise.reject(new Error('not used here')), connected: false },
    logger,
    policy: INTERIM_NOTIFIER_POLICY,
    notices: INTERIM_PERSON_NOTICE_POLICY,
    senders: {},
    relay: false,
    ...mail,
  });
  running.push(notifier);
  return { notifier, writes, logger };
}

const state = (values: readonly unknown[] | undefined) => ({ status: values?.[2], attempts: values?.[3], nextRetryAt: values?.[4] });
const waiting = { status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) };

describe('startNotifier: the account notices (T-430)', () => {
  it('ownership_email and telegram_moved_email reach the given accountMail and are written sent', async () => {
    for (const [kind, payload, message] of [
      [OWNERSHIP_KIND, ownership, 'ownership_letter'],
      [TELEGRAM_MOVED_KIND, moved, 'telegram_moved_letter'],
    ] as const) {
      const account = new Recorder<TakenAccountRow>();
      const letters = new Recorder<TakenInviteRow>();
      const t = notifierWith(kind, payload, { accountMail: account satisfies AccountHandler, inviteMail: letters satisfies InviteHandler });
      expect(await t.notifier.consumer.process(encodeClaim(claim))).toBe('done');
      expect(account.rows).toHaveLength(1);
      expect(account.rows[0]).toMatchObject({ id: '77', orgId: ORG, message: { kind: message, payload } });
      expect(letters.rows).toEqual([]);
      expect(state(t.writes[0])).toMatchObject({ status: 'sent', attempts: 1 });
      expect(t.logger.events()).not.toContain('notifier.no_sender');
    }
  });

  it('without accountMail (left out or null) the row waits for another instance: no attempt counted, notifier.no_sender', async () => {
    for (const mail of [{}, { accountMail: null }, { accountMail: null, inviteMail: new Recorder<TakenInviteRow>() }]) {
      for (const [kind, payload] of [
        [OWNERSHIP_KIND, ownership],
        [TELEGRAM_MOVED_KIND, moved],
      ] as const) {
        const t = notifierWith(kind, payload, mail);
        expect(await t.notifier.consumer.process(encodeClaim(claim))).toBe('done');
        expect(state(t.writes[0])).toEqual(waiting);
        expect(t.logger.lines.find((line) => line.event === 'notifier.no_sender')?.fields).toMatchObject({ outboxId: '77', channel: null });
        if ('inviteMail' in mail) expect(mail.inviteMail.rows).toEqual([]);
      }
    }
  });
});

describe('startNotifier: the letters of invites (T-251)', () => {
  it('invite_email reaches the given inviteMail, never accountMail', async () => {
    const account = new Recorder<TakenAccountRow>();
    const letters = new Recorder<TakenInviteRow>();
    const t = notifierWith(INVITE_KIND, invite, { accountMail: account, inviteMail: letters });
    expect(await t.notifier.consumer.process(encodeClaim(claim))).toBe('done');
    expect(letters.rows).toHaveLength(1);
    expect(letters.rows[0]).toMatchObject({ id: '77', orgId: ORG, message: { kind: 'invite_letter', payload: invite } });
    expect(account.rows).toEqual([]);
    expect(state(t.writes[0])).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('without inviteMail (left out or null) the row waits for another instance, also when accountMail is there', async () => {
    for (const mail of [{}, { inviteMail: null }, { inviteMail: null, accountMail: new Recorder<TakenAccountRow>() }]) {
      const t = notifierWith(INVITE_KIND, invite, mail);
      expect(await t.notifier.consumer.process(encodeClaim(claim))).toBe('done');
      expect(state(t.writes[0])).toEqual(waiting);
      expect(t.logger.events()).toContain('notifier.no_sender');
      if ('accountMail' in mail) expect(mail.accountMail.rows).toEqual([]);
    }
  });
});
