// What the service screen reads (K5, K3): the deploys of a service with the first incident after each, and metrics from check results.
// Pure shaping here; the handlers (module.ts) read, this file turns rows into the answer of the contract.
import type { DeployRecord, IncidentRecord } from './models.ts';

/** `first_incident`: the first incident of the service within 24 hours after a deploy (contract FIRST_INCIDENT_WINDOW_S). */
export const FIRST_INCIDENT_WINDOW_MS = 24 * 3_600_000;
/** Incidents read for one page of deploys: the page spans days, an incident storm beyond this only costs the oldest marks their note. */
export const MAX_INCIDENTS_PER_PAGE = 1000;
const TITLE_MAX = 200;

// Control and format characters (also line breaks) are not allowed in a contract text.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** "INC-147 · title", cleaned and cut to the contract. */
export function incidentTitle(incident: Pick<IncidentRecord, 'number' | 'title'>): string {
  const number = incident.number === undefined ? '' : `INC-${String(incident.number)}`;
  const title = (incident.title ?? '').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const joined = number === '' ? title : title === '' ? number : `${number} · ${title}`;
  const chars = [...joined];
  return (chars.length <= TITLE_MAX ? joined : chars.slice(0, TITLE_MAX).join('').trimEnd()) || 'INC';
}

/**
 * For each deploy the earliest incident of the same environment that started in [deploy.at, deploy.at + 24 h]. `incidents` are the
 * incidents of the service in these environments, in any order.
 */
export function firstIncidents(deploys: readonly DeployRecord[], incidents: readonly IncidentRecord[]): ReadonlyMap<string, { title: string; after_s: number } | null> {
  const sorted = [...incidents].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || (a.id < b.id ? -1 : 1));
  const found = new Map<string, { title: string; after_s: number } | null>();
  for (const deploy of deploys) {
    const at = deploy.at.getTime();
    const hit = sorted.find((incident) => incident.envId === deploy.envId && incident.startedAt.getTime() >= at && incident.startedAt.getTime() <= at + FIRST_INCIDENT_WINDOW_MS);
    found.set(deploy.id, hit === undefined ? null : { title: incidentTitle(hit), after_s: Math.floor((hit.startedAt.getTime() - at) / 1000) });
  }
  return found;
}
