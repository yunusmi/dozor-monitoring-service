// The parser, the protocol and the meaning of results of the agent gateway (pure parts).
import { describe, expect, it } from 'vitest';
import { parseConfigSync } from '@dozor/contracts/agent-protocol';
import { detached, hasOnlyIdentifierKeys, isOneByte, parseBoundedJson } from './bounded-json.ts';
import { shieldFromAdapter } from './gateway.ts';
import { installCommands, installSettingsFrom, PLACEHOLDER_INSTALL } from './install.ts';
import { AGENT_JSON_BOUNDS, decodeAgentMessage, MAX_AGENT_MESSAGE_BYTES } from './protocol.ts';
import { outcomeOf, readResult, type ResultMessage, roundOf } from './results.ts';
import { buildConfigSync, secretNames } from './store.ts';

const CHECK = '0190a5b0-0000-7000-8000-000000000001';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
const ENV2 = '0190a5b0-0000-7000-8000-0000000000e2';
const NOW = Date.parse('2026-12-05T10:00:00.000Z');
const TIMING = { maxSkewMs: 600_000, maxAgeMs: 86_400_000 };

const frame = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');
const result = (payload: ResultMessage['payload'], ok = false) => ({ type: 'result' as const, check_id: CHECK, env_id: ENV, ok, latency_ms: 12, error: ok ? null : 'boom', payload });

describe('bounded JSON of agents', () => {
  it('reads what JSON.parse reads for protocol messages', () => {
    const value = { type: 'result', a: [1, -2.5e3, true, false, null, 'x\\"yé\n'], b: { c: {} } };
    const parsed = parseBoundedJson(JSON.stringify(value), AGENT_JSON_BOUNDS);
    expect(parsed).toEqual({ ok: true, value, droppedKeys: 0 });
  });

  it('never makes a property of a digits-only key, an empty key or __proto__: they are dropped and counted', () => {
    const text = '{"keep":1,"0":2,"123456":3,"007":4,"":5,"__proto__":{"polluted":true},"x1":6}';
    const parsed = parseBoundedJson(text, AGENT_JSON_BOUNDS);
    expect(parsed.ok && parsed.value).toEqual({ keep: 1, x1: 6 });
    expect(parsed.ok && parsed.droppedKeys).toBe(5);
    expect(parsed.ok && Object.getPrototypeOf(parsed.value)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('refuses a duplicate key, a long key, a long string, depth, items, nodes and keys beyond the bounds', () => {
    const bounds = { ...AGENT_JSON_BOUNDS, maxDepth: 3, maxItemsPerArray: 3, maxNodes: 20, maxKeysPerObject: 2, maxKeyLength: 5, maxStringLength: 4 };
    const refused = (text: string) => {
      const parsed = parseBoundedJson(text, bounds);
      return parsed.ok ? 'ok' : parsed.reason;
    };
    expect(refused('{"a":1,"a":2}')).toBe('duplicate_key');
    expect(refused('{"abcdef":1}')).toBe('key_too_long');
    expect(refused('{"a":"abcde"}')).toBe('string_too_long');
    expect(refused('{"a":"abcd"}')).toBe('ok');
    expect(refused('[[[1]]]')).toBe('too_deep');
    expect(refused('[1,2,3,4]')).toBe('too_many_items');
    expect(refused('{"a":1,"b":2,"c":3}')).toBe('too_many_keys');
    expect(refused('[[1,1,1],[1,1,1],[1,1,1],[1,1,1],[1,1,1]]')).not.toBe('ok');
    expect(refused('{"a":1}x')).toBe('syntax');
    expect(refused('{"a":01}')).toBe('syntax');
    expect(refused('{"a":1e999}')).toBe('syntax');
    expect(refused('"\\x"')).toBe('syntax');
    expect(parseBoundedJson('x'.repeat(10), { ...bounds, maxChars: 9 })).toEqual({ ok: false, reason: 'too_large' });
  });

  it('a flood of digits-only keys is bounded per object as well', () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `"${i}":0`).join(',');
    const parsed = parseBoundedJson(`{${keys}}`, AGENT_JSON_BOUNDS);
    expect(parsed).toEqual({ ok: false, reason: 'too_many_keys' });
  });

  it('strings stay below the length V8 hashes by length alone, also over many messages', () => {
    expect(AGENT_JSON_BOUNDS.maxStringLength).toBeLessThan(16_384);
    expect(AGENT_JSON_BOUNDS.maxKeyLength).toBeLessThan(16_384);
    const long = `{"a":"${'x'.repeat(16_001)}"}`;
    for (let i = 0; i < 50; i += 1) expect(parseBoundedJson(long, AGENT_JSON_BOUNDS)).toEqual({ ok: false, reason: 'string_too_long' });
  });

  it('hasOnlyIdentifierKeys follows the key rule of the agent parser (identifiers, at most 64 characters and 64 keys)', () => {
    expect(hasOnlyIdentifierKeys({ a_b: [{ c1: 1 }], d: null })).toBe(true);
    expect(hasOnlyIdentifierKeys({ 'a-b': 1 })).toBe(false);
    expect(hasOnlyIdentifierKeys({ a: [{ '1': 1 }] })).toBe(false);
    expect(hasOnlyIdentifierKeys({ ['k'.repeat(65)]: 1 })).toBe(false);
    expect(hasOnlyIdentifierKeys(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 1])))).toBe(false);
  });
});

