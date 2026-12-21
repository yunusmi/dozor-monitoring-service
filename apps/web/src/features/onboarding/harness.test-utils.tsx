// Test harness of the onboarding wizard: the real app (router, session, i18n) with the feature and one `ob-probe` route that shows the wizard on a source the test brings.
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages, ApiError } from '../../app/public';
import { FAKE_SNAPSHOT } from '../../app/session/fake';
import type { SessionSnapshot } from '../../app/session/types';
import { renderApp, type TestApp } from '../../app/test/helpers';
import { createFakeAlertingSource } from '../alerting/fake';
import type { AlertingSource } from '../alerting/source';
import { OnboardingView } from './OnboardingPage';
import type { OnboardingSource } from './source';

const probeMessages = defineMessages('ob-probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });
/** The wait after a 429 of a probe in the tests. */
export const RATE_WAIT_MS = 20;
/** The discovery card of O4 in the tests: asks again every 20 ms while nothing is reported, for 200 ms. */
export const DISCOVERY_TIMING = { pollMs: 20, maxWaitMs: 200 } as const;
const holder: { source: OnboardingSource | null; channels: AlertingSource; maxWaitMs: number | undefined; rateWaitMs: number } = {
  source: null,
  channels: createFakeAlertingSource(),
  maxWaitMs: undefined,
  rateWaitMs: RATE_WAIT_MS,
};

const loaders: ModuleLoaders = {
  '/src/features/onboarding/feature.ts': () => import('./feature'),
  // step 4 shows the channel dialog of the notification settings: its messages come with its feature
  '/src/features/alerting/feature.ts': () => import('../alerting/feature'),
  '/src/features/ob-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'ob-probe',
        i18n: [probeMessages],
        routes: [
          {
            id: 'ob-probe.page',
            path: '/probe',
            access: { kind: 'signed-in' },
            layout: 'bare',
            title: probeMessages.ref('title'),
            component: () => Promise.resolve({ default: () => (holder.source === null ? null : <OnboardingView source={holder.source} channels={holder.channels} pollMs={20} discovery={DISCOVERY_TIMING} rateLimitWaitMs={holder.rateWaitMs} {...(holder.maxWaitMs === undefined ? {} : { maxWaitMs: holder.maxWaitMs })} />) }),
          },
        ],
      }),
    }),
};

const company = FAKE_SNAPSHOT.companies[0];
if (company === undefined) throw new Error('fixture');
export const WITH_COMPANY: SessionSnapshot = { ...FAKE_SNAPSHOT, companies: [company] };
export const WITHOUT_COMPANY: SessionSnapshot = { user: FAKE_SNAPSHOT.user, companies: [] };

export const apiError = (status: number, code: 'conflict' | 'forbidden' | 'internal' | 'idempotency_conflict'): ApiError => new ApiError({ code, status, message: code });

/**
 * Mounts the wizard. `afterCreate`: the session the next load answers once the company has been created. `channels`: the channels API
 * of step 4 (default: the alerting fake with its channels). `rateWaitMs`: the wait after a 429 of a probe.
 */
export async function mountWizard(
  source: OnboardingSource,
  snapshot: SessionSnapshot,
  afterCreate: SessionSnapshot | { error: Error } = WITH_COMPANY,
  maxWaitMs?: number,
  channels: AlertingSource = createFakeAlertingSource(),
  rateWaitMs: number = RATE_WAIT_MS,
): Promise<TestApp> {
  holder.maxWaitMs = maxWaitMs;
  holder.rateWaitMs = rateWaitMs;
  holder.channels = channels;
  let app: TestApp | null = null;
  holder.source = {
    ...source,
    async createCompany(body, key) {
      const made = await source.createCompany(body, key);
      if (app !== null) app.fake.state = 'error' in afterCreate ? { ...app.fake.state, error: afterCreate.error } : { ...app.fake.state, snapshot: afterCreate };
      return made;
    },
  };
  app = await renderApp({ path: '/probe', fake: { snapshot }, boot: { loaders } });
  return app;
}
