// The answer of GET /overview from what read.ts and the figures of the services module read. Pure: tested without a database.
import { MAX_OVERVIEW_AGENTS, MAX_OVERVIEW_INCIDENTS, MAX_OVERVIEW_REGIONS, OVERVIEW_DAYS, type Overview, USUAL_WINDOW_DAYS } from '@dozor/contracts/services';
import { SERVICE_TYPES } from '@dozor/contracts/common';
import { objectView, type Subject } from '@dozor/core/config';
import type { z } from 'zod';
import { FoundationError } from '../../app/index.ts';
import { type DayCount, historyDays } from '../services/history.ts';
import { type Figures, stateOf, uptimeOf } from '../services/overview.ts';
import type { DayParams } from '../services/read-params.ts';
import type { StoredService } from '../services/store.ts';
import type { OverviewParams } from './params.ts';
import { type BannerIncident, type CertificateLook, type CheckSummary, daysLeftByService, expiringCount, type RootIncident, type UsualLatency } from './read.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The type of a stored service; the column has the same check, so anything else is broken data. */
function serviceTypeOf(type: string): (typeof SERVICE_TYPES)[number] {
  const known = SERVICE_TYPES.find((t) => t === type);
  if (known === undefined) throw new FoundationError('overview: unknown service type');
  return known;
}

/** The first UTC day of the strips: OVERVIEW_DAYS days, the last one today. */
export const stripStart = (now: Date): Date => new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - (OVERVIEW_DAYS - 1) * DAY_MS);

/** The first UTC day of the usual response time: USUAL_WINDOW_DAYS days, the last one today. */
export const usualStart = (now: Date): Date => new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - (USUAL_WINDOW_DAYS - 1) * DAY_MS);

/** One state per UTC day, oldest first, the last one today (core classification, DayParams). */
export function stripOf(counts: readonly DayCount[], now: Date, params: DayParams): ('none' | 'up' | 'degraded' | 'down')[] {
  const from = stripStart(now);
  const to = new Date(from.getTime() + OVERVIEW_DAYS * DAY_MS);
  return historyDays(counts, from, to, now, params).days.map((d) => d.state);
}

export interface OverviewInput {
  readonly now: Date;
  readonly env: string | null;
  /** The environments shown. */
  readonly envIds: readonly string[];
  readonly companyEnvIds: readonly string[];
  readonly subject: Subject;
  /** Every service in view, sorted by name; the answer holds the first `maxServices`. */
  readonly services: readonly StoredService[];
  readonly maxServices: number;
  readonly figures: ReadonlyMap<string, Figures>;
  /** Visible open incidents, newest first. */
  readonly incidents: readonly BannerIncident[];
  /** Root incident id -> its service and environment. */
  readonly roots: ReadonlyMap<string, RootIncident>;
  /** Services the causes name (with their environments, for objectView), by id. */
  readonly causeServices: ReadonlyMap<string, StoredService>;
  readonly memberNames: ReadonlyMap<string, string>;
  readonly summaries: ReadonlyMap<string, CheckSummary>;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly days: ReadonlyMap<string, readonly DayCount[]>;
  readonly mtta: number | null;
  readonly certificates: readonly CertificateLook[];
  /** Usual and slow response times per service (USUAL_WINDOW_DAYS). */
  readonly latency: ReadonlyMap<string, UsualLatency>;
  readonly sloTarget: number | null;
  readonly params: OverviewParams;
  readonly dayParams: DayParams;
}

function causeOf(incident: BannerIncident, input: OverviewInput): z.input<typeof Overview>['open_incidents'][number]['cause'] {
  if (incident.groupedInto === null) return null;
  const root = input.roots.get(incident.groupedInto);
  // A root incident of an environment not shown is not named: its environment is outside the answer (Q-51).
  if (root === undefined || !input.envIds.includes(root.envId)) return null;
  const service = input.causeServices.get(root.serviceId);
  if (service === undefined) return null;
  // A cause in a service the member does not see is not named (Q-51).
  const view = objectView(input.subject, { kind: 'service', envIds: service.envs.map((e) => e.envId) }, input.companyEnvIds);
  return view.visible ? { incident_id: incident.groupedInto, service_id: service.id, name: service.name } : null;
}

export function buildOverview(input: OverviewInput): z.input<typeof Overview> {
  const services = input.services.slice(0, input.maxServices);
  const states = services.map((s) => stateOf(s.id, input.incidents, input.figures.get(s.id)));
  const namesShown = input.subject.envScope === null || input.params.agentNamesForLimited;
  const daysLeft = daysLeftByService(input.certificates, input.now);
  let counted = 0;
  let failed = 0;
  let checks = 0;
  for (const s of services) {
    const f = input.figures.get(s.id);
    counted += f?.counted ?? 0;
    failed += f?.failed ?? 0;
    checks += input.summaries.get(s.id)?.checks ?? 0;
  }
  return {
    as_of: input.now.toISOString(),
    env_id: input.env,
    // More services than one answer holds: the first ones by name, and the client says so.
    truncated: input.services.length > services.length,
    services: services.map((s, index) => {
      const f = input.figures.get(s.id);
      const summary = input.summaries.get(s.id);
      return {
        id: s.id,
        name: s.name,
        type: serviceTypeOf(s.type),
        state: states[index] ?? 'no_data',
        uptime: f === undefined ? null : uptimeOf(f.counted, f.failed),
        p95_ms: f?.p95 ?? null,
        env_ids: s.envs.map((e) => e.envId).filter((id) => input.envIds.includes(id)),
        check_kinds: [...(summary?.kinds ?? [])],
        regions: (summary?.regions ?? []).slice(0, MAX_OVERVIEW_REGIONS),
        agents: (summary?.agentIds ?? [])
          .flatMap((id) => {
            const name = input.agentNames.get(id);
            // An agent that no longer exists is left out.
            return name === undefined ? [] : [{ id, name: namesShown ? name : null }];
          })
          .slice(0, MAX_OVERVIEW_AGENTS),
        days: stripOf(input.days.get(s.id) ?? [], input.now, input.dayParams),
        ssl_days_left: daysLeft.get(s.id) ?? null,
        usual_ms: input.latency.get(s.id)?.usual ?? null,
        slow_ms: input.latency.get(s.id)?.slow ?? null,
      };
    }),
    open_incidents: input.incidents.slice(0, MAX_OVERVIEW_INCIDENTS).map((i) => ({
      id: i.id,
      number: i.number,
      service_id: i.serviceId,
      env_id: i.envId,
      severity: i.severity,
      status: i.status,
      opened_at: i.startedAt.toISOString(),
      title: i.title,
      acked_at: i.ackedAt?.toISOString() ?? null,
      acked_by: i.ackedBy,
      acked_by_name: i.ackedBy === null ? null : (input.memberNames.get(i.ackedBy) ?? null),
      cause: causeOf(i, input),
    })),
    kpis: {
      services_total: services.length,
      services_ok: states.filter((st) => st === 'ok').length,
      services_failing: states.filter((st) => st === 'warning' || st === 'critical').length,
      open_incidents: input.incidents.length,
      uptime: uptimeOf(counted, failed),
      checks_total: checks,
      mtta: input.mtta,
      ssl_expiring: expiringCount(input.certificates, input.now, input.params.sslExpiringDays),
      slo_target: input.sloTarget,
    },
  };
}