describe('messages of an agent', () => {
  it('reads every message type of the contract', () => {
    for (const message of [
      { type: 'hello', version: '1.0.0', hostname: 'h', networks: ['10.0.0.0/8'] },
      { type: 'heartbeat' },
      result({ v: 1, outcome: 'fail' }),
      { type: 'discover.result', items: [{ kind: 'postgres', host: 'db', port: 5432 }] },
    ]) {
      expect(decodeAgentMessage(frame(message), false)).toEqual({ ok: true, message, droppedKeys: 0, droppedItems: 0 });
    }
  });

  it('refuses binary, non UTF-8, unknown types, unknown fields, malformed and oversized frames', () => {
    const reason = (data: Buffer, binary = false) => {
      const d = decodeAgentMessage(data, binary);
      return d.ok ? 'ok' : d.reason;
    };
    expect(reason(frame({ type: 'heartbeat' }), true)).toBe('binary');
    expect(reason(Buffer.from([0x7b, 0xff, 0x7d]))).toBe('not_utf8');
    expect(reason(frame({ type: 'config.sync', checks: [], secrets_needed: [] }))).toBe('invalid');
    expect(reason(frame({ type: 'heartbeat', extra: 1 }))).toBe('invalid');
    expect(reason(frame({ ...result(null), check_id: 'not-a-uuid' }))).toBe('invalid');
    expect(reason(Buffer.from('{"type":"heartbeat"'))).toBe('syntax');
    expect(reason(Buffer.alloc(MAX_AGENT_MESSAGE_BYTES + 1, 0x20))).toBe('too_large');
  });

  it('discover.result (T-252): an item the contract refuses is left out and counted, the list stays; the envelope stays strict', () => {
    const good = { kind: 'postgres', host: 'db', port: 5432 };
    const decoded = decodeAgentMessage(
      frame({
        type: 'discover.result',
        items: [good, { kind: 'mysql', host: 'db', port: 3306 }, { ...good, port: 0 }, { ...good, host: '' }, { ...good, extra: 1 }, 'x', null, { ...good, port: 65535 }],
      }),
      false,
    );
    expect(decoded).toEqual({ ok: true, message: { type: 'discover.result', items: [good, { ...good, port: 65535 }] }, droppedKeys: 0, droppedItems: 6 });
    const reason = (value: unknown) => {
      const d = decodeAgentMessage(frame(value), false);
      return d.ok ? 'ok' : d.reason;
    };
    expect(reason({ type: 'discover.result', items: [] })).toBe('ok');
    expect(reason({ type: 'discover.result', items: [], extra: 1 })).toBe('invalid');
    expect(reason({ type: 'discover.result', items: {} })).toBe('invalid');
    expect(reason({ type: 'discover.result' })).toBe('invalid');
    // more than 1000 items: the bounded parser refuses the array before the contract sees it
    expect(reason({ type: 'discover.result', items: Array.from({ length: 1001 }, () => good) })).not.toBe('ok');
    expect(reason({ type: 'discover.result', items: Array.from({ length: 1000 }, () => good) })).toBe('ok');
  });

  it('a payload key the parser drops is counted, the result stays', () => {
    const decoded = decodeAgentMessage(Buffer.from(`{"type":"result","check_id":"${CHECK}","env_id":"${ENV}","ok":true,"latency_ms":1,"error":null,"payload":{"details":{"200":1,"ok":2}}}`), false);
    expect(decoded.ok && decoded.droppedKeys).toBe(1);
    expect(decoded.ok && decoded.message.type === 'result' && decoded.message.payload).toEqual({ details: { ok: 2 } });
  });
});

