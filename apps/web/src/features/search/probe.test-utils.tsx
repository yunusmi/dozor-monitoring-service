// Test harness shared by the tests of the search and states features: the real app (router, session, shell, i18n) with the two
// features under test and one `probe` page that shows whatever the test puts into `probe.node`.
import { defineFeature, defineMessages } from '../../app/public';
import type { ModuleLoaders } from '../../app/features/registry';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import type { ReactNode } from 'react';

export const probe: { node: ReactNode } = { node: null };

const probeMessages = defineMessages('probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });

export const probeLoaders: ModuleLoaders = {
  '/src/features/search/feature.ts': () => import('./feature'),
  '/src/features/states/feature.ts': () => import('../states/feature'),
  '/src/features/probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'probe',
        i18n: [probeMessages],
        routes: [
          {
            id: 'probe.page',
            path: '/probe',
            access: { kind: 'role', minRole: 'viewer' },
            title: probeMessages.ref('title'),
            component: () => Promise.resolve({ default: () => <><h1>Проба</h1>{probe.node}</> }),
          },
        ],
      }),
    }),
};

export interface RoleOptions {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
}

export function renderProbe(node: ReactNode, role: RoleOptions, options: TestAppOptions = {}) {
  probe.node = node;
  const base = snapshotWithRole(role.role, { unrestrictedScope: role.unrestrictedScope ?? true });
  const snapshot = role.locale === undefined ? base : { ...base, user: { ...base.user, locale: role.locale } };
  return renderApp({ path: '/probe', ...options, fake: { snapshot }, boot: { loaders: probeLoaders, ...options.boot } });
}
