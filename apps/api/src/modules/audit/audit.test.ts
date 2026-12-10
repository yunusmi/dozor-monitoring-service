import 'reflect-metadata';
import { Transform } from 'node:stream';
import { deflateRawSync } from 'node:zlib';
import { endpoints as orgsEndpoints, orgsUsage, UsageResponse } from '@dozor/contracts/orgs';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { AUDIT_CSV_COLUMNS, auditCsvLine, BOM, csvField, csvLine } from './csv.ts';
import { auditWhere } from './filters.ts';
import { apiModule as audit } from './module.ts';
import { after, AUDIT_EXPORT_BATCH, Budget, EXPORT_BATCH, exportCompany } from './export.ts';
import { ApiError } from '../../app/index.ts';
import { HeavyReads } from './gate.ts';
import { unzip, zip, ZipWriter } from './zip.ts';

const OR = Symbol.for('or');
const GT = Symbol.for('gt');
const GTE = Symbol.for('gte');
const LTE = Symbol.for('lte');

describe('csv', () => {
  it('quotes every field and doubles quotes', () => {
    expect(csvField('a "b", c')).toBe('"a ""b"", c"');
    expect(csvField(null)).toBe('""');
    expect(csvLine(['a', null, 'b\nc'])).toBe('"a","","b\nc"\r\n');
  });

  it('defuses formulas (CSV injection)', () => {
    for (const start of ['=', '+', '-', '@', '\t', '\r']) expect(csvField(`${start}cmd|' /C calc'!A0`)).toBe(`"'${start}cmd|' /C calc'!A0"`);
    expect(csvField('plain=text')).toBe('"plain=text"');
  });

  it('an audit line has the columns in the order of the header, diff as JSON', () => {
    const line = auditCsvLine({
      at: '2026-12-04T12:00:00.000Z',
      actorType: 'user',
      actorId: 'u1',
      actorName: '=HYPERLINK("x")',
      source: 'web',
      action: 'orgs.apiTokens.create',
      objectType: 'api_token',
      objectId: 't1',
      envId: null,
      diff: { after: { name: 'CI' } },
    });
    expect(line).toBe('"2026-12-04T12:00:00.000Z","user","u1","\'=HYPERLINK(""x"")","web","orgs.apiTokens.create","api_token","t1","","{""after"":{""name"":""CI""}}"\r\n');
    expect(AUDIT_CSV_COLUMNS).toHaveLength(10);
    expect(BOM).toBe('﻿');
  });
});

describe('auditWhere', () => {
  it('no filter is no condition', () => {
    expect(auditWhere({})).toEqual({});
  });

  it('actor, env and object exactly; object matches the type or the id', () => {
    const where = auditWhere({ actor: 'AB', env: 'CD', object: 'api_token' }) as Record<string | symbol, unknown>;
    expect(where['actorId']).toBe('ab');
    expect(where['envId']).toBe('cd');
    expect(where[OR]).toEqual([{ objectType: 'api_token' }, { objectId: 'api_token' }]);
  });

  it('an object id that looks like a uuid is compared in lower case; a type stays as it is', () => {
    const where = auditWhere({ object: '0190A5B0-0000-7000-8000-0000000000AA' }) as Record<string | symbol, unknown>;
    expect(where[OR]).toEqual([{ objectType: '0190A5B0-0000-7000-8000-0000000000AA' }, { objectId: '0190a5b0-0000-7000-8000-0000000000aa' }]);
    expect((auditWhere({ object: 'Api_Token' }) as Record<string | symbol, unknown>)[OR]).toEqual([{ objectType: 'Api_Token' }, { objectId: 'Api_Token' }]);
  });

  it('from and to are inclusive bounds; from after to is refused', () => {
    const where = auditWhere({ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }) as Record<string, Record<symbol, Date>>;
    expect(where['at']?.[GTE]).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(where['at']?.[LTE]).toEqual(new Date('2026-12-02T00:00:00Z'));
    expect(() => auditWhere({ from: '2026-12-03T00:00:00Z', to: '2026-12-02T00:00:00Z' })).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'query.from' }));
  });
});

