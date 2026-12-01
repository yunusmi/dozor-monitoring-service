// Status page state: a component shows the worst state among the open incidents of its services.
// The product rules (which severity gives which state, where maintenance ranks, what an empty or unknown component
// shows) are an explicit policy without defaults: open question Q-33.

import { assertArray, assertObject, invalid, SloError } from './errors.ts';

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
  /** Incident data unknown (null) while maintenance of the component is running ('maintenance' shows the works). */
  readonly noDataDuringMaintenance: ComponentState;
}

export interface OpenIncident {
  readonly serviceIds: readonly string[];
  readonly severity: 'warning' | 'critical';
  /** Incident raised during planned works (BUSINESS_LOGIC 4.5): counts as maintenance. */
  readonly maintenance?: boolean;
  /** Explicit state set by the on-call person; wins over the derived one and over `maintenance`. null: none. */
  readonly stateOverride?: ComponentState | null;
}

export interface StatusComponent {
  readonly id: string;
  readonly serviceIds: readonly string[];
}

/** A component with its own incident data: one component may be unknown (null) while the others are known. */
export interface PageComponent extends StatusComponent {
  readonly openIncidents: readonly OpenIncident[] | null;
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
  if (typeof policy !== 'object' || policy === null || typeof policy.ranks !== 'object' || policy.ranks === null) {
    throw new SloError('invalid_policy', 'policy with ranks is required');
  }
  for (const s of COMPONENT_STATES) {
    if (!Number.isInteger(policy.ranks[s])) throw new SloError('invalid_policy', `rank of ${s} must be an integer`);
  }
  for (const k of ['warning', 'criticalPartial', 'criticalFull', 'noServices', 'noData', 'noDataDuringMaintenance'] as const) {
    assertState(policy[k], `policy.${k}`);
  }
}

export function worstState(states: readonly ComponentState[], policy: StatusPolicy): ComponentState {
  assertPolicy(policy);
  assertArray(states, 'states');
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

function assertIncident(inc: OpenIncident): void {
  assertObject(inc, 'incident');
  if (inc.severity !== 'warning' && inc.severity !== 'critical') {
    throw new SloError('unknown_severity', `unknown severity ${String(inc.severity)}`);
  }
  assertArray(inc.serviceIds, 'incident.serviceIds');
  if (inc.maintenance !== undefined && typeof inc.maintenance !== 'boolean') throw invalid('incident.maintenance must be true or false');
  if (inc.stateOverride !== undefined && inc.stateOverride !== null) assertState(inc.stateOverride, 'stateOverride');
}

/** A maintenance window that is running now touches the component. */
function underMaintenance(component: StatusComponent, activeMaintenance: readonly MaintenanceWindow[]): boolean {
  assertObject(component, 'component');
  assertArray(component.serviceIds, 'component.serviceIds');
  assertArray(activeMaintenance, 'activeMaintenance');
  const own = new Set(component.serviceIds);
  let found = false;
  for (const w of activeMaintenance) {
    assertObject(w, 'maintenance window');
    assertArray(w.serviceIds, 'maintenance.serviceIds');
    if (w.serviceIds.some((s) => own.has(s))) found = true;
  }
  return found;
}

/**
 * State of one component. `openIncidents` null means the data is unknown (policy.noData, or
 * policy.noDataDuringMaintenance while works are running); undefined is an error, not "no incidents". A critical incident is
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
  const maintenance = underMaintenance(component, activeMaintenance);
  if (openIncidents !== null) assertArray(openIncidents, 'openIncidents');
  if (component.serviceIds.length === 0) return policy.noServices;
  if (openIncidents === null) return maintenance ? policy.noDataDuringMaintenance : policy.noData;
  const own = new Set(component.serviceIds);
  const states: ComponentState[] = [];
  const criticalHit = new Set<string>();
  if (maintenance) states.push('maintenance');
  for (const inc of openIncidents) {
    assertIncident(inc);
    const hit = inc.serviceIds.filter((s) => own.has(s));
    if (hit.length === 0) continue;
    if (inc.stateOverride !== undefined && inc.stateOverride !== null) states.push(inc.stateOverride);
    else if (inc.maintenance === true) states.push('maintenance');
    else if (inc.severity === 'warning') states.push(policy.warning);
    else for (const s of hit) criticalHit.add(s);
  }
  if (criticalHit.size > 0) states.push(criticalHit.size >= own.size ? policy.criticalFull : policy.criticalPartial);
  return worstState(states, policy);
}

export interface PageState {
  readonly state: ComponentState;
  readonly components: readonly {
    readonly id: string;
    readonly state: ComponentState;
    /** false: the incident data of this component is unknown. */
    readonly dataKnown: boolean;
    /** Maintenance is running now, whatever `state` says. */
    readonly maintenance: boolean;
  }[];
}

/**
 * State of the whole page: the worst state of its components, each with incident data known or unknown on its own.
 * A page without components is policy.noData.
 */
export function pageState(
  components: readonly PageComponent[],
  activeMaintenance: readonly MaintenanceWindow[],
  policy: StatusPolicy,
): PageState {
  assertPolicy(policy);
  assertArray(components, 'components');
  if (components.length === 0) return { state: policy.noData, components: [] };
  const list = components.map((c) => {
    const maintenance = underMaintenance(c, activeMaintenance);
    return { id: c.id, state: componentState(c, c.openIncidents, activeMaintenance, policy), dataKnown: c.openIncidents !== null, maintenance };
  });
  return { state: worstState(list.map((c) => c.state), policy), components: list };
}

