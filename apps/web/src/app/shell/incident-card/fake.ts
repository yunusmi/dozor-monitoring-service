import { DEMO_ENV_PROD_ID, DEMO_USER_ID } from '../../session/fake';
import type { WatchedIncident } from '../watch';
import type { CardDetail } from './model';
import type { CardSource } from './source';

/** INC-147 of the incidents demo data (features/incidents/fake.ts uuid(1)): "Открыть" leads to its page there. */
export const DEMO_CARD_INCIDENT_ID = '00000000-0000-4000-8000-000000000001';
/** The demo "fails" this long after the panel opened, as a live event would arrive. */
export const DEMO_CARD_DELAY_MS = 3000;

export interface FakeCardSource extends CardSource {
  stop(): void;
}

/**
 * The demo card (public demo and `vite --mode demo`): nothing is open when the panel loads; a few seconds later a critical incident
 * "arrives" (`onChange` stands for the live connection and makes the shell read again). "Беру" takes it as the demo user. The person is
 * on shift, so the offer of browser notifications is shown too.
 */
export function createFakeCardSource(onChange: () => void, delayMs: number = DEMO_CARD_DELAY_MS): FakeCardSource {
  let open: WatchedIncident[] = [];
  const startedAt = new Date().toISOString();
  let detail: CardDetail = { status: 'triggered', ackedBy: null, startedAt, resolvedAt: null, grouped: 2 };
  const timer = setTimeout(() => {
    open = [{ id: DEMO_CARD_INCIDENT_ID, number: 147, envId: DEMO_ENV_PROD_ID, severity: 'critical', title: 'gateway · http', startedAt, manual: false }];
    onChange();
  }, delayMs);
  const known = (id: string): void => {
    if (id !== DEMO_CARD_INCIDENT_ID) throw new Error('demo: no such incident');
  };
  return {
    watch: () => Promise.resolve(open),
    detail: (id) => { known(id); return Promise.resolve(detail); },
    ack: (id) => {
      known(id);
      detail = { ...detail, status: 'acknowledged', ackedBy: DEMO_USER_ID };
      open = [];
      return Promise.resolve(detail);
    },
    members: () => Promise.resolve(new Map([[DEMO_USER_ID, 'Аня Ковалёва']])),
    shift: () => Promise.resolve({ onShift: true, until: null }),
    stop: () => { clearTimeout(timer); },
  };
}
