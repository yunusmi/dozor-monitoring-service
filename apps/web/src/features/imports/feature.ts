import { DownloadSimple } from '@phosphor-icons/react/dist/ssr/DownloadSimple';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'imports',
  i18n: [messages],
  routes: [
    // rbac `imports.manage`: owner and admin, reach company (a member limited to some environments may not import). Deny by default.
    { id: 'imports.page', path: '/settings/imports', access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./ImportsPage') },
  ],
  navigation: [{ id: 'imports.nav', section: 'settings', label: messages.ref('navLabel'), icon: DownloadSimple, to: '/settings/imports', order: 70 }],
});
