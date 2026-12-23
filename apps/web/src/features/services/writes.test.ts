// T-389: the rules behind deleting and the address per environment, without a screen.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { addressProblem, outcomeUnknown, readDeleteProblem, readSetEnvProblem } from './logic';
import { leaveNotice, NOTICE_TTL_MS, takeNotice } from './notice';
import { parseNoContent } from './source';

const api = (status: number, code: ConstructorParameters<typeof ApiError>[0]['code'], extra: { field?: string; mayHaveBeenApplied?: boolean } = {}): ApiError =>
  new ApiError({ code, status, message: 'x', ...extra });

describe('addressProblem: the rule of the API for an address of an environment', () => {
  it('accepts host[:port] and https URLs the cloud may check', () => {
    for (const ok of ['gateway.example.com', 'db.internal:5432', '10.0.0.5:6379', 'https://gateway.example.com', 'https://gateway.example.com:8443/base', '  https://a.example  ']) {
      expect(addressProblem(ok)).toBeNull();
    }
  });
  it('names what is wrong', () => {
    expect(addressProblem('')).toBe('addressRequired');
    expect(addressProblem('   ')).toBe('addressRequired');
    expect(addressProblem('http://gateway.example.com')).toBe('addressHttps');
    expect(addressProblem('https://10.0.0.1')).toBe('addressIp');
    expect(addressProblem('https://a.example/?q=1')).toBe('addressQuery');
    expect(addressProblem('https://a.example/#x')).toBe('addressQuery');
    expect(addressProblem('https://u:p@a.example')).toBe('addressInvalid');
    expect(addressProblem('ftp://a.example')).toBe('addressInvalid');
    expect(addressProblem('not an address')).toBe('addressInvalid');
    // unbounded input fails closed at the contract's length
    expect(addressProblem(`https://a.example/${'x'.repeat(5000)}`)).toBe('addressInvalid');
  });
});

describe('outcomes of a write', () => {
  it('nobody knows: no answer, a timeout, a 5xx, a 408, an unreadable 2xx', () => {
    expect(outcomeUnknown(new TypeError('Failed to fetch'))).toBe(true);
    expect(outcomeUnknown(api(503, 'unavailable'))).toBe(true);
    expect(outcomeUnknown(api(408, 'unknown_code'))).toBe(true);
    expect(outcomeUnknown(api(200, 'invalid_response', { mayHaveBeenApplied: true }))).toBe(true);
    expect(outcomeUnknown(api(409, 'idempotency_in_progress'))).toBe(true);
    expect(outcomeUnknown(api(400, 'validation_failed'))).toBe(false);
    expect(outcomeUnknown(api(404, 'not_found'))).toBe(false);
  });

  it('a delete: 404 not_found is done, a refusal for rights is "forbidden", the rest is a failure', () => {
    expect(readDeleteProblem(api(404, 'not_found'))).toBe('gone');
    // a 404 the API did not name (a proxy, an unknown route, a code of a newer server) says nothing about the object
    expect(readDeleteProblem(api(404, 'unknown_code'))).toBe('other');
    expect(readDeleteProblem(api(404, 'invalid_response'))).toBe('other');
    // an unreadable 404 of an unsafe request may follow an applied delete: unknown, never "deleted" and never a refusal
    expect(readDeleteProblem(api(404, 'invalid_response', { mayHaveBeenApplied: true }))).toBe('unknown');
    expect(readDeleteProblem(api(403, 'forbidden'))).toBe('forbidden');
    expect(readDeleteProblem(api(403, 'env_scope_denied'))).toBe('forbidden');
    expect(readDeleteProblem(api(403, 'insufficient_scope'))).toBe('forbidden');
    expect(readDeleteProblem(api(500, 'internal'))).toBe('unknown');
    expect(readDeleteProblem(new Error('timeout'))).toBe('unknown');
    expect(readDeleteProblem(api(409, 'invalid_state'))).toBe('other');
    expect(readDeleteProblem(api(429, 'rate_limited'))).toBe('other');
  });

  it('an address: only body.base_url is a field; the limits, a gone service and the rights are said apart', () => {
    expect(readSetEnvProblem(api(400, 'validation_failed', { field: 'body.base_url' }))).toBe('field');
    expect(readSetEnvProblem(api(400, 'validation_failed', { field: 'body.enabled' }))).toBe('other');
    expect(readSetEnvProblem(api(400, 'validation_failed'))).toBe('other');
    expect(readSetEnvProblem(api(409, 'domain_not_verified', { field: 'body.interval_s' }))).toBe('unconfirmed');
    expect(readSetEnvProblem(api(409, 'limit_reached'))).toBe('limit');
    expect(readSetEnvProblem(api(404, 'not_found'))).toBe('gone');
    expect(readSetEnvProblem(api(403, 'env_scope_denied'))).toBe('forbidden');
    expect(readSetEnvProblem(api(502, 'unavailable'))).toBe('unknown');
    expect(readSetEnvProblem(api(200, 'invalid_response', { mayHaveBeenApplied: true }))).toBe('unknown');
  });
});

describe('the notice left for the next screen', () => {
  const org = '00000000-0000-4000-8000-0000000000a1';
  it('is taken once, by its own screen and company only', () => {
    leaveNotice(org, { kind: 'services' }, 'deleted', 1000);
    expect(takeNotice('other-org', { kind: 'services' }, 1001)).toBeNull();
    expect(takeNotice(org, { kind: 'checks' }, 1001)).toBeNull();
    expect(takeNotice(org, { kind: 'services' }, 1001)).toBe('deleted');
    expect(takeNotice(org, { kind: 'services' }, 1002)).toBeNull();
    leaveNotice(org, { kind: 'service', id: 'a' }, 'check deleted', 1000);
    expect(takeNotice(org, { kind: 'service', id: 'b' }, 1001)).toBeNull();
    expect(takeNotice(org, { kind: 'service', id: 'a' }, 1001)).toBe('check deleted');
  });
  it('a stale one (or one from a clock that went back) is dropped', () => {
    leaveNotice(org, { kind: 'checks' }, 'late', 1000);
    expect(takeNotice(org, { kind: 'checks' }, 1000 + NOTICE_TTL_MS)).toBe('late');
    leaveNotice(org, { kind: 'checks' }, 'late', 1000);
    expect(takeNotice(org, { kind: 'checks' }, 1001 + NOTICE_TTL_MS)).toBeNull();
    leaveNotice(org, { kind: 'checks' }, 'future', 5000);
    expect(takeNotice(org, { kind: 'checks' }, 4000)).toBeNull();
  });
});

describe('a 204 answer', () => {
  it('has no body; any body is not the answer of the contract', () => {
    expect(() => { parseNoContent(undefined); }).not.toThrow();
    expect(() => { parseNoContent({}); }).toThrow();
    expect(() => { parseNoContent(null); }).toThrow();
  });
});
