import { hasRole, type Role } from '../../app/public';
import type { messages } from './messages';
import type { SearchHit } from './source';

type MessageKey = Parameters<ReturnType<typeof messages.useT>>[0];

export interface ActionTarget {
  readonly to: string;
  /** Query parameters; a number goes into the address as a plain number (a string '1' would be quoted: hours=%221%22). */
  readonly search?: Readonly<Record<string, string | number>>;
}

export interface SearchAction {
  readonly id: string;
  readonly label: MessageKey;
  readonly params?: Readonly<Record<string, string>>;
  readonly keywords: MessageKey | null;
  readonly target: ActionTarget;
}

interface ActionDef {
  readonly id: string;
  readonly label: MessageKey;
  readonly keywords: MessageKey | null;
  /** Below this role the action is not offered at all (deny by default). The server still decides when it is used. */
  readonly minRole: Role;
  /** Only members without an environment restriction (Q-39, Q-51). */
  readonly unrestrictedScope?: boolean;
  /** Needs the best matching service of the results (the mockup: "Добавить эндпоинт в gateway"). */
  readonly forService?: (service: SearchHit) => { readonly target: ActionTarget; readonly params: Readonly<Record<string, string>> };
  readonly target?: ActionTarget;
}

// Targets are paths of other features (services, maintenance, incidents, on-call); listed in the report for Q-46.
// T-377 (from T-375): `/incidents/history` and `/schedules` were no routes. `/incidents/history` even matched `/incidents/$incidentId`
// and opened "no such incident". The incident history is a view of the incidents page (`/incidents`, view "Решённые"; the page keeps
// the view in its state, not in the URL), and the schedules are the on-call page (`/oncall`). Both are open to a viewer.
// T-409 (from T-377): `/maintenance/new?service=` was no route either. The X6 mockup lists the action ("Тишина для gateway на 1 час"):
// it opens the maintenance page (X4) with `service` and `hours`, and the page opens its form with the service ticked and the window from
// now for one hour; the member still saves it. The role matches the page's planning right (rbac `maintenance.manage`: engineer and up,
// whole company); for anyone else the page ignores the parameters.
const SILENCE_HOURS = 1;
const DEFS: readonly ActionDef[] = [
  { id: 'add-check', label: 'actionAddCheck', keywords: 'keywordsAddService', minRole: 'engineer', forService: (s) => ({ target: { to: `/services/${encodeURIComponent(s.id)}/checks/new` }, params: { name: s.title } }) },
  { id: 'silence', label: 'actionSilence', keywords: 'keywordsSilence', minRole: 'engineer', unrestrictedScope: true, forService: (s) => ({ target: { to: '/maintenance', search: { service: s.id, hours: SILENCE_HOURS } }, params: { name: s.title } }) },
  { id: 'add-service', label: 'actionAddService', keywords: 'keywordsAddService', minRole: 'engineer', target: { to: '/services/new' } },
  { id: 'history', label: 'actionHistory', keywords: 'keywordsHistory', minRole: 'viewer', target: { to: '/incidents' } },
  { id: 'schedules', label: 'actionSchedules', keywords: null, minRole: 'viewer', target: { to: '/oncall' } },
];

export interface ActionContext {
  readonly role: string | null | undefined;
  readonly unrestrictedScope: boolean;
}

/** The actions this member may be offered. Nothing here writes: an action only opens the screen where the server checks the right again. */
export function offeredActions(ctx: ActionContext, topService: SearchHit | null): SearchAction[] {
  const out: SearchAction[] = [];
  for (const def of DEFS) {
    if (!hasRole(ctx.role, def.minRole)) continue;
    if (def.unrestrictedScope === true && !ctx.unrestrictedScope) continue;
    if (def.forService !== undefined) {
      if (topService === null) continue;
      const { target, params } = def.forService(topService);
      out.push({ id: `${def.id}:${topService.id}`, label: def.label, params, keywords: def.keywords, target });
    } else if (def.target !== undefined) {
      out.push({ id: def.id, label: def.label, keywords: def.keywords, target: def.target });
    }
  }
  return out;
}
