// Status page state: a component shows the worst state among the open incidents of its services.

export type ComponentState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'maintenance';

// Maintenance is planned, so any real incident outranks it; it outranks "operational".
const RANK: Record<ComponentState, number> = {
  operational: 0,
  maintenance: 1,
  degraded: 2,
  partial_outage: 3,
  major_outage: 4,
};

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

export function worstState(states: readonly ComponentState[]): ComponentState {
  let worst: ComponentState = 'operational';
  for (const s of states) if (RANK[s] > RANK[worst]) worst = s;
  return worst;
}

/**
 * State of one component. Derived from an open incident that touches its services: warning = degraded;
 * critical = major outage when it hits every service of the component, partial outage when only some.
 * `activeMaintenance` are the windows that are running now.
 */
export function componentState(
  component: StatusComponent,
  openIncidents: readonly OpenIncident[],
  activeMaintenance: readonly MaintenanceWindow[] = [],
): ComponentState {
  const own = new Set(component.serviceIds);
  const states: ComponentState[] = [];
  for (const w of activeMaintenance) if (w.serviceIds.some((s) => own.has(s))) states.push('maintenance');
  for (const inc of openIncidents) {
    const hit = new Set(inc.serviceIds.filter((s) => own.has(s)));
    if (hit.size === 0) continue;
    if (inc.stateOverride) states.push(inc.stateOverride);
    else if (inc.maintenance) states.push('maintenance');
    else if (inc.severity === 'warning') states.push('degraded');
    else states.push(hit.size >= own.size ? 'major_outage' : 'partial_outage');
  }
  return worstState(states);
}

export interface PageState {
  readonly state: ComponentState;
  readonly components: readonly { readonly id: string; readonly state: ComponentState }[];
}

/** State of the whole page: the worst state of its components. A page without components is operational. */
export function pageState(
  components: readonly StatusComponent[],
  openIncidents: readonly OpenIncident[],
  activeMaintenance: readonly MaintenanceWindow[] = [],
): PageState {
  const list = components.map((c) => ({ id: c.id, state: componentState(c, openIncidents, activeMaintenance) }));
  return { state: worstState(list.map((c) => c.state)), components: list };
}
