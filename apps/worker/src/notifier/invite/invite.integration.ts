// Invite mail (T-251) against the database of the slot (DOZOR_IT_SLOT): the row the API writes (an invite and its invite_email outbox row
// in one transaction) is sent by the real relay, take and sender; while the mail server is down the row waits with the backoff of the
// outbox and the letter leaves at the next attempt; a resend makes the older row expire unsent. Two consumers get every claim twice. The
// broker is replaced by a list, the mailer by a recorder that can be down. The payload is built as orgs/invite-delivery.ts invitePayload
// builds it (orgs.test.ts of the API pins that function to payload.ts).
import { randomBytes, randomUUID } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { issueToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import { type MailMessage, MailerError, type SendResult } from '@dozor/mailer/mailer';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { DeliveryConsumer, type MessageHandler } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { OutboxRelay } from '../core/relay.ts';
import { InviteMailSender } from './mail.ts';

let app: App;
let system: System;
const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const PUBLIC_URL = 'https://app.example.test';
const DAY = 86_400_000;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

beforeEach(async () => {
  // Rows of earlier tests and runs in this slot are final: the relay of a test sees only its own.
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
});

interface Letter {
  readonly token: string;
  readonly outboxId: string;
}

/** As the API writes it (invites.controller.ts + invite-delivery.ts): the invite (new, or replaced with the same id) and its row, one transaction. */
async function writeInvite(c: Company, inviteId: string, address: string): Promise<Letter> {
  const issued = issueToken('invite');
  const sealed = encrypt(keyring, { purpose: 'invite-token', orgId: c.orgId, inviteId }, issued.token).toString('base64');
  const outboxId = await app.tenant(c.orgId, async ({ query }) => {
    await query('DELETE FROM invites WHERE org_id = $1 AND id = $2', [c.orgId, inviteId]);
    await query("INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, token_hash, expires_at) VALUES ($1, $2, $3, 'viewer', 'all', '{}', $4, $5)", [
      c.orgId,
      inviteId,
      address,
      issued.hash,
      new Date(Date.now() + 7 * DAY),
    ]);
    const [row] = await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2::jsonb) RETURNING id", [
      c.orgId,
      JSON.stringify({ v: 1, inviteId, locale: 'ru', token: sealed }),
    ]);
    return String(row?.['id']);
  });
  return { token: issued.token.expose(), outboxId };
}

/** One relay whose publishes are kept, two consumers that each process every claim twice; `down` makes the mail server fail. */
function instances() {
  const sent: MailMessage[] = [];
  const logger = memoryLogger();
  const server = { down: false, tries: 0 };
  const mailer = {
    send: (message: MailMessage): Promise<SendResult> => {
      server.tries += 1;
      if (server.down) return Promise.reject(new MailerError('timeout', { outcome: 'temporary', stage: 'connect' }));
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
    },
  };
  const consumer = () => {
    const fail: MessageHandler = { handle: () => Promise.resolve({ kind: 'failed', reason: 'not_here' }) };
    return new DeliveryConsumer({
      system,
      broker: { onConnect: () => undefined },
      logger,
      handlers: { fanout: fail, channels: {}, invite: new InviteMailSender({ app, mailer, keyring, publicUrl: PUBLIC_URL, messageIdDomain: 'notify.example.test' }) },
    });
  };
  const consumers = [consumer(), consumer()];
  const bodies: Buffer[] = [];
  const relay = new OutboxRelay({
    system,
    logger,
    broker: {
      connected: true,
      publish: (messages) => {
        for (const message of messages) bodies.push(message.body);
        return Promise.resolve();
      },
    },
  });
  /** One relay pass and every claim it published, twice on each consumer at once. */
  async function pass(): Promise<void> {
    await relay.tick();
    const batch = bodies.splice(0);
    await Promise.all(batch.flatMap((body) => consumers.flatMap((one) => [one.process(body), one.process(body)])));
  }
  return { sent, logger, server, pass };
}

