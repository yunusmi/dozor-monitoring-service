import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { endpoints as ALL_ENDPOINTS } from '../../../../packages/contracts/src/all-endpoints.ts';
import { ENDPOINT_TABLE } from '../../../../packages/contracts/src/endpoint-table.ts';
import { NoBody, NONE, PATH_TOKEN, PUBLIC, USER } from '@dozor/contracts/common';
import { heartbeatFail, heartbeatFinish, heartbeatPing, heartbeatStart } from '@dozor/contracts/heartbeat';
import { bodyPolicyOf, isEmptyBody, NO_BODY_MAX_BYTES } from './body-policy.ts';
import { DEFAULT_BODY_LIMITS } from './json-body.ts';

describe('which routes take a body (T-211)', () => {
  it('an empty schema under any wrappers takes none; one with a field, a catchall or an unknown shape takes one', () => {
    expect(isEmptyBody(NoBody)).toBe(true);
    expect(isEmptyBody(NONE.body)).toBe(true);
    expect(isEmptyBody(z.strictObject({}))).toBe(true);
    expect(isEmptyBody(z.object({}))).toBe(true);
    expect(isEmptyBody(z.strictObject({}).nullable().optional())).toBe(true);
    expect(isEmptyBody(z.strictObject({}).default({}))).toBe(true);
    expect(isEmptyBody(z.undefined())).toBe(true);
    expect(isEmptyBody(z.strictObject({ a: z.string() }).optional())).toBe(false);
    expect(isEmptyBody(z.looseObject({}))).toBe(false);
    expect(isEmptyBody(z.object({}).catchall(z.string()))).toBe(false);
    expect(isEmptyBody(z.union([z.strictObject({}), z.strictObject({ a: z.string() })]))).toBe(false);
    expect(isEmptyBody(z.unknown())).toBe(false);
    expect(isEmptyBody(undefined)).toBe(false);
    expect(isEmptyBody({ _zod: { def: { type: 42 } } })).toBe(false);
  });

  it('a heartbeat URL ignores a small body; another route without a body checks it as JSON; a body route reads 1 MiB of JSON', () => {
    for (const endpoint of [heartbeatPing, heartbeatStart, heartbeatFinish, heartbeatFail]) {
      expect(bodyPolicyOf(endpoint), endpoint.id).toEqual({ kind: 'none', maxBytes: NO_BODY_MAX_BYTES, dropsNonJson: true });
    }
    expect(bodyPolicyOf({ auth: PUBLIC, body: NoBody })).toEqual({ kind: 'none', maxBytes: NO_BODY_MAX_BYTES, dropsNonJson: false });
    expect(bodyPolicyOf({ auth: [...PATH_TOKEN, ...USER], body: NoBody })).toMatchObject({ kind: 'none', dropsNonJson: false });
    expect(bodyPolicyOf({ auth: [], body: NoBody })).toMatchObject({ kind: 'none', dropsNonJson: false });
    expect(bodyPolicyOf({ auth: PATH_TOKEN, body: z.strictObject({ a: z.string() }) })).toEqual({ kind: 'json', limits: DEFAULT_BODY_LIMITS });
    expect(NO_BODY_MAX_BYTES).toBeLessThanOrEqual(64);
  });

  it('every GET of the contracts (the public status page, RSS and badge too) takes no body; the table agrees with the schema', () => {
    const gets = ALL_ENDPOINTS.filter((endpoint) => endpoint.method === 'GET');
    expect(gets.length).toBeGreaterThan(0);
    for (const endpoint of gets) expect(bodyPolicyOf(endpoint).kind, endpoint.id).toBe('none');
    const publicGets = gets.filter((endpoint) => endpoint.path.startsWith('/public/v1/'));
    expect(publicGets.length).toBeGreaterThan(0);
    // A route with fields in its body keeps the JSON limits.
    const withBody = ALL_ENDPOINTS.filter((endpoint) => bodyPolicyOf(endpoint).kind === 'json');
    expect(withBody.length).toBeGreaterThan(0);
    for (const endpoint of withBody) expect(endpoint.method, endpoint.id).not.toBe('GET');
    // The reviewed endpoint table of the contracts marks a route without a body `b-`: the same routes, by its own walk of the schema.
    const tableNoBody = new Set(ENDPOINT_TABLE.filter((row) => /q(?:-|[0-9a-f]{8})b- r/.test(row)).map((row) => row.split(' ')[0]));
    const policyNoBody = new Set(ALL_ENDPOINTS.filter((endpoint) => bodyPolicyOf(endpoint).kind === 'none').map((endpoint) => endpoint.id));
    expect(tableNoBody.size).toBeGreaterThan(10);
    expect([...policyNoBody].sort()).toEqual([...tableNoBody].sort());
  });
});
