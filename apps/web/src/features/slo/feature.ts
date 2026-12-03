import { Target } from '@phosphor-icons/react/dist/ssr/Target';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'slo',
  i18n: [messages],
  routes: [
    // rbac `slo.view`: every member (a limited one sees too, reach "shown"); the writes are gated inside the screen (`slo.manage`: engineer, whole company).
    { id: 'slo.page', path: '/slo', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./SloPage') },
  ],
  navigation: [{ id: 'slo.nav', section: 'product', label: messages.ref('navLabel'), icon: Target, to: '/slo', order: 50 }],
});