const rowOf = async (c: Company, id: string): Promise<{ status: unknown; attempts: unknown; due: boolean }> => {
  const [row] = await app.tenant(c.orgId, async ({ query }) =>
    query('SELECT status, attempts, next_retry_at <= now() AS due FROM outbox WHERE org_id = $1 AND id = $2', [c.orgId, id]),
  );
  return { status: row?.['status'], attempts: row?.['attempts'], due: row?.['due'] === true };
};

/**
 * The backoff is over: what the clock would do, written as the relay's role (which may not write created_at). The attempt and its
 * end move back by the delay and 5 s: core decideSend computes the end of a wait from last_attempt_at + retry_delay_ms and writes it
 * back over next_retry_at, so moving next_retry_at alone keeps the row waiting. The first delay is 30 s, so the attempt stays within
 * CLOCK_SKEW_MS (60 s) of created_at and core sees no clock jump.
 */
const backoffOver = (id: string): Promise<unknown> =>
  system.system(async ({ query }) =>
    query(
      `UPDATE outbox SET last_attempt_at = last_attempt_at - shift, next_retry_at = next_retry_at - shift
         FROM (SELECT interval '1 millisecond' * (retry_delay_ms + 5000) AS shift FROM outbox WHERE id = $1) AS moved
        WHERE id = $1`,
      [id],
    ),
  );

