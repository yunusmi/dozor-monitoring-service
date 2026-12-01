// What must survive the redaction: shapes of Dozor, explanations, numbers, the error of a record. And the final catch.
import { describe, expect, it, vi } from 'vitest';
import { createRedactor, redact, redactText } from './index.ts';
import { databaseShape, redactSql } from './database.ts';

const S = 'Zq7xVwKfT';
const ID = '0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b';

describe('shapes of Dozor stay readable', () => {
  it.each<[string, unknown]>([
    ['incident', {
      id: ID, number: 147, env_id: ID, root_check_id: ID, severity: 'critical', status: 'triggered', title: 'gateway is down',
      started_at: '2026-12-01T10:00:00Z', acked_at: null, escalated: false, policy_id: ID,
    }],
    ['incident with a parent and a constraint', { severity: 'critical', constraint: 'one_open_per_check', parent: { id: ID, number: 146 }, detail: 'grouped', value: 5 }],
    ['incident event', { id: ID, at: '2026-12-01T10:00:00Z', type: 'grouped', actor_id: null, data: { check_id: ID, count: 3 } }],
    ['check', {
      id: ID, service_id: ID, kind: 'http', severity: 'warning', interval_s: 30, timeout_ms: 5000, run_from: ['fra', 'hel'],
      config: { method: 'GET', path: '/health', headers: [{ k: 'Accept', v: 'application/json' }], expect: { status: 200, json_path: '$.status', equals: 'ok' } },
    }],
    ['condition of a check', { path: '$.status', value: 'ok', severity: 'critical' }],
    ['validation issue of the API', { path: ['checks', 0, 'interval_s'], value: 5, message: 'too small', code: 'too_small' }],
    ['service with a parent', { id: ID, name: 'gateway', parent: { id: ID, name: 'edge', detail: 'root' }, instance: 'fra-1', where: 'fra', fields: { owner: 'core' } }],
    ['check result', { time: '2026-12-01T10:00:00Z', check_id: ID, location: 'fra', ok: false, latency_ms: 1204, status: 503, error: 'HTTP 503', payload: { detail: 'x', value: 91.5 } }],
    ['threshold', { severity: 'critical', path: '/data', value: 95, constraint: '>=' }],
    ['audit entry', { action: 'check.update', object_type: 'check', diff: { interval_s: { before: 30, after: 60 }, path: { before: '/a', after: '/b' } } }],
    ['error of the API', { error: { code: 'not_found', message: 'no such check', field: 'check_id' } }],
    ['schedule', { name: 'core', timezone: 'Europe/Moscow', members: [ID], restrictions: { where: 'weekend', value: 2 } }],
    ['route parameters and a search', { params: { org: 'acme' }, query: 'gateway 2 fra', text: 'down 5 times', values: [1, 2] }],
  ])('%s', (_name, value) => {
    expect(redact(value)).toEqual(value);
    expect(redactText(JSON.stringify(value))).toBe(JSON.stringify(value));
  });

  it('an error of Dozor with ordinary fields', () => {
    const error = Object.assign(new Error('check failed'), { severity: 'critical', value: 91.5, path: '/data', detail: 'above the threshold', where: 'fra' });
    expect(redact(error)).toMatchObject({ severity: 'critical', value: 91.5, path: '/data', detail: 'above the threshold', where: 'fra' });
  });

  it('one mark does not make a database error, two do', () => {
    const read = (target: object, key: string): unknown => Object.getOwnPropertyDescriptor(target, key)?.value;
    const isError = (value: object, parentKey = '', native = false): boolean => databaseShape(value, parentKey, native, read).isDatabaseError;
    const single: object[] = [
      { routine: 'x' }, { constraint: 'x' }, { schema: 'x' }, { severity: 'ERROR' }, { code: '23505' }, { validatorKey: 'x' }, { parent: {}, original: {} },
      { instance: {}, path: 'x', value: 1 }, { record: {}, errors: [] }, { table: 'x', index: 'x' }, { sql: 'x' }, { parameters: [] }, { reltype: 'x' },
    ];
    expect(single.map((value) => isError(value))).toEqual(single.map(() => false));
    expect(single.map((value) => isError({ ...value, internalQuery: 'x' }))).toEqual(single.map(() => true));
    expect(isError({}, 'parent')).toBe(false);
    expect(isError({ detail: 'x' }, 'parent')).toBe(false);
    expect(isError({ detail: 'x', where: 'x' }, 'parent')).toBe(true);
    expect(isError({}, '', true)).toBe(false);
    expect(isError({ name: 'SequelizeDatabaseError' }, '', true)).toBe(true);
    expect(isError({ severity: 'critical', constraint: 'x' })).toBe(false);
    expect(isError({ severity: 'ERROR', code: '23505' })).toBe(true);
    expect(isError({ severity: 'ERROR', code: 'not_found' })).toBe(false);
  });
});

