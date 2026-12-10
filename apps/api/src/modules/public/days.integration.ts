// The daily bars of a public page over HTTP against the real database of a slot (T-274): days of the company's time zone, cut from the
// hourly aggregates (check_results_1h) at the zone's midnight, UTC for a company in UTC, the window bounded by its first day and by
// tomorrow. The 23 and 25 hour days of the clock changes are covered by days.test.ts (the bounds) and need no database.
// Results are written at the real time (review M-2): the aggregate answers the last hours from the raw results whatever a refresh
// policy of a long-lived slot did before, and the raw results are well inside their retention. The company's zone is chosen so that
// its midnight is the start of the current UTC hour (Etc/GMT±N): the previous hour is yesterday, the current one today.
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
import { addDays, localDate } from './days.ts';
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

const HOUR = 3_600_000;
const silent: SubscriptionMailer = { send: () => undefined };
const tag = randomUUID().slice(0, 8);
let db: ApiDatabase;
let app: INestApplication;
let base = '';
let now = new Date();
let zoned: Company;
let utc: Company;
/** The start of the current UTC hour: midnight in the zone of `zoned`. */
let midnight = 0;
let zone = 'UTC';

/** A service with one check in the company's production environment, its results, and a page showing it. Returns the page slug. */
async function pageWithResults(company: Company, name: string, results: readonly (readonly [number, 'ok' | 'fail'])[]): Promise<string> {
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

beforeAll(async () => {
  midnight = Math.floor(Date.now() / HOUR) * HOUR;
  const hour = new Date(midnight).getUTCHours();
  // Etc/GMT+N is N hours behind UTC: its midnight is at N:00 UTC; Etc/GMT-N is ahead.
  zone = hour === 0 ? 'Etc/GMT' : hour <= 12 ? `Etc/GMT+${String(hour)}` : `Etc/GMT-${String(24 - hour)}`;
  db = appDatabase();
  const owner = await createPerson(db);
  zoned = await createCompany(db, owner);
  utc = await createCompany(db, owner);
  await db.tenant(zoned.orgId, ({ query, orgId }) => query('UPDATE orgs SET timezone = $2 WHERE id = $1', [orgId, zone]));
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
  const results = (): [number, 'ok' | 'fail'][] => [
    [midnight - HOUR + 60_000, 'ok'], // 23:01 yesterday in the zone
    [midnight - 30 * 60_000, 'ok'], // 23:30
    [midnight, 'fail'], // exactly the local midnight: today
    [midnight + 24 * HOUR, 'fail'], // tomorrow: not shown, not counted
  ];

  it('the company zone: the hour before its midnight is yesterday, the hour from it today; tomorrow is left out', async () => {
    const today = localDate(midnight, zone);
    expect(localDate(midnight - 1, zone)).toBe(addDays(today, -1));
    const slug = await pageWithResults(zoned, 'zoned', results());
    now = new Date();
    const c = await component(slug);
    expect(c.days).toHaveLength(90);
    expect(c.days.at(-1)?.date).toBe(today);
    expect(uptimeOn(c, addDays(today, -1))).toBe(100);
    expect(uptimeOn(c, today)).toBe(0);
    expect(c.uptime_90d).toBe(66.667);
  });

  it('the same results in a UTC company are cut at the UTC midnight', async () => {
    const slug = await pageWithResults(utc, 'utc', results());
    now = new Date();
    const c = await component(slug);
    const today = localDate(midnight, 'UTC');
    expect(c.days.at(-1)?.date).toBe(localDate(now.getTime(), 'UTC'));
    if (new Date(midnight).getUTCHours() === 0) {
      expect(uptimeOn(c, today)).toBe(0);
      expect(uptimeOn(c, addDays(today, -1))).toBe(100);
    } else {
      // all three hours are one UTC day
      expect(uptimeOn(c, today)).toBe(66.667);
    }
    expect(c.uptime_90d).toBe(66.667);
  });

  it('the first day starts at its local midnight: an hour before it is left out', async () => {
    const slug = await pageWithResults(zoned, 'first', [
      [midnight - 30 * 60_000, 'ok'],
      [midnight, 'fail'],
    ]);
    // the page looked at 89 days later: the day of `midnight` is its first day
    now = new Date(midnight + 89 * 24 * HOUR + HOUR);
    const c = await component(slug);
    expect(c.days[0]).toEqual({ date: localDate(midnight, zone), uptime: 0, state: 'major_outage' });
    expect(c.uptime_90d).toBe(0);
  });
});