describe('invite mail through the outbox', () => {
  it('SMTP down at invite time: the row waits with a backoff, the letter leaves at the next attempt, once', async () => {
    const c = await createCompany(app, 0);
    const address = `invitee-${randomUUID().slice(0, 8)}@example.test`;
    const letter = await writeInvite(c, uuidv7(), address);
    const run = instances();
    run.server.down = true;
    await run.pass();
    expect(run.sent).toEqual([]);
    // exactly one consumer took the claim: one attempt, counted; the next one is later
    expect(run.server.tries).toBe(1);
    expect(await rowOf(c, letter.outboxId)).toEqual({ status: 'pending', attempts: 1, due: false });
    // nothing is claimed before the backoff is over
    await run.pass();
    expect(run.server.tries).toBe(1);
    run.server.down = false;
    await backoffOver(letter.outboxId);
    await run.pass();
    expect(run.sent.map((m) => m.to)).toEqual([address]);
    expect(run.sent[0]?.kind).toBe('invite');
    expect(run.sent[0]?.messageId).toBe(`<dozor-${letter.outboxId}@notify.example.test>`);
    expect(run.sent[0]?.text).toContain(`${PUBLIC_URL}/invites/accept#token=${letter.token}`);
    expect(run.sent[0]?.text).toContain('«Worker IT»');
    expect(await rowOf(c, letter.outboxId)).toMatchObject({ status: 'sent', attempts: 2 });
    // the log carries ids and codes only
    const logged = JSON.stringify(run.logger.lines);
    for (const secret of [address, letter.token, '/invites/accept', 'Worker IT']) expect(logged).not.toContain(secret);
  });

  it('a resend before the letter left: the older row expires unsent, the new token is the only one mailed', async () => {
    const c = await createCompany(app, 0);
    const address = `invitee-${randomUUID().slice(0, 8)}@example.test`;
    const inviteId = uuidv7();
    const first = await writeInvite(c, inviteId, address);
    const second = await writeInvite(c, inviteId, address);
    const run = instances();
    await run.pass();
    expect(run.sent.map((m) => m.to)).toEqual([address]);
    expect(run.sent[0]?.text).toContain(second.token);
    expect(run.sent[0]?.text).not.toContain(first.token);
    expect(await rowOf(c, first.outboxId)).toMatchObject({ status: 'expired', attempts: 0 });
    expect(await rowOf(c, second.outboxId)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(run.logger.lines.some((line) => line.event === 'notifier.cancelled' && line.fields['reason'] === 'invite_replaced')).toBe(true);
  });

  it('a revoked invite gets no letter', async () => {
    const c = await createCompany(app, 0);
    const inviteId = uuidv7();
    const letter = await writeInvite(c, inviteId, `invitee-${randomUUID().slice(0, 8)}@example.test`);
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM invites WHERE org_id = $1 AND id = $2', [c.orgId, inviteId]));
    const run = instances();
    await run.pass();
    expect(run.sent).toEqual([]);
    expect(await rowOf(c, letter.outboxId)).toMatchObject({ status: 'expired', attempts: 0 });
    expect(run.logger.lines.some((line) => line.event === 'notifier.cancelled' && line.fields['reason'] === 'invite_gone')).toBe(true);
  });

  it('rows of another company naming a LIVE invite of company A send nothing and leave the invite alone', async () => {
    const c = await createCompany(app, 0);
    const other = await createCompany(app, 0);
    const inviteId = uuidv7();
    const address = `invitee-${randomUUID().slice(0, 8)}@example.test`;
    const letter = await writeInvite(c, inviteId, address);
    // A's own row is done already (its letter is not what this test is about); A's invite stays pending and valid
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE id = $1", [letter.outboxId]));
    const [sealedForA] = await app.tenant(c.orgId, async ({ query }) => query("SELECT payload->>'token' AS token FROM outbox WHERE org_id = $1 AND id = $2", [c.orgId, letter.outboxId]));
    const inviteOfA = async (): Promise<Record<string, unknown> | undefined> => {
      const [row] = await app.tenant(c.orgId, async ({ query }) => query('SELECT accepted_at, token_hash FROM invites WHERE org_id = $1 AND id = $2', [c.orgId, inviteId]));
      return row;
    };
    const before = await inviteOfA();
    const rowOfB = async (token: string): Promise<string> => {
      const [row] = await app.tenant(other.orgId, async ({ query }) =>
        query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2::jsonb) RETURNING id", [other.orgId, JSON.stringify({ v: 1, inviteId, locale: 'en', token })]),
      );
      return String(row?.['id']);
    };
    // The invite is read first, in B's transaction (mail.ts), and B does not see A's invite, so neither row opens its token:
    // 1) A's sealed token copied into a row of B;
    // 2) a token sealed for B that names A's invite id.
    const replayed = await rowOfB(String(sealedForA?.['token']));
    const sealedForB = encrypt(keyring, { purpose: 'invite-token', orgId: other.orgId, inviteId }, issueToken('invite').token).toString('base64');
    const named = await rowOfB(sealedForB);
    const run = instances();
    await run.pass();
    expect(run.sent).toEqual([]);
    expect(run.server.tries).toBe(0);
    expect(await rowOf(other, replayed)).toMatchObject({ status: 'expired', attempts: 0 });
    expect(await rowOf(other, named)).toMatchObject({ status: 'expired', attempts: 0 });
    const cancelled = (id: string): boolean => run.logger.lines.some((line) => line.event === 'notifier.cancelled' && line.fields['outboxId'] === id && line.fields['reason'] === 'invite_gone');
    expect(cancelled(replayed)).toBe(true);
    expect(cancelled(named)).toBe(true);
    // 3) B has an invite of its own under the same id (the key is (org_id, id)): A's sealed token copied into a row of B now meets an
    // invite, and the envelope, bound to A, does not open in B: the row fails at once, nothing is sent and B's invite is not mailed.
    const ownOfB = await writeInvite(other, inviteId, `invitee-${randomUUID().slice(0, 8)}@example.test`);
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE id = $1", [ownOfB.outboxId]));
    const replayedOnB = await rowOfB(String(sealedForA?.['token']));
    await run.pass();
    expect(run.sent).toEqual([]);
    expect(run.server.tries).toBe(0);
    expect(await rowOf(other, replayedOnB)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(
      run.logger.lines.some((line) => line.event === 'notifier.attempt_failed' && line.fields['outboxId'] === replayedOnB && line.fields['reason'] === 'token_unreadable'),
    ).toBe(true);
    // A's invite is untouched: still there, not accepted, the same hash
    const after = await inviteOfA();
    expect(after?.['accepted_at']).toBeNull();
    expect(after?.['token_hash']).toBeTruthy();
    expect(after?.['token_hash']).toEqual(before?.['token_hash']);
    expect(JSON.stringify(run.logger.lines)).not.toContain(address);
  });
});
