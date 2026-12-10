import { ImportApplied, ImportInput, ImportPreview } from '@dozor/contracts/imports';
import { describe, expect, it } from 'vitest';
import type { useApi } from '../../app/public';
import { KNOWN_SOURCE_IDS, MAX_FILE_BYTES, SOURCES, canImport, fileTooLarge, retryAfterSeconds, tokenIsValid, urlIsValid } from './model';
import { IMPORT_SOURCES } from './contract';
import { createHttpImportsSource, parsePreview, parseResult, toBody, type ImportRequest } from './source';

type Api = ReturnType<typeof useApi>;
interface Call { method?: string | undefined; path: string; body?: unknown; idempotencyKey?: string | undefined }

function fakeApi(answer: unknown) {
  const calls: Call[] = [];
  let n = 0;
  const api = {
    newIdempotencyKey: () => `generated-key-${String(++n)}-abcdefgh`,
    request: (o: Call & { parse: (raw: unknown) => unknown }) => {
      calls.push({ method: o.method, path: o.path, body: o.body, idempotencyKey: o.idempotencyKey });
      // as the real client: a parse that throws is a rejected request, not a synchronous throw
      return Promise.resolve(answer).then(o.parse);
    },
  } as unknown as Api;
  return { api, calls };
}

const PREVIEW = { found: [{ kind: 'service', name: 'a' }], mapped: [{ kind: 'service', name: 'a', target: 'service' }], skipped: [{ kind: 'monitor', name: 'b', reason: 'paused' }] };
const URL_REQ: ImportRequest = { source: 'grafana', kind: 'url', url: 'https://g.example.com', token: 'tok-1' };
const FILE_REQ: ImportRequest = { source: 'uptime-kuma', kind: 'file', file: '{"a":1}' };

describe('the HTTP source of Q3 against the contract', () => {
  it('the bodies pass the contract schema: a file, a url with a token, a url without one', () => {
    expect(ImportInput.safeParse(toBody(FILE_REQ)).success).toBe(true);
    expect(ImportInput.safeParse(toBody(URL_REQ)).success).toBe(true);
    expect(ImportInput.safeParse(toBody({ ...URL_REQ, token: null })).success).toBe(true);
    expect(toBody({ ...URL_REQ, token: null })).toEqual({ url: 'https://g.example.com' });
    expect(toBody(FILE_REQ)).toEqual({ file: '{"a":1}' });
  });

  it('a dry run goes to POST /imports/{source} with the body and a key of its own', async () => {
    expect(ImportPreview.safeParse(PREVIEW).success).toBe(true);
    const { api, calls } = fakeApi(PREVIEW);
    const got = await createHttpImportsSource(api).dryRun(URL_REQ);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/imports/grafana', body: { url: 'https://g.example.com', token: 'tok-1' } });
    expect(calls[0]?.idempotencyKey).toMatch(/^generated-key-1/);
    expect(got.skipped[0]).toEqual({ kind: 'monitor', name: 'b', reason: 'paused' });
  });

  it('an apply goes to /apply with the key it was given (never a new one)', async () => {
    const applied = { created: { service: 2, http: 0 }, skipped: [] };
    expect(ImportApplied.safeParse(applied).success).toBe(true);
    const { api, calls } = fakeApi(applied);
    const got = await createHttpImportsSource(api).apply(FILE_REQ, 'my-action-key-123456');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/imports/uptime-kuma/apply', idempotencyKey: 'my-action-key-123456', body: { file: '{"a":1}' } });
    // kinds with nothing created are not listed
    expect(got.created).toEqual([['service', 2]]);
  });

  it('an unreadable answer is an error, not an empty preview', () => {
    expect(() => parsePreview({ found: [] })).toThrow();
    expect(() => parsePreview(null)).toThrow();
    expect(() => parseResult({ created: 'x', skipped: [] })).toThrow();
  });

  it('a negative or fractional count is an unreadable result, never dropped quietly', () => {
    expect(() => parseResult({ created: { a: -1 }, skipped: [] })).toThrow(TypeError);
    expect(() => parseResult({ created: { service: 2, a: -1 }, skipped: [] })).toThrow(TypeError);
    expect(() => parseResult({ created: { a: 1.5 }, skipped: [] })).toThrow(TypeError);
    expect(() => parseResult({ created: { a: -0.5 }, skipped: [] })).toThrow(TypeError);
    expect(() => parseResult({ created: { a: 2 ** 53 }, skipped: [] })).toThrow(TypeError);
    expect(() => parseResult({ created: { a: '1' }, skipped: [] })).toThrow(TypeError);
    // the boundaries that are fine: 0 (not listed) and a whole positive number
    expect(parseResult({ created: { a: 0, b: 1, c: 1_000_000 }, skipped: [] }).created).toEqual([['b', 1], ['c', 1_000_000]]);
    expect(parseResult({ created: {}, skipped: [] }).created).toEqual([]);
  });

  it('a negative count from the server reaches the caller as an error of the apply', async () => {
    const { api } = fakeApi({ created: { a: -1 }, skipped: [] });
    await expect(createHttpImportsSource(api).apply(FILE_REQ, 'my-action-key-123456')).rejects.toThrow(TypeError);
  });
});