describe('zip', () => {
  const at = new Date('2026-12-04T12:34:56.000Z');

  it('writes an archive that reads back with every byte and name', async () => {
    const entries = [
      { name: 'org.json', data: Buffer.from('{"name":"Компания"}\n') },
      { name: 'dir/empty.json', data: Buffer.alloc(0) },
      { name: 'big.json', data: Buffer.from('x'.repeat(100_000)) },
    ];
    const archive = await zip(entries, at);
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    const read = unzip(archive);
    expect(read.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    read.forEach((entry, i) => expect(entry.data.equals(entries[i]!.data)).toBe(true));
    // deflate: a repetitive file is far smaller in the archive
    expect(archive.length).toBeLessThan(10_000);
  });

  it('an entry fed as many asynchronous chunks equals the whole file', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 200; i++) yield await Promise.resolve(Buffer.from(`line ${i} ${'y'.repeat(i)}\n`));
    }
    const writer = new ZipWriter(at);
    await writer.add('a.json', chunks());
    const whole = Buffer.concat(Array.from({ length: 200 }, (_, i) => Buffer.from(`line ${i} ${'y'.repeat(i)}\n`)));
    expect(unzip(writer.finish())[0]?.data.equals(whole)).toBe(true);
  });

  it('an error of the source fails the entry', async () => {
    async function* broken(): AsyncGenerator<Buffer> {
      yield await Promise.resolve(Buffer.from('a'));
      throw new Error('read failed');
    }
    await expect(new ZipWriter(at).add('a.json', broken())).rejects.toThrow('read failed');
  });

  it('a compressor that fails while the source is still being read rejects the entry once, nothing left unhandled', async () => {
    let calls = 0;
    const failing = (): Transform =>
      new Transform({
        transform(chunk: Buffer, _encoding, callback): void {
          calls += 1;
          if (calls === 2) callback(new Error('zlib failed'));
          else callback(null, chunk);
        },
      });
    async function* slow(): AsyncGenerator<Buffer> {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield Buffer.from(`chunk ${i}`);
      }
    }
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      await expect(new ZipWriter(at, failing).add('a.json', slow())).rejects.toThrow('zlib failed');
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  it('an empty archive is only the end record', async () => {
    expect(await zip([], at)).toHaveLength(22);
    expect(unzip(await zip([], at))).toEqual([]);
  });

  it('refuses names that could leave the target directory, and repeated names', async () => {
    for (const name of ['../x', '/abs', 'a/../b', 'a\\b', '', 'a//b', './x', 'C:x']) {
      await expect(zip([{ name, data: Buffer.alloc(1) }], at)).rejects.toThrow(RangeError);
    }
    await expect(zip([{ name: 'a', data: Buffer.alloc(1) }, { name: 'a', data: Buffer.alloc(1) }], at)).rejects.toThrow(RangeError);
  });

  it('unzip notices a damaged entry', async () => {
    const archive = await zip([{ name: 'a.json', data: Buffer.from('hello hello hello') }], at);
    const bad = Buffer.from(archive);
    const body = deflateRawSync(Buffer.from('HELLO hello hello'));
    body.copy(bad, 30 + 'a.json'.length);
    expect(() => unzip(bad)).toThrow();
  });
});

describe('export helpers', () => {
  it('the keyset condition is (k1, k2) > (v1, v2)', () => {
    expect(after(['id'], null)).toEqual({});
    expect(after(['at', 'id'], { at: 1, id: 'x' })).toEqual({ [OR]: [{ at: { [GT]: 1 } }, { at: 1, id: { [GT]: 'x' } }] });
  });

  it('one budget for all files: refused as soon as the total passes it', () => {
    const budget = new Budget(10);
    budget.take(6);
    expect(() => budget.take(5)).toThrow(expect.objectContaining({ code: 'limit_reached' }));
  });
});

describe('exportCompany batches', () => {
  it('reads every table in keyset batches; the audit log in batches of 200 rows', async () => {
    const limits: Record<string, number[]> = {};
    const models = new Proxy(
      {},
      {
        get: (_target, name: string) => ({
          findOne: () => Promise.resolve(name === 'Org' ? { id: 'org', name: 'Org', slug: 'org', region: 'eu', timezone: 'UTC', aiEnabled: true, deletionRequestedAt: null, createdAt: at0, updatedAt: at0 } : null),
          findAll: (query: { limit?: number }) => {
            (limits[name] ??= []).push(query.limit ?? -1);
            return Promise.resolve([]);
          },
        }),
      },
    );
    const at0 = new Date('2026-12-04T00:00:00.000Z');
    const scope = { models, transaction: {}, orgId: 'org' } as unknown as Parameters<typeof exportCompany>[0];
    const { files } = await exportCompany(scope, at0);
    expect(limits['AuditLog']).toEqual([AUDIT_EXPORT_BATCH]);
    expect(AUDIT_EXPORT_BATCH).toBe(200);
    expect(limits['Environment']).toEqual([EXPORT_BATCH]);
    expect(files).toContain('audit_log.json');
  });
});

