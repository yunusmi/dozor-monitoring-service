// Test harness of the environments feature: the real app (router, session, shell, i18n) with the feature under test and one `probe`
// page that shows the screen on a source the test brings.
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages } from '../../app/public';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import type { SessionEnvironment } from '../../app/session/types';
import { EnvironmentsView } from './EnvironmentsPage';
import type { EnvironmentsSource } from './source';

const probeMessages = defineMessages('env-probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });
const holder: { source: EnvironmentsSource | null } = { source: null };

const loaders: ModuleLoaders = {
  '/src/features/environments/feature.ts': () => import('./feature'),
  '/src/features/env-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'env-probe',
        i18n: [probeMessages],
        routes: [
          {
            id: 'env-probe.page',
            path: '/probe',
            access: { kind: 'role', minRole: 'viewer' },
            title: probeMessages.ref('title'),
            component: () => Promise.resolve({ default: () => (holder.source === null ? null : <EnvironmentsView source={holder.source} />) }),
          },
        ],
      }),
    }),
};

export interface Member {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
  environments?: readonly SessionEnvironment[];
}

export function renderEnvironments(source: EnvironmentsSource, member: Member, options: TestAppOptions = {}) {
  holder.source = source;
  const extra = { unrestrictedScope: member.unrestrictedScope ?? true, ...(member.environments === undefined ? {} : { environments: member.environments }) };
  const base = snapshotWithRole(member.role, extra);
  const snapshot = member.locale === undefined ? base : { ...base, user: { ...base.user, locale: member.locale } };
  return renderApp({ path: '/probe', ...options, fake: { snapshot }, boot: { loaders, ...options.boot } });
}