describe('the meaning of a result (T-071 review B)', () => {
  it('agent and configuration problems are no_data and never a failure of the target', () => {
    expect(outcomeOf(result({ outcome: 'no_data', judges_target: false, subject: 'configuration', code: 'secret_missing' }))).toEqual({ outcome: 'no_data', judgesTarget: false });
    expect(outcomeOf(result({ outcome: 'fail', judges_target: false }))).toEqual({ outcome: 'no_data', judgesTarget: false });
    expect(outcomeOf(result({ outcome: 'no_data' }))).toEqual({ outcome: 'no_data', judgesTarget: false });
  });

  it('a failure of the target stays a failure; a contradiction is a failure (never hides an outage)', () => {
    expect(outcomeOf(result({ outcome: 'fail', judges_target: true }))).toEqual({ outcome: 'fail', judgesTarget: true });
    expect(outcomeOf(result({ outcome: 'ok' }, false))).toEqual({ outcome: 'fail', judgesTarget: true });
    expect(outcomeOf(result({ outcome: 'ok', judges_target: true }, true))).toEqual({ outcome: 'ok', judgesTarget: true });
  });

  it('without a known outcome: ok decides (an older agent), a wrong judges_target type is ignored', () => {
    expect(outcomeOf(result(null, true)).outcome).toBe('ok');
    expect(outcomeOf(result(null, false)).outcome).toBe('fail');
    expect(outcomeOf(result({ outcome: 'weird' }, false)).outcome).toBe('fail');
    expect(outcomeOf(result({ judges_target: 'false', outcome: 'fail' })).outcome).toBe('fail');
  });

  it('payload.at is the time of the run; unreadable: the receive time; ahead of the skew or too old: refused', () => {
    const at = '2026-12-05T09:59:30.000Z';
    const read = readResult(result({ at, outcome: 'fail' }), NOW, TIMING);
    expect(read.ok && read.result).toMatchObject({ at: Date.parse(at), atFromAgent: true, outcome: 'fail', error: 'boom', latencyMs: 12 });
    const fallback = readResult(result({ at: 'yesterday' }), NOW, TIMING);
    expect(fallback.ok && fallback.result).toMatchObject({ at: NOW, atFromAgent: false });
    expect(readResult(result({ at: new Date(NOW + 600_001).toISOString() }), NOW, TIMING)).toEqual({ ok: false, reason: 'at_in_future' });
    expect(readResult(result({ at: new Date(NOW + 600_000).toISOString() }), NOW, TIMING).ok).toBe(true);
    expect(readResult(result({ at: new Date(NOW - 86_400_001).toISOString() }), NOW, TIMING)).toEqual({ ok: false, reason: 'too_old' });
  });

  it('status comes from details.status only when it is an HTTP status; ok results carry no error', () => {
    const read = readResult(result({ details: { status: 503 } }, false), NOW, TIMING);
    expect(read.ok && read.result.status).toBe(503);
    const weird = readResult(result({ details: { status: 99_999 } }, false), NOW, TIMING);
    expect(weird.ok && weird.result.status).toBeNull();
    const ok = readResult({ ...result({ outcome: 'ok' }, true), error: 'ignored' }, NOW, TIMING);
    expect(ok.ok && ok.result.error).toBeNull();
  });

  it('the round of a run is the latest grid point of the check at or before it (the grid of the cloud scheduler)', () => {
    const round = roundOf(CHECK, 30, NOW);
    expect(round).toBeLessThanOrEqual(NOW);
    expect(NOW - round).toBeLessThan(30_000);
    expect(roundOf(CHECK, 30, round)).toBe(round);
    expect(roundOf(CHECK, 30, round + 29_999)).toBe(round);
    expect(roundOf(CHECK, 30, round + 30_000)).toBe(round + 30_000);
  });
});

