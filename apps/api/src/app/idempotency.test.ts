// No password or second-factor code reaches the stored Idempotency-Key request hash (T-420, UNHASHED_BODY_FIELDS): the transfer of the
// ownership (its step-up factor) and the password change (both passwords). Everything else of those requests still counts.
import { randomBytes } from 'node:crypto';
import { mePasswordChange } from '@dozor/contracts/me';
import { orgsTransferOwnership } from '@dozor/contracts/orgs';
import { idempotencyMac } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { canonicalJson, requestHash, UNHASHED_VALUE, unhashedFields } from './idempotency.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const params = { org: '0190a0b0-0000-7000-8000-0000000000cc' };
const query = {};
const USER = '0190a0b0-0000-7000-8000-000000000001';
const OTHER = '0190a0b0-0000-7000-8000-000000000002';
const hashOf = (endpointId: string, body: unknown): string => requestHash(keyring, endpointId, { params, query, body }).stored.toString('hex');
const transfer = orgsTransferOwnership.id;

describe('the factor of a transfer is not in the request hash (T-420)', () => {
  it('names the three factor fields, fields the contract has (a rename breaks this test)', () => {
    expect(unhashedFields(transfer)).toEqual(['current_password', 'code', 'backup_code']);
    for (const body of [{ user_id: USER, current_password: 'pw' }, { user_id: USER, code: '123456' }, { user_id: USER, backup_code: 'abcd-efgh' }]) {
      expect(orgsTransferOwnership.body.safeParse(body).success).toBe(true);
    }
  });

  it('two transfers differing only in the value of the factor hash the same', () => {
    expect(hashOf(transfer, { user_id: USER, current_password: 'first secret' })).toBe(hashOf(transfer, { user_id: USER, current_password: 'second secret' }));
    expect(hashOf(transfer, { user_id: USER, code: '123456' })).toBe(hashOf(transfer, { user_id: USER, code: '654321' }));
    expect(hashOf(transfer, { user_id: USER, backup_code: 'aaaa-bbbb' })).toBe(hashOf(transfer, { user_id: USER, backup_code: 'cccc-dddd' }));
  });

  it('the stored hash is the one of the body with the marker: it does not change with the password and is never the hash of it', () => {
    const stored = hashOf(transfer, { user_id: USER, current_password: 'correct horse battery staple' });
    const marked = canonicalJson({ endpoint: transfer, params, query, body: { user_id: USER, current_password: UNHASHED_VALUE } });
    expect(stored).toBe(idempotencyMac(keyring, marked).toString('hex'));
    const plain = canonicalJson({ endpoint: transfer, params, query, body: { user_id: USER, current_password: 'correct horse battery staple' } });
    expect(stored).not.toBe(idempotencyMac(keyring, plain).toString('hex'));
    for (const password of ['', 'x', 'x'.repeat(256), 'другой пароль']) expect(hashOf(transfer, { user_id: USER, current_password: password })).toBe(stored);
  });

  it('the target and which factor was sent still count', () => {
    const base = hashOf(transfer, { user_id: USER, current_password: 'pw' });
    expect(hashOf(transfer, { user_id: OTHER, current_password: 'pw' })).not.toBe(base);
    expect(hashOf(transfer, { user_id: USER, code: '123456' })).not.toBe(base);
    expect(hashOf(transfer, { user_id: USER, backup_code: 'abcd-efgh' })).not.toBe(hashOf(transfer, { user_id: USER, code: '123456' }));
  });
});

describe('the passwords of a password change are not in the request hash (T-420)', () => {
  const change = mePasswordChange.id;
  it('names both password fields of the contract', () => {
    expect(unhashedFields(change)).toEqual(['current_password', 'password']);
    expect(mePasswordChange.body.safeParse({ current_password: 'old one', password: 'a new long password 1' }).success).toBe(true);
  });

  it('the stored hash does not change with either password', () => {
    const one = hashOf(change, { current_password: 'old secret 1', password: 'new secret long 1' });
    expect(hashOf(change, { current_password: 'old secret 2', password: 'new secret long 2' })).toBe(one);
    const marked = canonicalJson({ endpoint: change, params, query, body: { current_password: UNHASHED_VALUE, password: UNHASHED_VALUE } });
    expect(one).toBe(idempotencyMac(keyring, marked).toString('hex'));
  });
});
