// Status page state: a component shows the worst state among the open incidents of its services.
// The product rules (which severity gives which state, where maintenance ranks, what an empty or unknown component
// shows) are an explicit policy without defaults: open question Q-33.

import { SloError } from './errors.ts';

export type ComponentState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'maintenance';

/** Canonical order; it also breaks ties between equal ranks. */
export const COMPONENT_STATES: readonly ComponentState[] = ['operational', 'maintenance', 'degraded', 'partial_outage', 'major_outage'];

export interface StatusPolicy {
  /** Higher is worse. All five states, integers. */
  readonly ranks: Readonly<Record<ComponentState, number>>;
  /** State of a component with a warning incident. */
  readonly warning: ComponentState;
  /** Critical incidents together touch only some of the component's services. */
  readonly criticalPartial: ComponentState;
  /** Critical incidents together touch every service of the component. */
  readonly criticalFull: ComponentState;
  /** A component without services. */
  readonly noServices: ComponentState;
  /** Incident data unknown (null) or a page without components. */
  readonly noData: ComponentState;
}

export interface OpenIncident {
  readonly serviceIds: readonly string[];
  readonly severity: 'warning' | 'critical';
  /** Incident raised during planned works (BUSINESS_LOGIC 4.5): counts as maintenance. */
  readonly maintenance?: boolean;
  /** Explicit state set by the on-call person; wins over the derived one. */
  readonly stateOverride?: ComponentState;
}

export interface StatusComponent {
  readonly id: string;
  readonly serviceIds: readonly string[];
}

export interface MaintenanceWindow {
  readonly serviceIds: readonly string[];
}

function assertState(value: unknown, what: string): ComponentState {
  const found = COMPONENT_STATES.find((s) => s === value);
  if (found === undefined) throw new SloError('unknown_state', `${what}: unknown state ${String(value)}`);
  return found;
}

export function assertPolicy(policy: StatusPolicy): void {
  for (const s of COMPONENT_STATES) {
    if (!Number.isInteger(policy.ranks[s])) throw new SloError('invalid_policy', `rank of ${s} must be an integer`);
  }
  for (const k of ['warning', 'criticalPartial', 'criticalFull', 'noServices', 'noData'] as const) assertState(policy[k], `policy.${k}`);
}

export function worstState(states: readonly ComponentState[], policy: StatusPolicy): ComponentState {
  assertPolicy(policy);
  let worst: ComponentState | null = null;
  for (const raw of states) {
    const s = assertState(raw, 'state');
    if (worst === null) worst = s;
    else {
      const d = policy.ranks[s] - policy.ranks[worst];
      if (d > 0 || (d === 0 && COMPONENT_STATES.indexOf(s) > COMPONENT_STATES.indexOf(worst))) worst = s;
    }
  }
  return worst ?? 'operational';
}

/**
 * State of one component. `openIncidents` null means the data is unknown (policy.noData). A critical incident is
 * judged by coverage over the union of all open critical incidents: together they hit every service of the
 * component (criticalFull) or only some (criticalPartial). `activeMaintenance` are the windows running now.
 * An unknown severity or override is a typed error.
 */
export function componentState(
  component: StatusComponent,
  openIncidents: readonly OpenIncident[] | null,
  activeMaintenance: readonly MaintenanceWindow[],
  policy: StatusPolicy,
): ComponentState {
  assertPolicy(policy);
  if (component.serviceIds.length === 0) return policy.noServices;
  if (openIncidents === null) return policy.noData;
  const own = new Set(component.serviceIds);
  const states: ComponentState[] = [];
  const criticalHit = new Set<string>();
  for (const w of activeMaintenance) if (w.serviceIds.some((s) => own.has(s))) states.push('maintenance');
  for (const inc of openIncidents) {
    if (inc.severity !== 'warning' && inc.severity !== 'critical') {
      throw new SloError('unknown_severity', `unknown severity ${String(inc.severity)}`);
    }
    const hit = inc.serviceIds.filter((s) => own.has(s));
    if (inc.stateOverride !== undefined) assertState(inc.stateOverride, 'stateOverride');
    if (hit.length === 0) continue;
    if (inc.stateOverride !== undefined) states.push(inc.stateOverride);
    else if (inc.maintenance === true) states.push('maintenance');
    else if (inc.severity === 'warning') states.push(policy.warning);
    else for (const s of hit) criticalHit.add(s);
  }
  if (criticalHit.size > 0) states.push(criticalHit.size >= own.size ? policy.criticalFull : policy.criticalPartial);
  return worstState(states, policy);
}

export interface PageState {
  readonly state: ComponentState;
  readonly components: readonly { readonly id: string; readonly state: ComponentState }[];
}

/** State of the whole page: the worst state of its components; a page without components is policy.noData. */
export function pageState(
  components: readonly StatusComponent[],
  openIncidents: readonly OpenIncident[] | null,
  activeMaintenance: readonly MaintenanceWindow[],
  policy: StatusPolicy,
): PageState {
  assertPolicy(policy);
  if (components.length === 0) return { state: policy.noData, components: [] };
  const list = components.map((c) => ({ id: c.id, state: componentState(c, openIncidents, activeMaintenance, policy) }));
  return { state: worstState(list.map((c) => c.state), policy), components: list };
}