describe('config.sync of one agent', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    checkId: CHECK,
    kind: 'tcp',
    config: { host: 'db.internal', port: 5432 },
    intervalS: 30,
    timeoutMs: 5000,
    envId: ENV,
    baseUrl: null,
    ...overrides,
  });

  it('groups environments of a check into one entry that the agent parser accepts', () => {
    const built = buildConfigSync([row(), row({ envId: ENV2, baseUrl: 'http://10.0.0.5' })]);
    expect(built.skipped).toBe(0);
    expect(built.message.checks).toHaveLength(1);
    expect(built.message.checks[0]).toMatchObject({ id: CHECK, kind: 'tcp', env_ids: [ENV, ENV2], targets: [{ env_id: ENV, base_url: null }, { env_id: ENV2, base_url: 'http://10.0.0.5' }] });
    const parsed = parseConfigSync(JSON.parse(JSON.stringify(built.message)));
    expect(parsed.ok && parsed.checks.length).toBe(1);
    expect(hasOnlyIdentifierKeys(built.message)).toBe(true);
  });

  it('a check the contract refuses is skipped, the others stay', () => {
    const other = '0190a5b0-0000-7000-8000-000000000002';
    const built = buildConfigSync([row({ checkId: other, config: { nonsense: true } }), row()]);
    expect(built.skipped).toBe(1);
    expect(built.message.checks).toHaveLength(1);
  });

  it('names the secrets of its checks (per environment and the common value), never a value', () => {
    expect([...secretNames({ a: { secret: 'db-pass' }, h: [{ secret: 'tok' }], secret: 3 })].sort()).toEqual(['db-pass', 'tok']);
    const config = { host: 'db.internal', port: 5432, db: 'app', user: 'u', password: { secret: 'db-pass' }, ssl: false, reject_unauthorized: true };
    const built = buildConfigSync([row({ kind: 'postgres', config })]);
    expect(built.skipped).toBe(0);
    expect(built.message.secrets_needed).toEqual([{ name: 'db-pass', env_id: null }, { name: 'db-pass', env_id: ENV }]);
  });
});

describe('install commands', () => {
  it('never carry a token, name the region and keep the placeholders until the registry is decided', () => {
    const commands = installCommands('ru', 'dc 1; rm -rf /', PLACEHOLDER_INSTALL);
    for (const text of Object.values(commands)) {
      expect(text).not.toContain('dz_agent_');
      expect(text).toContain('DOZOR_REGION=ru'.replace('DOZOR_REGION=', text.includes('helm') ? 'region=' : 'DOZOR_REGION='));
      expect(text).not.toContain(';  rm');
      expect(text).not.toContain('rm -rf');
    }
    expect(commands.docker).toContain('<registry>/agent:<version>');
    expect(installSettingsFrom({ DOZOR_AGENT_IMAGE: 'r.example/agent:1.2.3' }).image).toBe('r.example/agent:1.2.3');
    expect(installSettingsFrom({ DOZOR_AGENT_IMAGE: 'bad image' }).image).toBe(PLACEHOLDER_INSTALL.image);
    expect(installCommands('eu', 'x', { image: 'r.example/agent:1.2.3', download: 'u' }).helm).toContain('image.repository=r.example/agent --set image.tag=1.2.3');
  });
});

describe('kept strings (T-070 review 2 m4)', () => {
  it('a string of code units below 256 is copied through latin1, any other through UTF-16; both exactly', () => {
    expect(isOneByte('plain ascii text')).toBe(true);
    expect(isOneByte('café ÿ\u0000')).toBe(true);
    expect(isOneByte('Ā')).toBe(false);
    expect(isOneByte('Жел')).toBe(false);
    const values = ['plain ascii text, long enough', 'café naïve ÿ\u0080 long', 'Ж'.repeat(20), `x${'😀'.repeat(8)}`, `lone ${'\ud800'} surrogate kept`];
    for (const value of values) {
      const copy = detached(value);
      expect(copy).toBe(value);
      expect(copy.length).toBe(value.length);
    }
    // through the parser: an escaped one-byte character, an escaped two-byte one
    const parsed = parseBoundedJson(`{"a":"caf\\u00e9 and more than thirteen","b":"${'\\u0416'.repeat(14)}"}`, AGENT_JSON_BOUNDS);
    expect(parsed).toMatchObject({ ok: true, value: { a: 'café and more than thirteen', b: 'Ж'.repeat(14) } });
  });
});

describe('the adapter of Nest never reads agent frames (JSON.parse bypass)', () => {
  it("the adapter's 'message' registration is refused on the client; other events pass", () => {
    const registered: string[] = [];
    const client = {
      addEventListener: (type: string): void => {
        registered.push(type);
      },
    };
    shieldFromAdapter(client);
    client.addEventListener('message');
    client.addEventListener('close');
    client.addEventListener('error');
    expect(registered).toEqual(['close', 'error']);
  });
});
