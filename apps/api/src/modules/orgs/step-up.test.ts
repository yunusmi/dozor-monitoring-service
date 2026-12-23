// Unit tests of the hardening of the ownership transfer (T-420) without a database: the request shape, which factor is asked, the
// refusals and their fields, the letters of the outbox. The step-up against real credentials and the outbox in the transaction of the
// transfer: transfer.integration.ts.
import 'reflect-metadata';
import { TransferOwnershipRequest } from '@dozor/contracts/orgs';
import type { TenantScope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import type { ApiModels } from '../../app/tokens.ts';
import { apiModule, orgsProviders } from './module.ts';
import { OutboxOwnershipMail, OWNERSHIP_EMAIL_KIND, OWNERSHIP_MAIL, ownershipLetters, ownershipLocale, ownershipPayload, type OwnershipMail } from './ownership-mail.ts';
import { factorMismatch, proofOf, wrongPassword } from './step-up.ts';
import { targetWithoutSecondFactor } from './transfer.controller.ts';

const USER = '0190a0b0-0000-7000-8000-000000000001';

describe('the request of a transfer (T-420): exactly one factor', () => {
  const parse = (body: unknown) => TransferOwnershipRequest.safeParse(body);
  it('one of password, code, backup code goes through', () => {
    expect(parse({ user_id: USER, current_password: 'x' }).success).toBe(true);
    expect(parse({ user_id: USER, code: '123456' }).success).toBe(true);
    expect(parse({ user_id: USER, backup_code: 'abcd-efgh' }).success).toBe(true);
  });
  it('none, two, or a malformed one is refused, the missing factor on body.current_password', () => {
    const none = parse({ user_id: USER });
    expect(none.success).toBe(false);
    expect(none.error?.issues[0]?.path).toEqual(['current_password']);
    expect(parse({ user_id: USER, current_password: 'x', code: '123456' }).success).toBe(false);
    expect(parse({ user_id: USER, code: '123456', backup_code: 'abcd-efgh' }).success).toBe(false);
    expect(parse({ user_id: USER, current_password: '' }).success).toBe(false);
    expect(parse({ user_id: USER, current_password: 'x'.repeat(257) }).success).toBe(false);
    expect(parse({ user_id: USER, code: '12345' }).success).toBe(false);
    expect(parse({ user_id: USER, code: '12345a' }).success).toBe(false);
    expect(parse({ user_id: USER, backup_code: 'abc' }).success).toBe(false);
    expect(parse({ user_id: USER, backup_code: 'a'.repeat(33) }).success).toBe(false);
    expect(parse({ user_id: USER, code: null }).success).toBe(false);
    expect(parse({ user_id: USER, current_password: 'x', extra: 1 }).success).toBe(false);
  });
});

describe('step-up: which factor (T-420)', () => {
  it('proofOf takes exactly one, else null (fail closed even if the contract let two through)', () => {
    expect(proofOf({ current_password: 'pw' })).toEqual({ kind: 'password', value: 'pw' });
    expect(proofOf({ code: '123456' })).toEqual({ kind: 'code', value: '123456' });
    expect(proofOf({ backup_code: 'abcd-efgh' })).toEqual({ kind: 'backup_code', value: 'abcd-efgh' });
    expect(proofOf({})).toBeNull();
    expect(proofOf({ current_password: undefined, code: undefined })).toBeNull();
    expect(proofOf({ current_password: 'pw', code: '123456' })).toBeNull();
    expect(proofOf({ current_password: 'pw', code: '123456', backup_code: 'abcd-efgh' })).toBeNull();
    // An empty password is still a given factor (the contract refuses it; here it would only fail the check).
    expect(proofOf({ current_password: '' })).toEqual({ kind: 'password', value: '' });
  });

  it('second factor on: a password never stands in for it (409 on body.code); off: a code is refused on its own field', () => {
    expect(factorMismatch(true, { kind: 'code', value: '1' })).toBeNull();
    expect(factorMismatch(true, { kind: 'backup_code', value: '1' })).toBeNull();
    expect(factorMismatch(false, { kind: 'password', value: '1' })).toBeNull();
    const onWithPassword = factorMismatch(true, { kind: 'password', value: '1' });
    expect([onWithPassword?.code, onWithPassword?.status, onWithPassword?.field]).toEqual(['invalid_state', 409, 'body.code']);
    const offWithCode = factorMismatch(false, { kind: 'code', value: '1' });
    expect([offWithCode?.code, offWithCode?.status, offWithCode?.field]).toEqual(['invalid_state', 409, 'body.code']);
    const offWithBackup = factorMismatch(false, { kind: 'backup_code', value: '1' });
    expect([offWithBackup?.code, offWithBackup?.status, offWithBackup?.field]).toEqual(['invalid_state', 409, 'body.backup_code']);
  });

  it('the refusals: a wrong password is 403 on body.current_password (never the 401 of a lost session); a target without 2FA is 409', () => {
    const wrong = wrongPassword();
    expect([wrong.code, wrong.status, wrong.field]).toEqual(['invalid_credentials', 403, 'body.current_password']);
    const target = targetWithoutSecondFactor();
    // Not the 403 of the pipeline: the web sends a person with a 403 mfa_required to their own 2FA setup.
    expect([target.code, target.status, target.field]).toEqual(['mfa_required', 409, 'body.user_id']);
  });

  it('the route opens the tenant scope with app.user_id (the owner\'s own credentials are read in it)', () => {
    const route = collectRoutes([apiModule]).find((r) => r.endpoint.id === 'orgs.transferOwnership');
    expect(route?.accountRows).toBe(true);
  });
});

describe('the letters of a transfer (T-420)', () => {
  const PREVIOUS = '0190a0b0-0000-7000-8000-00000000000a';
  const NEXT = '0190a0b0-0000-7000-8000-00000000000b';

  it('one letter per owner, each in the language of their account; anything but en is ru', () => {
    expect(ownershipLetters({ userId: PREVIOUS, locale: 'en' }, { userId: NEXT, locale: 'ru' })).toEqual([
      { recipient: 'previous_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'en' },
      { recipient: 'new_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'ru' },
    ]);
    for (const value of ['ru', 'EN', 'de', '', null, undefined, 1]) expect(ownershipLocale(value), String(value)).toBe('ru');
    expect(ownershipLocale('en')).toBe('en');
  });

  it('the payload has exactly the ids, the recipient and the language: no address, no name', () => {
    const [letter] = ownershipLetters({ userId: PREVIOUS, locale: 'ru' }, { userId: NEXT, locale: 'en' });
    if (letter === undefined) throw new Error('no letter');
    const payload = ownershipPayload(letter);
    expect(Object.keys(payload).sort()).toEqual(['locale', 'newOwnerId', 'previousOwnerId', 'recipient', 'v']);
    expect(payload).toEqual({ v: 1, recipient: 'previous_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'ru' });
  });

  it('the outbox mail writes one row per letter in the scope it is given (the transaction of the transfer)', async () => {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const scope = {
      orgId: '0190a0b0-0000-7000-8000-0000000000cc',
      query: (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        return Promise.resolve([]);
      },
    } as unknown as TenantScope<ApiModels>;
    await new OutboxOwnershipMail().deliver(scope, ownershipLetters({ userId: PREVIOUS, locale: 'ru' }, { userId: NEXT, locale: 'en' }));
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toBe(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, '${OWNERSHIP_EMAIL_KIND}', $2::jsonb)`);
      expect(q.params[0]).toBe('0190a0b0-0000-7000-8000-0000000000cc');
    }
    expect(queries.map((q) => JSON.parse(String(q.params[1])) as unknown)).toEqual([
      { v: 1, recipient: 'previous_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'ru' },
      { v: 1, recipient: 'new_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'en' },
    ]);
  });

  it('a failing insert fails the delivery (the transfer then rolls back)', async () => {
    const scope = { orgId: 'o', query: () => Promise.reject(new Error('check violated')) } as unknown as TenantScope<ApiModels>;
    await expect(new OutboxOwnershipMail().deliver(scope, ownershipLetters({ userId: PREVIOUS, locale: 'ru' }, { userId: NEXT, locale: 'ru' }))).rejects.toThrow('check violated');
  });

  it('the module provides the outbox mail by default and a test mail when given', () => {
    const base = { previewEmail: 'full', mfaSwitch: 'own_second_factor' } as const;
    const provider = (providers: ReturnType<typeof orgsProviders>) => providers.find((p) => typeof p === 'object' && 'provide' in p && p.provide === OWNERSHIP_MAIL);
    expect(provider(orgsProviders(base))).toMatchObject({ useClass: OutboxOwnershipMail });
    const mine: OwnershipMail = { deliver: () => Promise.resolve() };
    expect(provider(orgsProviders({ ...base, ownershipMail: mine }))).toMatchObject({ useValue: mine });
  });
});
