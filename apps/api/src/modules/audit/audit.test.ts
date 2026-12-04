import 'reflect-metadata';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { collectRoutes } from '../../app/bootstrap.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { AUDIT_CSV_COLUMNS, auditCsvLine, BOM, csvField, csvLine } from './csv.ts';
import { auditWhere } from './filters.ts';
import { apiModule as audit } from './module.ts';
import { orgsUsage, UsageResponse } from './usage.ts';
import { unzip, zip } from './zip.ts';

const OR = Symbol.for('or');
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

  it('from and to are inclusive bounds; from after to is refused', () => {
    const where = auditWhere({ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }) as Record<string, Record<symbol, Date>>;
    expect(where['at']?.[GTE]).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(where['at']?.[LTE]).toEqual(new Date('2026-12-02T00:00:00Z'));
    expect(() => auditWhere({ from: '2026-12-03T00:00:00Z', to: '2026-12-02T00:00:00Z' })).toThrow(expect.objectContaining({ code: 'validation_failed', field: 'query.from' }));
  });
});

describe('zip', () => {
  const at = new Date('2026-12-04T12:34:56.000Z');

  it('writes an archive that reads back with every byte and name', () => {
    const entries = [
      { name: 'org.json', data: Buffer.from('{"name":"Компания"}\n') },
      { name: 'dir/empty.json', data: Buffer.alloc(0) },
      { name: 'big.json', data: Buffer.from('x'.repeat(100_000)) },
    ];
    const archive = zip(entries, at);
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    const read = unzip(archive);
    expect(read.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    read.forEach((entry, i) => expect(entry.data.equals(entries[i]!.data)).toBe(true));
    // deflate: a repetitive file is far smaller in the archive
    expect(archive.length).toBeLessThan(10_000);
  });

  it('an empty archive is only the end record', () => {
    expect(zip([], at)).toHaveLength(22);
    expect(unzip(zip([], at))).toEqual([]);
  });

  it('refuses names that could leave the target directory, and repeated names', () => {
    for (const name of ['../x', '/abs', 'a/../b', 'a\\b', '', 'a//b', './x', 'C:x']) {
      expect(() => zip([{ name, data: Buffer.alloc(1) }], at)).toThrow(RangeError);
    }
    expect(() => zip([{ name: 'a', data: Buffer.alloc(1) }, { name: 'a', data: Buffer.alloc(1) }], at)).toThrow(RangeError);
  });

  it('unzip notices a damaged entry', () => {
    const archive = zip([{ name: 'a.json', data: Buffer.from('hello hello hello') }], at);
    const bad = Buffer.from(archive);
    const body = deflateRawSync(Buffer.from('HELLO hello hello'));
    body.copy(bad, 30 + 'a.json'.length);
    expect(() => unzip(bad)).toThrow();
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

  it('usage has the shape the web reads', () => {
    expect(orgsUsage.path).toBe('/api/v1/orgs/{org}/usage');
    expect(Object.keys(UsageResponse.shape).sort()).toEqual(['checks', 'environments', 'members', 'pending_invites', 'services', 'status_pages']);
  });
});