describe('heavy reads gate', () => {
  const now = new Date('2026-12-04T12:00:00.000Z');
  const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve = (): void => undefined;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it('a second export while one runs is refused with 429, also for another company', async () => {
    const gate = new HeavyReads({ exports: 1, csv: 2, exportCooldownMs: 1000 });
    const hold = deferred();
    const first = gate.run('export', 'a', now, () => hold.promise);
    await expect(gate.run('export', 'b', now, () => Promise.resolve())).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
    hold.resolve();
    await first;
    await expect(gate.run('export', 'b', now, () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('after a finished export the company waits for the cooldown; a failed one does not count', async () => {
    const gate = new HeavyReads({ exports: 1, csv: 2, exportCooldownMs: 1000 });
    await expect(gate.run('export', 'a', now, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await gate.run('export', 'a', now, () => Promise.resolve());
    const refused = gate.run('export', 'a', new Date(now.getTime() + 999), () => Promise.resolve());
    await expect(refused).rejects.toMatchObject({ code: 'rate_limited', headers: { 'retry-after': '1' } });
    await expect(gate.run('export', 'a', new Date(now.getTime() + 1000), () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('an export refused as too large (limit_reached) starts the cooldown as well', async () => {
    const gate = new HeavyReads({ exports: 1, csv: 2, exportCooldownMs: 1000 });
    await expect(gate.run('export', 'a', now, () => Promise.reject(new ApiError('limit_reached', 'too large')))).rejects.toMatchObject({ code: 'limit_reached' });
    await expect(gate.run('export', 'a', new Date(now.getTime() + 500), () => Promise.resolve())).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(gate.run('export', 'b', now, () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('CSV exports have their own small limit and no cooldown', async () => {
    const gate = new HeavyReads({ exports: 1, csv: 2, exportCooldownMs: 1000 });
    const hold = deferred();
    const running = [gate.run('csv', 'a', now, () => hold.promise), gate.run('csv', 'a', now, () => hold.promise)];
    await expect(gate.run('csv', 'b', now, () => Promise.resolve())).rejects.toMatchObject({ code: 'rate_limited' });
    // an export is not blocked by CSV exports
    await expect(gate.run('export', 'b', now, () => Promise.resolve(2))).resolves.toBe(2);
    hold.resolve();
    await Promise.all(running);
    await expect(gate.run('csv', 'a', now, () => Promise.resolve(3))).resolves.toBe(3);
  });
});

describe('routes', () => {
  it('every route names the action whose role is the role of its descriptor (Q-34), no endpoint twice', () => {
    const routes = collectRoutes([tokens, audit]);
    const byId = Object.fromEntries(routes.map((r) => [r.endpoint.id, r.action]));
    expect(byId).toEqual({
      'orgs.apiTokens.list': 'tokens.manage',
      'orgs.apiTokens.create': 'tokens.manage',
      'orgs.apiTokens.revoke': 'tokens.manage',
      'orgs.audit': 'audit.view',
      'orgs.export': 'org.export',
      'orgs.usage': 'view',
    });
  });

  it('the token authenticator is registered through apiModule.authenticators', () => {
    expect(tokens.authenticators).toHaveLength(1);
    expect(audit.authenticators ?? []).toHaveLength(0);
  });

  it('usage is served with the descriptor of the contracts, which the endpoint list (OpenAPI) holds (T-152)', () => {
    const usage = collectRoutes([audit]).find((r) => r.endpoint.id === 'orgs.usage');
    expect(usage?.endpoint).toBe(orgsUsage);
    expect(orgsEndpoints).toContain(orgsUsage);
  });

  it('usage has the shape the web reads', () => {
    expect(orgsUsage.path).toBe('/api/v1/orgs/{org}/usage');
    expect(Object.keys(UsageResponse.shape).sort()).toEqual(['checks', 'environments', 'members', 'pending_invites', 'services', 'status_pages']);
  });
});
