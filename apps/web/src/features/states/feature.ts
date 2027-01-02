import { defineFeature } from '../../app/features/contract';
import { messages } from './messages';

export default defineFeature({
  id: 'states',
  i18n: [messages],
  routes: [
    { id: 'states.offline', path: '/offline', access: { kind: 'public' }, title: messages.ref('tabOffline'), component: () => import('./pages').then((m) => ({ default: m.OfflinePage })) },
    { id: 'states.maintenance', path: '/down-for-maintenance', access: { kind: 'public' }, title: messages.ref('tabMaintenance'), component: () => import('./pages').then((m) => ({ default: m.MaintenancePage })) },
    { id: 'states.server-error', path: '/server-error', access: { kind: 'public' }, title: messages.ref('tabUnavailable'), component: () => import('./pages').then((m) => ({ default: m.ServerErrorPage })) },
    // development only: every error page with sample values (preview.tsx); `import.meta.env.DEV` is false in a build, so both go
    ...(import.meta.env.DEV
      ? ([
          { id: 'states.preview-panel', path: '/dev/error-pages', layout: 'shell', access: { kind: 'signed-in' }, title: messages.ref('tabUnavailable'), component: () => import('./preview').then((m) => ({ default: m.PanelPreview })) },
          { id: 'states.preview-screen', path: '/dev/error-pages/screen', layout: 'bare', access: { kind: 'public' }, title: messages.ref('tabUnavailable'), component: () => import('./preview').then((m) => ({ default: m.ScreenPreview })) },
        ] as const)
      : []),
  ],
});
