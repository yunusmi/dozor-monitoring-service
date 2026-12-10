// The one-time action token over HTTP against the database of a slot: a token row as the worker writes it (only the hash), then
// `POST /incidents/{id}/ack` with `Authorization: Bearer dz_ack_...` through the real incidents module. Valid, replayed, refused
// (not used up), another incident (404), another action, expired. Escalate and snooze: incidents.integration.ts (T-239).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { issueToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as incidents } from '../incidents/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as push } from './module.ts';

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let engineer: Person;
let viewer: Person;
let a: Company;

const q = (sql: string, values: unknown[] = []) => db.tenant(a.orgId, async ({ query }) => query(sql, values));

async function newIncident(): Promise<string> {
  const id = uuidv7();
  await q(
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, severity, status, title, started_at, escalate_at,
       escalation_level, escalation_policy_snapshot, opened_round_at)
     VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, 'critical', 'triggered',
       'gateway', now(), now() + interval '5 minutes', 0, $5::jsonb, now())`,
    [a.orgId, id, a.envId, uuidv7(), JSON.stringify({ policyId: 'p', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [] }] })],
  );
  return id;
}

/** A token row as the push sender writes it: only the SHA-256, bound to the incident and the member. */
async function token(incidentId: string, person: Person, expiresInMs = 30 * 60_000, actions: readonly string[] = ['ACK', 'ESCALATE', 'SNOOZE']): Promise<string> {
  const issued = issueToken('ack');
  await q(
    `INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at)
     VALUES ($1, $2, $3, $4, $5, $7::text[], now() + $6::float8 * interval '1 millisecond')`,
    [a.orgId, uuidv7(), incidentId, person.userId, issued.hash, expiresInMs, actions],
  );
  return issued.token.expose();
}

/** POST /incidents/{id}/ack (or /escalate, without a body) with the token as the Bearer. */
async function ack(incidentId: string, bearer: string, route: 'ack' | 'escalate' = 'ack'): Promise<{ status: number; body: Record<string, unknown> & { error?: { code: string } } }> {
  const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, 'idempotency-key': randomUUID() };
  if (route === 'ack') headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1/incidents/${incidentId}/${route}`, {
    method: 'POST',
    headers,
    ...(route === 'ack' ? { body: JSON.stringify({ source: 'ios' }) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  engineer = await createPerson(db);
  a = await createCompany(db, owner);
  await addMember(db, a, engineer, 'engineer');
  viewer = await createPerson(db);
  await addMember(db, a, viewer, 'viewer');
  app = await createApi({ database: db, keyring: parseKeyring(KEY), logger: createLogger(() => undefined), modules: [ws, incidents, push] });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db.close();
});

describe('action token of a push', () => {
  it('valid: acks the incident as its member, marks the token used, audits the member', async () => {
    const id = await newIncident();
    const bearer = await token(id, engineer);
    const answer = await ack(id, bearer);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body).toMatchObject({ id, status: 'acknowledged' });
    const [row] = await q('SELECT status, acked_by FROM incidents WHERE id = $1', [id]);
    expect(row).toEqual({ status: 'acknowledged', acked_by: engineer.userId });
    const used = await q('SELECT used_at FROM ack_tokens WHERE incident_id = $1', [id]);
    expect(used[0]?.['used_at']).toBeInstanceOf(Date);
    const audit = await q("SELECT actor_type, actor_id, source FROM audit_log WHERE object_id = $1 AND action = 'incidents.ack'", [id]);
    // INTERIM until T-152 adds the source `push`: the pipeline audits an action token with source `api`.
    expect(audit).toEqual([{ actor_type: 'user', actor_id: engineer.userId, source: 'push' }]);
  });

  it('replayed: the second use is refused, nothing changes', async () => {
    const id = await newIncident();
    const bearer = await token(id, engineer);
    expect((await ack(id, bearer)).status).toBe(200);
    const again = await ack(id, bearer);
    expect(again.status).toBe(401);
    expect(again.body.error?.code).toBe('token_invalid');
  });

  it('two acks at once with the same token: exactly one 200 and one 401 token_invalid', async () => {
    const id = await newIncident();
    const bearer = await token(id, engineer);
    const answers = await Promise.all([ack(id, bearer), ack(id, bearer)]);
    expect(answers.map((x) => x.status).sort()).toEqual([200, 401]);
    expect(answers.find((x) => x.status === 401)?.body.error?.code).toBe('token_invalid');
    expect(await q("SELECT count(*)::int AS n FROM audit_log WHERE object_id = $1 AND action = 'incidents.ack'", [id])).toEqual([{ n: 1 }]);
  });

  it('a viewer: the ack is refused 403, the incident stays triggered, and the token is NOT used up (a refusal burns nothing)', async () => {
    const id = await newIncident();
    const bearer = await token(id, viewer);
    const answer = await ack(id, bearer);
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe('forbidden');
    expect((await q('SELECT status FROM incidents WHERE id = $1', [id]))[0]?.['status']).toBe('triggered');
    expect((await q('SELECT used_at FROM ack_tokens WHERE incident_id = $1', [id]))[0]?.['used_at']).toBeNull();
    const again = await ack(id, bearer);
    expect([again.status, again.body.error?.code]).toEqual([403, 'forbidden']);
  });

  it('another incident: 404 as if it did not exist, the other incident untouched, and the token still works for its own incident', async () => {
    const own = await newIncident();
    const other = await newIncident();
    const bearer = await token(own, engineer);
    const wrong = await ack(other, bearer);
    expect(wrong.status).toBe(404);
    expect(wrong.body.error?.code).toBe('not_found');
    expect((await q('SELECT status FROM incidents WHERE id = $1', [other]))[0]?.['status']).toBe('triggered');
    expect((await q('SELECT used_at FROM ack_tokens WHERE incident_id = $1', [own]))[0]?.['used_at']).toBeNull();
    expect((await ack(own, bearer)).status).toBe(200);
  });

  it('an action the token was not made for: token_invalid, nothing changes, and the token still works for its own action', async () => {
    const id = await newIncident();
    const bearer = await token(id, engineer, 30 * 60_000, ['ACK']);
    const escalate = await ack(id, bearer, 'escalate');
    expect([escalate.status, escalate.body.error?.code]).toEqual([401, 'token_invalid']);
    expect((await q('SELECT escalation_level, used_at FROM incidents i JOIN ack_tokens t ON t.incident_id = i.id WHERE i.id = $1', [id]))[0]).toEqual({ escalation_level: 0, used_at: null });
    expect((await ack(id, bearer)).status).toBe(200);
    const other = await newIncident();
    const escalateOnly = await token(other, engineer, 30 * 60_000, ['ESCALATE']);
    expect((await ack(other, escalateOnly)).body.error?.code).toBe('token_invalid');
    expect((await ack(other, escalateOnly, 'escalate')).status).toBe(200);
  });

  it('expired: refused with token_expired, the incident stays triggered', async () => {
    const id = await newIncident();
    const bearer = await token(id, engineer, -1000);
    const answer = await ack(id, bearer);
    expect(answer.status).toBe(401);
    expect(answer.body.error?.code).toBe('token_expired');
    expect((await q('SELECT status FROM incidents WHERE id = $1', [id]))[0]?.['status']).toBe('triggered');
  });

  it('a member who left cannot use a token made before', async () => {
    const id = await newIncident();
    const leaver = await createPerson(db);
    await addMember(db, a, leaver, 'engineer');
    const bearer = await token(id, leaver);
    await q('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, leaver.userId]);
    const answer = await ack(id, bearer);
    // the token went with the membership (foreign key ON DELETE CASCADE): unknown token
    expect(answer.status).toBe(401);
    expect(answer.body.error?.code).toBe('token_invalid');
    expect((await q('SELECT status FROM incidents WHERE id = $1', [id]))[0]?.['status']).toBe('triggered');
  });
});