describe('explanations and prose', () => {
  it.each([
    'invalid parameters: interval_s must be at least 30',
    'Invalid parameters: "interval_s" must be at least 30',
    'missing params: org',
    'the parameters: interval and timeout',
    'bind: address already in use',
    "we don't select a region from the list, it's optional and the user's choice",
    "Can't delete the check, it isn't from this company. The users' rights don't allow it",
    "update the check's set of regions",
    "please select 'A' or 'B'",
    '{"type":"token","value":"x","n":1}',
    'select a from t failed, bind: address already in use',
    "I'd select it from the menu, we'll see, they're here, I've seen, I'm sure",
    'severity: critical, value: 91.5, where: fra, detail: above the threshold',
    'severity=critical code=E1234 value=5',
  ])('stays: case %#', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it('an apostrophe hides nothing after a query either', () => {
    expect(redactText(`insert into t values ('${S}') failed, it's the owner's check`)).toBe("insert into t values ('[redacted]') failed, it's the owner's check");
    expect(redactText(`select a from t where b = 'x' -- don't retry`)).toBe("select a from t where b = '[redacted]' -- don't retry");
  });

  it('a literal is still found where it looks like an apostrophe', () => {
    for (const text of [
      `select a from t where b like's ${S}'`, `insert into t values ('it''s ${S}')`, `select a from t where b = E's ${S}'`, `insert into t values('t','${S}')`,
      `select a from t where b in('${S}','s')`, `update t set a = N'${S}'`, `insert into t values ('don''t', '${S}')`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });

  it('parameters of a query still go, also behind an explanation', () => {
    for (const text of [
      `parameters: $1 = '${S}'`, `invalid parameters: $1 = '${S}'`, `"parameters":["${S}"]`, `params: ["${S}"]`, `bindings: {"a":"${S}"}`,
      `invalid parameters: x, params: ["${S}"]`, `insert into t values ($1) params: ${S}`, `insert into t values ($1), invalid parameters: ${S}`,
      `bind: ["${S}"]`, `{\\"parameters\\":[\\"${S}\\"]}`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });
});

describe('literals that end in a backslash', () => {
  it.each([
    `insert into t values ('C:\\', '${S}')`,
    `insert into t values ('a\\\\', '${S}')`,
    `select a from t where b = 'x\\' and c = '${S}'`,
    `insert into t values ('it\\'s ${S}')`,
    `insert into t values ('a\\', 'b\\', '${S}', 'c')`,
    `insert into t values ('a''\\', '${S}')`,
    `insert into t values ('a\\'', '${S}')`,
    `insert into t values ('\\', '${S}')`,
    `Executing (default): SELECT a FROM t WHERE b = 'C:\\' AND c = '${S}';`,
    `insert into t values ('${S}`,
  ])('case %#', (text) => {
    expect(redactText(text).includes(S)).toBe(false);
    expect(redactSql(text).includes(S)).toBe(false);
    expect(JSON.stringify(redact({ sql: text, query: text })).includes(S)).toBe(false);
  });

  it('a literal without a backslash hides only itself, the stack stays', () => {
    expect(redactText(`insert into t values ('${S}', 5) failed`)).toBe("insert into t values ('[redacted]', 5) failed");
    expect(redactText("insert into t values ('it''s x', 5)")).toBe("insert into t values ('[redacted]', 5)");
    const out = redactText(`insert into t values ('C:\\', '${S}')\n    at run (/app/db.ts:1:5)`);
    expect(out).toBe("insert into t values ('[redacted]\n    at run (/app/db.ts:1:5)");
  });
});

describe('when the budget is used up', () => {
  const big = Array.from({ length: 20 }, () => 'word '.repeat(1500));

  it('keys, numbers, flags and the error survive in any place', () => {
    const error = new Error('the reason', { cause: new Error('the cause') });
    for (const record of [{ big, level: 50, ok: false, count: 7n, err: error }, { big, ctx: { deep: { err: error, retries: 3 } } }]) {
      const out = JSON.stringify(redact(record));
      expect(out).toContain('[truncated]');
      expect(out).toContain('the reason');
      expect(out).toContain('the cause');
      expect(out).toContain('readable.test.ts');
      for (const key of Object.keys(record)) expect(out).toContain(`"${key}"`);
    }
    expect(redact({ big, level: 50, ok: false, count: 7n })).toMatchObject({ level: 50, ok: false, count: '7' });
  });

  it('also when the number of values is used up', () => {
    const list = Array.from({ length: 50 }, (_, i) => ({ a: `x${i}`, n: i }));
    const out = createRedactor({ maxNodes: 60 })({ list, last: 5, err: new Error('the reason') });
    expect(out).toMatchObject({ last: 5, err: { name: 'Error', message: 'the reason' } });
    expect(JSON.stringify(out)).toContain('[truncated]');
  });

  it('a long stack does not cost the message', () => {
    const error = new Error('the reason');
    error.stack = 'x\n'.repeat(30_000);
    expect(redact({ big, err: error })).toMatchObject({ err: { message: 'the reason' } });
  });

  it('the reserve is bounded and does not open the way for secrets', () => {
    const errors = Array.from({ length: 60 }, (_, i) => new Error(`reason ${i} password=${S} ${'word '.repeat(1500)}`));
    const out = JSON.stringify(redact({ big, errors }));
    expect(out.includes(S)).toBe(false);
    expect(out.length).toBeLessThan(200_000);
  });

  it('a thousand short keys do not spend the budget, long and unusual keys do', () => {
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key_${i}`, i]));
    const text = 'word '.repeat(1500);
    const out = redact({ list: Array.from({ length: 90 }, () => wide), after: text });
    expect(out).toMatchObject({ after: text });
    const heavy = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${'k-9'.repeat(30)}${i}`, i]));
    expect(JSON.stringify(redact({ list: Array.from({ length: 90 }, () => heavy), after: text }))).toContain('[truncated]');
  });

  it('a key that could hold a secret is still scanned', () => {
    for (const key of [`dz_ci_${'a1B2'.repeat(12)}`, `Bearer ${S}abc`, `ghp_${S}abcdef`, 'AKIAIOSFODNN7EXAMPLE', 'person@example.com']) {
      expect(JSON.stringify(redact({ [key]: 1 })).includes(key.slice(-8))).toBe(false);
    }
  });

  it('an enormous bigint is not printed', () => {
    expect(redact(2n ** 64n - 1n)).toBe(String(2n ** 64n - 1n));
    expect(redact(2n ** 64n)).toBe('[bigint]');
    expect(redact(-(2n ** 64n))).toBe('[bigint]');
  });
});

describe('the final catch', () => {
  it('redactText never throws and shows nothing of a text it could not check', () => {
    const broken = vi.spyOn(String.prototype, 'matchAll').mockImplementation(() => {
      throw new Error(S);
    });
    let out = '';
    let record: unknown;
    try {
      out = redactText(`text ${S}`);
      record = redact({ a: `text ${S}`, n: 1 });
    } finally {
      broken.mockRestore();
    }
    expect(out).toBe('[redacted]');
    // One unreadable string does not cost the whole record.
    expect(record).toEqual({ a: '[redacted]', n: 1 });
  });
});
