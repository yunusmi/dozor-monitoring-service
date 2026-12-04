import { MaintenanceWindow } from '@dozor/contracts/maintenance';
import { toClient } from '@dozor/contracts/common';
import { listServiceRefs, readPages, type Api, type ServiceRef } from '../slo/shared';

/**
 * API of X4 = `packages/contracts/src/maintenance`: `GET /maintenance` (page; `from`, `to` narrow by time) and `POST /maintenance`.
 * ASSUMPTIONS, one place to change:
 *  - The contract has NO change and NO cancel of a window (only list and create), so the screen only plans; a wrong window is fixed by the backend (gap).
 *  - `repeat` is free text in the contract. The screen sends exactly `weekly` for "repeat every week" and shows `weekly` as such; any other text is shown as it is.
 *    The list returns the STORED windows (one row per window, not per occurrence); the client expands a weekly one to the occurrence
 *    that matters now (`occurrenceAt`, local wall time of the company zone), so the list query does not narrow weekly windows by time: they come however old.
 *  - "Show on the status page and notify subscribers 24 h ahead" is not a field: the server does it for every window (BUSINESS_LOGIC 7), so the form only says it.
 *  - Writes need engineer and an unrestricted environment scope (rbac `maintenance.manage`, reach company); the server decides again.
 *  - The services are `GET /services` (names only).
 */
export const REPEAT_WEEKLY = 'weekly';

export interface WindowRow {
  readonly id: string;
  readonly title: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly serviceIds: readonly string[];
  readonly message: string;
  readonly suppressAlerts: boolean;
  readonly repeat: string | null;
}

export interface WindowInput {
  readonly title: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly serviceIds: readonly string[];
  readonly message: string;
  readonly suppressAlerts: boolean;
  readonly repeat: string | null;
}

export interface MaintenanceSource {
  /** Stored windows: those that end at or after `fromMs` (the screen asks for the last 30 days and everything ahead) and EVERY weekly one (the client expands it). */
  list(fromMs: number, signal: AbortSignal): Promise<readonly WindowRow[]>;
  services(signal: AbortSignal): Promise<readonly ServiceRef[]>;
  create(input: WindowInput, idempotencyKey: string): Promise<WindowRow>;
}

const CLIENT_WINDOW = toClient(MaintenanceWindow);

export function parseWindow(raw: unknown): WindowRow | null {
  const parsed = CLIENT_WINDOW.safeParse(raw);
  if (!parsed.success) return null;
  const w = parsed.data;
  const startsAtMs = Date.parse(w.starts_at);
  const endsAtMs = Date.parse(w.ends_at);
  if (Number.isNaN(startsAtMs) || Number.isNaN(endsAtMs)) return null;
  return { id: w.id, title: w.title, startsAtMs, endsAtMs, serviceIds: [...w.service_ids], message: w.message, suppressAlerts: w.suppress_alerts, repeat: w.repeat };
}

export function createHttpMaintenanceSource(api: Api): MaintenanceSource {
  return {
    // the contract's `from` would also drop a weekly window stored long ago (its occurrences are ahead), and there is no filter on `repeat`:
    // read all and narrow here
    list: async (fromMs, signal) => (await readPages(api, '/maintenance', signal, parseWindow)).filter((w) => w.endsAtMs >= fromMs || w.repeat === REPEAT_WEEKLY),
    services: (signal) => listServiceRefs(api, signal),
    create: (input, idempotencyKey) =>
      api.request({
        method: 'POST', path: '/maintenance', idempotencyKey,
        body: {
          title: input.title,
          starts_at: new Date(input.startsAtMs).toISOString(),
          ends_at: new Date(input.endsAtMs).toISOString(),
          service_ids: [...input.serviceIds],
          message: input.message,
          suppress_alerts: input.suppressAlerts,
          repeat: input.repeat,
        },
        parse: (raw) => {
          const row = parseWindow(raw);
          if (row === null) throw new TypeError('maintenance: unreadable window');
          return row;
        },
      }),
  };
}
