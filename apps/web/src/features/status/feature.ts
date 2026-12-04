import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'status',
  i18n: [messages],
  routes: [
    // BUSINESS_LOGIC 1 (status_page.view: viewer): everyone who sees the page may open it; Q-51: a member limited to some environments views it
    // but does not change it. The screen offers changes by role (engineer; the domain: admin) and scope, the API enforces them again.
    { id: 'status.page', path: '/status-pages', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./StatusPage') },
  ],
  navigation: [{ id: 'status.nav', section: 'product', label: messages.ref('navLabel'), icon: Broadcast, to: '/status-pages', order: 50 }],
});