describe('rules of the screen', () => {
  it('every source of the contract has a card, and only Uptime Kuma is file only', () => {
    expect(SOURCES.map((s) => s.id).sort()).toEqual([...IMPORT_SOURCES].sort());
    expect(KNOWN_SOURCE_IDS).toEqual(IMPORT_SOURCES);
    expect(SOURCES.filter((s) => !s.urlAllowed).map((s) => s.id)).toEqual(['uptime-kuma']);
  });

  it('the file limit is 1 MiB exactly', () => {
    expect(MAX_FILE_BYTES).toBe(1_048_576);
    expect(fileTooLarge(MAX_FILE_BYTES)).toBe(false);
    expect(fileTooLarge(MAX_FILE_BYTES + 1)).toBe(true);
  });

  it('a token: printable ASCII, 1..4096', () => {
    expect(tokenIsValid('glsa_abc-123 x')).toBe(true);
    expect(tokenIsValid('')).toBe(false);
    expect(tokenIsValid('токен')).toBe(false);
    expect(tokenIsValid('a\nb')).toBe(false);
    expect(tokenIsValid('a'.repeat(4096))).toBe(true);
    expect(tokenIsValid('a'.repeat(4097))).toBe(false);
  });

  it('an address: https only, no credentials, not endless', () => {
    expect(urlIsValid('https://g.example.com/path')).toBe(true);
    expect(urlIsValid('http://g.example.com')).toBe(false);
    expect(urlIsValid('ftp://g.example.com')).toBe(false);
    expect(urlIsValid('https://u:p@g.example.com')).toBe(false);
    expect(urlIsValid('not a url')).toBe(false);
    expect(urlIsValid(`https://g.example.com/${'a'.repeat(2048)}`)).toBe(false);
  });

  it('Retry-After: whole seconds from 1 to an hour, nothing else', () => {
    expect(retryAfterSeconds('7')).toBe(7);
    expect(retryAfterSeconds('3600')).toBe(3600);
    expect(retryAfterSeconds('3601')).toBeNull();
    expect(retryAfterSeconds('0')).toBeNull();
    expect(retryAfterSeconds('-1')).toBeNull();
    expect(retryAfterSeconds('1.5')).toBeNull();
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull();
    expect(retryAfterSeconds(null)).toBeNull();
  });

  it('imports.manage: admin and owner with an unrestricted scope; unknown role nothing', () => {
    expect(canImport('owner', true)).toBe(true);
    expect(canImport('admin', true)).toBe(true);
    expect(canImport('admin', false)).toBe(false);
    expect(canImport('admin', undefined)).toBe(false);
    expect(canImport('engineer', true)).toBe(false);
    expect(canImport('root', true)).toBe(false);
    expect(canImport(undefined, true)).toBe(false);
  });
});
