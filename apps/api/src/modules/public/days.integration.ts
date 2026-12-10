// The daily bars of a public page over HTTP against the real database of a slot (T-274): days of the company's time zone, cut from the
// hourly aggregates (check_results_1h), a 25 hour autumn day and a 23 hour spring day, an hour exactly at a local midnight, UTC for a
// company in UTC.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import type { SubscriptionMailer } from './mail.ts';
import { publicModule } from './module.ts';

interface Day {
  readonly date: string;
  readonly uptime: number | null;
}
interface Component {
  readonly uptime_90d: number | null;
  readonly days: readonly Day[];
}

const silent: SubscriptionMailer = { send: () => undefined };
const tag = randomUUID().slice(0, 8);
let db: ApiDatabase;
let app: INestApplication;
let base = '';
let now = new Date('2026-10-27T12:00:00Z');
let berlin: Company;
let utc: Company;

/** A service with one check in the company's production environment, its results, and a page showing it. Returns the page slug. */
async function pageWithResults(company: Company, name: string, results: readonly (readonly [string, 'ok' | 'fail'])[]): Promise<string> {
  const service = uuidv7();
  const check = uuidv7();
  const page = uuidv7();
  const slug = `days-${name}-${tag}`;
  await db.tenant(company.orgId, async ({ models, transaction, orgId, query }) => {
    await models.Service.create({ orgId, id: service, name: `svc ${name}`, type: 'http' }, { transaction });
    await models.Check.create({ orgId, id: check, serviceId: service, kind: 'http', config: { url: 'https://example.org/health' }, runFrom: ['fra'] }, { transaction });
    for (const [time, outcome] of results) {
      await query(`INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms) VALUES ($1, $2, $3, $4, 'fra', $5, 100)`, [
        new Date(time),
        orgId,
        check,
        company.envId,
        outcome,
      ]);
    }
    await query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Page', $3, '{}'::jsonb)`, [orgId, page, slug]);
    await query(`INSERT INTO status_components (org_id, id, page_id, name, position, service_ids) VALUES ($1, $2, $3, 'API', 0, $4::uuid[])`, [orgId, uuidv7(), page, [service]]);
  });
  return slug;
}

async function component(slug: string): Promise<Component> {
  const response = await fetch(`${base}/public/v1/${slug}/components`);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const [first] = JSON.parse(text) as Component[];
  if (first === undefined) throw new Error('no component');
  return first;
}

const uptimeOn = (c: Component, date: string): number | null | undefined => c.days.find((d) => d.date === date)?.uptime;

/** Hourly results from `from` (UTC, on the half hour) for `hours` hours, all ok. */
const hourly = (from: string, hours: number): [string, 'ok'][] =>
  Array.from({ length: hours }, (_, i): [string, 'ok'] => [new Date(new Date(from).getTime() + i * 3_600_000).toISOString(), 'ok']);

// The autumn day of Berlin, 2026-10-25: from 2026-10-24T22:00Z (00:00 CEST) to 2026-10-25T23:00Z (00:00 CET), 25 hours.
const AUTUMN: (readonly [string, 'ok' | 'fail'])[] = [
  ['2026-10-24T21:30:00Z', 'ok'], // 23:30 on the 24th in Berlin
  ...hourly('2026-10-24T22:30:00Z', 24), // 00:30 .. 22:30 local (the hour 02:00-03:00 twice)
  ['2026-10-25T22:30:00Z', 'fail'], // 23:30 on the 25th, the 25th hour
  ['2026-10-25T23:00:00Z', 'ok'], // exactly the local midnight: the 26th
  ['2026-10-25T23:30:00Z', 'fail'], // 00:30 on the 26th
];

beforeAll(async () => {
  db = appDatabase();
  const owner = await createPerson(db);
  berlin = await createCompany(db, owner); // the support's companies are in Europe/Berlin
  utc = await createCompany(db, owner);
  await db.tenant(utc.orgId, ({ query, orgId }) => query(`UPDATE orgs SET timezone = 'UTC' WHERE id = $1`, [orgId]));
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    clock: () => now,
    modules: [{ name: 'public', module: publicModule({ settings: { linkKeys: null, publicUrl: null, smtp: null }, mailer: silent }) }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('days of a public page', () => {
  it('Berlin: the 25 hour day holds its 25 hours; an hour at the local midnight is the next day', async () => {
    now = new Date('2026-10-27T12:00:00Z');
    const slug = await pageWithResults(berlin, 'autumn', AUTUMN);
    const c = await component(slug);
    expect(c.days).toHaveLength(90);
    expect(c.days.at(-1)?.date).toBe('2026-10-27');
    expect(uptimeOn(c, '2026-10-24')).toBe(100);
    expect(uptimeOn(c, '2026-10-25')).toBe(96); // 24 of 25
    expect(uptimeOn(c, '2026-10-26')).toBe(50); // the midnight hour (ok) and 00:30 (fail)
    expect(uptimeOn(c, '2026-10-27')).toBeNull();
  });

  it('the same results in a UTC company are cut at UTC midnights', async () => {
    now = new Date('2026-10-27T12:00:00Z');
    const slug = await pageWithResults(utc, 'autumn-utc', AUTUMN);
    const c = await component(slug);
    expect(uptimeOn(c, '2026-10-24')).toBe(100); // 21:30, 22:30, 23:30
    expect(uptimeOn(c, '2026-10-25')).toBe(92); // 00:30 .. 21:30 ok, 22:30 fail, 23:00 ok, 23:30 fail: 23 of 25
    expect(uptimeOn(c, '2026-10-26')).toBeNull();
  });

  it('Berlin: the 23 hour spring day; today is the date of Berlin, not of UTC', async () => {
    // 2026-03-29 runs from 2026-03-28T23:00Z (00:00 CET) to 2026-03-29T22:00Z (00:00 CEST)
    now = new Date('2026-03-30T22:30:00Z'); // 00:30 on the 31st in Berlin, still the 30th in UTC
    const slug = await pageWithResults(berlin, 'spring', [...hourly('2026-03-28T23:30:00Z', 23), ['2026-03-29T22:30:00Z', 'fail']]);
    const c = await component(slug);
    expect(c.days.at(-1)?.date).toBe('2026-03-31');
    expect(c.days[0]?.date).toBe('2026-01-01');
    expect(uptimeOn(c, '2026-03-28')).toBeNull();
    expect(uptimeOn(c, '2026-03-29')).toBe(100); // all 23 hours
    expect(uptimeOn(c, '2026-03-30')).toBe(0);
    expect(c.uptime_90d).toBe(95.833); // 23 of 24
  });

  it('results before the first day or after now are left out', async () => {
    now = new Date('2026-12-05T12:00:00Z');
    // the first day is 2026-09-07 in Berlin, it starts at 2026-09-06T22:00Z
    const slug = await pageWithResults(berlin, 'edges', [
      ['2026-09-06T21:30:00Z', 'fail'],
      ['2026-09-06T22:00:00Z', 'ok'],
      ['2026-12-05T23:30:00Z', 'fail'], // the 6th in Berlin: tomorrow
    ]);
    const c = await component(slug);
    expect(c.days[0]).toEqual({ date: '2026-09-07', uptime: 100, state: 'operational' });
    expect(c.uptime_90d).toBe(100);
  });
});
