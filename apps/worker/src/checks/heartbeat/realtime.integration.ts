// T-378: the heartbeat sweep gives its judged results to the incident engine in its own transaction, so an incident a heartbeat opens
// is announced to the panel like any other: ONE `incident.opened` realtime row per incident, in the environment of the incident, also
// when the sweep evaluates the check again (a second tick, a second worker).
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../../incidents/engine.ts';
import { type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase } from '../../integration/support.ts';
import { silentLogger } from '../../logger.ts';
import { readRealtimePayload } from '../../notifier/realtime/event.ts';
import { HeartbeatSweep } from './sweep.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
/** A cron that never fires again: only a /fail judges the job (a failure with no fire to blame). */
const NEVER = { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 };

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
});

const q = (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

/** A heartbeat check whose one failing round opens an incident (flap 1 of 1). */
async function addHeartbeat(c: Company): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await q(
    c,
    `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, flap_n, flap_m, min_locations, heartbeat_token_hash,
                         heartbeat_token_enc)
     VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', 1, 1, 1, $5, $6)`,
    [c.orgId, id, c.serviceId, JSON.stringify(NEVER), hash, enc],
  );
  return id;
}

describe('heartbeat incidents reach the panel (T-378)', () => {
  it('a /fail opens one incident per environment of the check, each announced ONCE in its own environment', async () => {
    const c = await createCompany(app, 0);
    // a second live environment of the service, so the scope of each event is visible
    const europe = uuidv7();
    await q(c, 'INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, true)', [c.orgId, europe, 'Europe', 'europe']);
    await q(c, 'INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, $4, true)', [
      c.orgId,
      c.serviceId,
      europe,
      'https://eu.gateway.example.com',
    ]);
    const checkId = await addHeartbeat(c);
    await q(c, "INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, 'fail')", [c.orgId, uuidv7(), checkId]);

    const sweep = () => new HeartbeatSweep({ app, system, logger: silentLogger, engine: new IncidentEngine({ logger: silentLogger }), seedEveryMs: 0 });
    expect(await sweep().tick()).toMatchObject({ claimed: 1, failed: 0 });
    // evaluated again (the due row made due at once): the same round, nothing new for the engine, nothing new for the panel
    await q(c, 'UPDATE check_due SET due_at = now() WHERE org_id = $1 AND check_id = $2', [c.orgId, checkId]);
    expect(await sweep().tick()).toMatchObject({ claimed: 1, failed: 0 });

    const incidents = await q(c, 'SELECT id, number, env_id, severity FROM incidents WHERE root_check_id = $1 ORDER BY env_id', [checkId]);
    expect(incidents.map((i) => i['env_id'])).toEqual([c.envId, europe].sort());
    const rows = await q(c, "SELECT payload FROM outbox WHERE kind = 'realtime' AND payload->'event'->>'type' LIKE 'incident.%' ORDER BY id");
    const events = rows.map((row) => {
      const read = readRealtimePayload(c.orgId, row['payload']);
      if (!read.ok) throw new Error(`a stored event the relay refuses: ${read.code}`);
      return read.event;
    });
    expect(events).toHaveLength(2);
    for (const incident of incidents) {
      expect(events.filter((e) => e.type === 'incident.opened' && e.data.incident_id === incident['id'])).toEqual([
        expect.objectContaining({
          org_id: c.orgId,
          env_id: incident['env_id'],
          data: { incident_id: incident['id'], number: incident['number'], status: 'triggered', severity: incident['severity'] },
        }),
      ]);
    }
  });
});
