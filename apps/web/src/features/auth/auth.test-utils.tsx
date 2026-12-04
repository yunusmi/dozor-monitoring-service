// Harness of the auth tests: the real app (router, session, i18n) with the auth feature registered and one public `probe` page that
// shows whatever the test puts into `probe.node` (the views take their source as a parameter, so a test brings a fake one).
import type { ReactNode } from 'react';
import { defineFeature, defineMessages } from '../../app/public';
import type { ModuleLoaders } from '../../app/features/registry';
import { renderApp, type TestAppOptions } from '../../app/test/helpers';

export const probe: { node: ReactNode } = { node: null };

const probeMessages = defineMessages('probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });

export const probeLoaders: ModuleLoaders = {
  '/src/features/auth/feature.ts': () => import('./feature'),
  '/src/features/probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'probe',
        i18n: [probeMessages],
        routes: [
          {
            id: 'probe.page',
            path: '/probe',
            access: { kind: 'public' },
            layout: 'bare',
            title: probeMessages.ref('title'),
            component: () => Promise.resolve({ default: () => <>{probe.node}</> }),
          },
        ],
      }),
    }),
};

export function renderProbe(node: ReactNode, options: TestAppOptions = {}) {
  probe.node = node;
  return renderApp({ path: '/probe', ...options, boot: { loaders: probeLoaders, ...options.boot } });
}
