// The token of a URL import is not part of the Idempotency-Key request hash (T-319, app/idempotency.ts UNHASHED_BODY_FIELDS): the seam
// replaces exactly that field of exactly these routes, and everything else of the request still changes the hash.
import { randomBytes } from 'node:crypto';
import { importsApply, importsDryRun } from '@dozor/contracts/imports';
import { idempotencyMac } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { describe, expect, it } from 'vitest';
import { canonicalJson, hashedBody, requestHash, sha256, UNHASHED_VALUE, unhashedFields } from '../../app/idempotency.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);

const params = { source: 'grafana' };
const query = {};
const hashOf = (endpointId: string, body: unknown): string => requestHash(keyring, endpointId, { params, query, body }).stored.toString('hex');
const url = 'https://grafana.example.com';

describe('the token of an import is not in the request hash', () => {
  it('names the token field of both imports routes, a field their contract has (a rename of the field breaks this test)', () => {
    for (const endpoint of [importsApply, importsDryRun]) {
      expect(unhashedFields(endpoint.id)).toEqual(['token']);
      // The body is a strict object: an unknown key would be refused, so `token` is a field of the contract.
      expect(endpoint.body.safeParse({ url, token: 't0ken' }).success).toBe(true);
      expect(endpoint.body.safeParse({ url, tokenX: 't0ken' }).success).toBe(false);
    }
  });

  it('two tokens give one hash; the stored hash is the one of the body with the marker, never of the token', () => {
    const one = hashOf(importsApply.id, { url, token: 'glsa_first_secret' });
    const two = hashOf(importsApply.id, { url, token: 'glsa_second_secret' });
    expect(one).toBe(two);
    const marked = canonicalJson({ endpoint: importsApply.id, params, query, body: { url, token: UNHASHED_VALUE } });
    expect(one).toBe(idempotencyMac(keyring, marked).toString('hex'));
    const withToken = canonicalJson({ endpoint: importsApply.id, params, query, body: { url, token: 'glsa_first_secret' } });
    expect(one).not.toBe(idempotencyMac(keyring, withToken).toString('hex'));
    // Keyed (T-173): not even the bare hash of the body with the marker.
    expect(one).not.toBe(sha256(marked).toString('hex'));
  });

  it('everything else still counts: the url, the file, the params, the endpoint, and whether a token was sent', () => {
    const base = hashOf(importsApply.id, { url, token: 'a' });
    expect(hashOf(importsApply.id, { url: 'https://other.example.com', token: 'a' })).not.toBe(base);
    expect(hashOf(importsApply.id, { url })).not.toBe(base);
    expect(hashOf(importsApply.id, { file: '{}' })).not.toBe(hashOf(importsApply.id, { file: '{"a":1}' }));
    expect(requestHash(keyring, importsApply.id, { params: { source: 'prometheus' }, query, body: { url, token: 'a' } }).stored.toString('hex')).not.toBe(base);
    expect(hashOf(importsDryRun.id, { url, token: 'a' })).not.toBe(base);
  });

  it('another endpoint, or a token field of another endpoint, is hashed exactly as sent', () => {
    expect(unhashedFields('services.create')).toEqual([]);
    expect(hashOf('services.create', { name: 'x', token: 'a' })).not.toBe(hashOf('services.create', { name: 'x', token: 'b' }));
    const body = { name: 'x', token: 'a' };
    expect(hashedBody('services.create', body)).toBe(body);
    // An id that is a key of Object.prototype is not a listed endpoint.
    expect(unhashedFields('constructor')).toEqual([]);
    expect(unhashedFields('__proto__')).toEqual([]);
  });

  it('only the listed key is replaced: other keys, nested tokens, a body that is not an object and the caller object stay as they are', () => {
    const body = { url, token: 'secret', nested: { token: 'inner' } };
    expect(hashedBody(importsApply.id, body)).toEqual({ url, token: UNHASHED_VALUE, nested: { token: 'inner' } });
    expect(body.token).toBe('secret');
    expect(hashedBody(importsApply.id, { url })).toEqual({ url });
    expect(hashedBody(importsApply.id, undefined)).toBeUndefined();
    expect(hashedBody(importsApply.id, null)).toBeNull();
    expect(hashedBody(importsApply.id, ['token'])).toEqual(['token']);
    expect(hashedBody(importsApply.id, 'token')).toBe('token');
    // A token inherited from a prototype is not an own key of the body: nothing is added.
    const inherited = Object.create({ token: 'proto' }) as Record<string, unknown>;
    inherited['url'] = url;
    expect(hashedBody(importsApply.id, inherited)).toEqual({ url });
  });

  it('whatever the value of the token (empty, not a string), it is the marker', () => {
    const marker = hashOf(importsApply.id, { url, token: UNHASHED_VALUE });
    for (const token of ['', 'x'.repeat(4096), 123, null, { a: 1 }]) expect(hashOf(importsApply.id, { url, token })).toBe(marker);
  });
});
