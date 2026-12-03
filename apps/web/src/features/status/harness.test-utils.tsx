// Test harness of the status page screens: the real app (router, session, shell, i18n) with the team feature and one `probe` page that shows
// whatever the test puts into `probe.node`.
import { defineFeature, defineMessages } from '../../app/public';
import type { ModuleLoaders } from '../../app/features/registry';
import { renderApp, snapshotWithRole } from '../../app/test/helpers';
import type { ReactNode } from 'react';

export const probe: { node: ReactNode } = { node: null };
const probeMessages = defineMessages('probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });

const otherMessages = defineMessages('other', { ru: { title: 'Другая' }, en: { title: 'Other' } });

export const loaders: ModuleLoaders = {
  '/src/features/other/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'other',
        i18n: [otherMessages],
        routes: [{ id: 'other.page', path: '/other', access: { kind: 'role', minRole: 'viewer' }, title: otherMessages.ref('title'), component: () => Promise.resolve({ default: () => <h1>Другая страница</h1> }) }],
      }),
    }),
  '/src/features/status/feature.ts': () => import('./feature'),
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
  width?: number;
}

export function mount(node: ReactNode, who: Who, path = '/probe') {
  probe.node = node;
  const base = snapshotWithRole(who.role, { unrestrictedScope: who.unrestrictedScope ?? true });
  const snapshot = who.locale === undefined ? base : { ...base, user: { ...base.user, locale: who.locale } };
  return renderApp({ path, width: who.width ?? 1440, fake: { snapshot }, boot: { loaders } });
}
