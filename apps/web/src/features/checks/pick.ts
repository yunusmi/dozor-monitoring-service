import type { useApi } from '../../app/public';
import { canChange, type Member } from '../services/logic';
import { createHttpServicesSource } from '../services/source';

/**
 * G1 "Новая проверка" and the A1 button "Проверка" (T-390): a check always belongs to a service, so the screen `/checks/new` asks for the
 * service first and then shows the same K1 form a service opens. The picker reads `GET /services` (every page, no environment filter:
 * the services source) and offers only the services the member may change (Q-51 item 6, `canChange`); the server decides again on save.
 */
export interface PickableService {
  readonly id: string;
  readonly name: string;
  /** Every environment the service lives in (the rights rule needs all of them). */
  readonly envIds: readonly string[];
}

export interface ServicePickSource {
  /** Every service the member may see. */
  services(signal: AbortSignal): Promise<readonly PickableService[]>;
}

export function createHttpServicePickSource(api: ReturnType<typeof useApi>): ServicePickSource {
  const services = createHttpServicesSource(api);
  return {
    async services(signal) {
      const rows = await services.list(null, signal);
      return rows.map((r) => ({ id: r.id, name: r.name, envIds: r.envs.map((e) => e.env_id) }));
    },
  };
}

/** What the picker offers: the services the member may change, by name (then id, so equal names keep one order). */
export function pickable(member: Member | null | undefined, list: readonly PickableService[]): readonly PickableService[] {
  return list
    .filter((s) => canChange(member, { envs: s.envIds.map((id) => ({ env_id: id, base_url: null, enabled: true })) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
