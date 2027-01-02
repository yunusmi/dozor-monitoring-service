import type { useApi } from '../../services';
import { parseShift, type ShiftState } from '../desktop';
import { fetchWatch, type WatchedIncident } from '../watch';
import { readCardDetail, readExpectedStatus, readLastFailure, readMemberNames, type CardDetail, type LastFailure } from './model';

/**
 * Where the card reads from. The API in the panel; the demo data (`import.meta.env.DOZOR_DEMO_DATA`) has no API and brings fake.ts.
 *
 * ASSUMED (one place to change), all of them endpoints the panel already calls:
 *  - the open incidents: the shared watch query of the shell (watch.ts, `GET /incidents?status=triggered`), invalidated by the live
 *    connection; the card adds NO poll of its own;
 *  - the card's incident: `GET /incidents/{id}?events_limit=200` (status, who acknowledged, resolution, grouped services), also
 *    invalidated by the live connection (resource `incidents`);
 *  - the second line: the last error of the failing check, read as the incident page reads it (features/incidents/source.ts item 14):
 *    `GET /checks/{root_check_id}/results?env={env_id}&limit=100&from={started_at}`, the newest `outcome: fail`; for a failed status
 *    rule also what the check expects, `GET /checks/{root_check_id}` config.expect.status (read once);
 *  - "Беру": `POST /incidents/{id}/ack {source: 'web'}` with the Idempotency-Key of the press (409: somebody was faster);
 *  - names: `GET /orgs/{org}/members` (a limited member gets 403: the card then says "a teammate");
 *  - "on shift today": `GET /me/shift` (desktop.ts parseShift, failing closed).
 */
export interface CardSource {
  watch(signal: AbortSignal): Promise<WatchedIncident[]>;
  detail(id: string, signal: AbortSignal): Promise<CardDetail>;
  ack(id: string, idempotencyKey: string): Promise<CardDetail>;
  /** The newest failure of the check since `from` (ISO); null when there is none. */
  lastFailure(checkId: string, envId: string, from: string | null, signal: AbortSignal): Promise<LastFailure | null>;
  expectedStatus(checkId: string, signal: AbortSignal): Promise<string | null>;
  members(signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
  shift(signal: AbortSignal): Promise<ShiftState>;
}

export function createHttpCardSource(api: ReturnType<typeof useApi>, orgId: string): CardSource {
  const path = (id: string, tail = ''): string => `/incidents/${encodeURIComponent(id)}${tail}`;
  return {
    watch: (signal) => fetchWatch(api, signal),
    detail: (id, signal) => api.request({ path: path(id), query: { events_limit: 200 }, signal, parse: readCardDetail }),
    ack: (id, idempotencyKey) => api.request({ method: 'POST', path: path(id, '/ack'), idempotencyKey, body: { source: 'web' }, parse: readCardDetail }),
    lastFailure: (checkId, envId, from, signal) => api.request({
      path: `/checks/${encodeURIComponent(checkId)}/results`,
      query: { env: envId, limit: 100, ...(from === null ? {} : { from }) },
      signal,
      parse: readLastFailure,
    }),
    expectedStatus: (checkId, signal) => api.request({ path: `/checks/${encodeURIComponent(checkId)}`, signal, parse: readExpectedStatus }),
    members: (signal) => api.request({ path: `/orgs/${encodeURIComponent(orgId)}/members`, signal, parse: readMemberNames }),
    shift: (signal) => api.request({ path: '/me/shift', signal, parse: parseShift }),
  };
}
