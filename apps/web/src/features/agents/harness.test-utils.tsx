// Test harness of the screens of T-076: the real app (router, session, shell, i18n) with the three features and one `probe` page that
// shows whatever the test puts into `probe.node`.
import { defineFeature, defineMessages } from '../../app/public';
import type { ModuleLoaders } from '../../app/features/registry';
import { renderApp, snapshotWithRole } from '../../app/test/helpers';
import type { ReactNode } from 'react';

export const probe: { node: ReactNode } = { node: null };
const probeMessages = defineMessages('probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });

export const loaders: ModuleLoaders = {
  '/src/features/agents/feature.ts': () => import('./feature'),
  '/src/features/heartbeat/feature.ts': () => import('../heartbeat/feature'),
  '/src/features/graph/feature.ts': () => import('../graph/feature'),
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

export interface Who {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
  environments?: { id: string; key: string; name: string }[];
}

export function mount(node: ReactNode, who: Who, path = '/probe') {
  probe.node = node;
  const base = snapshotWithRole(who.role, { unrestrictedScope: who.unrestrictedScope ?? true, ...(who.environments === undefined ? {} : { environments: who.environments }) });
  const snapshot = who.locale === undefined ? base : { ...base, user: { ...base.user, locale: who.locale } };
  return renderApp({ path, fake: { snapshot }, boot: { loaders } });
}
