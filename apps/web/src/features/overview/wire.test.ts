// T-167: A1 through the real client against the contract (features/services/wire.test-utils.ts).
import { ErrorResponse } from '@dozor/contracts/common';
import { endpoints } from '@dozor/contracts/services';
import { afterEach, describe, expect, it } from 'vitest';
import { contractServer, type ContractServer } from '../services/wire.test-utils';
import { createHttpOverviewSource } from './source';

const PROD = '00000000-0000-4000-8000-0000000000e1';
const SVC = '00000000-0000-4000-8000-000000000a01';
const DB = '00000000-0000-4000-8000-000000000a02';
const INC = '00000000-0000-4000-8000-000000000f01';
const CAUSE = '00000000-0000-4000-8000-000000000f02';
const AT = '2026-12-03T03:25:00.000Z';
const overview = {
  as_of: AT,
  env_id: PROD,
  truncated: false,
  services: [{ id: SVC, name: 'payments-api', type: 'http', state: 'critical', uptime: 99.71, p95_ms: null, env_ids: [PROD], check_kinds: ['http', 'ssl'], regions: ['fra', 'hel'], agents: [], days: Array.from({ length: 90 }, () => 'up') }],
  open_incidents: [{ id: INC, number: 142, service_id: SVC, env_id: PROD, severity: 'critical', status: 'acknowledged', opened_at: AT, title: 'payments-api: /health 503', acked_at: AT, acked_by: null, acked_by_name: 'Аня К.', cause: { incident_id: CAUSE, service_id: DB, name: 'postgres-main' } }],
  kpis: { services_total: 1, services_ok: 0, services_failing: 1, open_incidents: 1, uptime: 99.71, checks_total: 2, mtta: 100, ssl_expiring: 0, slo_target: null },
};

let server: ContractServer | null = null;
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});

describe('A1 speaks the contract', () => {
  it('reads GET /overview of the environment, or of every environment in scope', async () => {
    server = contractServer(endpoints, ErrorResponse, () => ({ body: overview }));
    const source = createHttpOverviewSource(server.api);
    const snapshot = await source.load({ envId: PROD }, new AbortController().signal);
    expect(snapshot.services[0]).toMatchObject({ id: SVC, state: 'critical', checkKinds: ['http', 'ssl'], uptimePct: 99.71 });
    expect(snapshot.incidents[0]).toMatchObject({ id: INC, ackedByName: 'Аня К.', cause: { incidentId: CAUSE, serviceId: DB } });
    expect(snapshot.kpis).toMatchObject({ servicesTotal: 1, checksTotal: 2, mttaSeconds: 100 });
    await source.load({ envId: null }, new AbortController().signal);
    expect(server.calls.map((c) => [c.endpoint, c.query])).toEqual([['overview.get', { env: PROD }], ['overview.get', {}]]);
  });
});
