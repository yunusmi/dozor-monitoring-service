import { DEMO_ENV_PROD_ID, DEMO_USER_ID } from '../../session/fake';
import type { WatchedIncident } from '../watch';
import type { CardDetail } from './model';
import type { CardSource } from './source';

/** INC-147 of the incidents demo data (features/incidents/fake.ts uuid(1)): "Открыть" leads to its page there. */
export const DEMO_CARD_INCIDENT_ID = '00000000-0000-4000-8000-000000000001';
/** The incident the demo one depends on (the engine grouped it there): the card says "Похоже, из-за postgres-main". */
const DEMO_CAUSE_ID = '00000000-0000-4000-8000-000000000e01';
const DEMO_CHECK_ID = '00000000-0000-4000-8000-000000000e02';
/** The demo "fails" this long after the panel opened, as a live event would arrive. */
export const DEMO_CARD_DELAY_MS = 3000;

export interface FakeCardSource extends CardSource {
  stop(): void;
}

/**
 * The demo card (public demo and `vite --mode demo`): nothing is open when the panel loads; a few seconds later a critical incident
 * "arrives" (`onChange` stands for the live connection and makes the shell read again): "payments-api не отвечает", 503 instead of
 * 200, likely because of postgres-main, as in WB1. "Беру" takes it as the demo user. Desktop alerts are off in the demo, so the person
 * is off shift and the offer of notifications is not shown.
 */
export function createFakeCardSource(onChange: () => void, delayMs: number = DEMO_CARD_DELAY_MS): FakeCardSource {
  let open: WatchedIncident[] = [];
  const startedAt = new Date().toISOString();
  const base = { ackedBy: null, startedAt, resolvedAt: null, grouped: 0, envId: DEMO_ENV_PROD_ID, manual: false } as const;
  let detail: CardDetail = { ...base, status: 'triggered', rootCheckId: DEMO_CHECK_ID, groupedInto: DEMO_CAUSE_ID, title: 'payments-api · http' };
  const cause: CardDetail = { ...base, status: 'triggered', rootCheckId: null, groupedInto: null, title: 'postgres-main · tcp' };
  const timer = setTimeout(() => {
    open = [{ id: DEMO_CARD_INCIDENT_ID, number: 147, envId: DEMO_ENV_PROD_ID, severity: 'critical', title: 'payments-api · http', startedAt, manual: false }];
    onChange();
  }, delayMs);
  const known = (id: string): void => {
    if (id !== DEMO_CARD_INCIDENT_ID) throw new Error('demo: no such incident');
  };
  return {
    watch: () => Promise.resolve(open),
    detail: (id) => (id === DEMO_CAUSE_ID ? Promise.resolve(cause) : (known(id), Promise.resolve(detail))),
    lastFailure: () => Promise.resolve({ error: 'HTTP 503', status: 503 }),
    expectedStatus: () => Promise.resolve('200'),
    ack: (id) => {
      known(id);
      detail = { ...detail, status: 'acknowledged', ackedBy: DEMO_USER_ID };
      open = [];
      return Promise.resolve(detail);
    },
    members: () => Promise.resolve(new Map([[DEMO_USER_ID, 'Аня Ковалёва']])),
    shift: () => Promise.resolve({ onShift: false, until: null }),
    stop: () => { clearTimeout(timer); },
  };
}
