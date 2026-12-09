import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'slo',
  i18n: [messages],
  routes: [
    // rbac `slo.view`: every member (a limited one sees too, reach "shown"); the writes are gated inside the screen (`slo.manage`: engineer, whole company).
    { id: 'slo.page', path: '/slo', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./SloPage') },
  ],
  // Not in the menu: the handoff menu (README "Оболочки экранов") has no entry for it (T-344). Kept in the Ctrl+K palette.
  commands: [{ id: 'slo.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/slo' } }],
});
