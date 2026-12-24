import { BellRinging } from '@phosphor-icons/react/dist/ssr/BellRinging';
import { Plugs } from '@phosphor-icons/react/dist/ssr/Plugs';
import { SlidersHorizontal } from '@phosphor-icons/react/dist/ssr/SlidersHorizontal';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

// T-468: a limited member can read rules for visible environments only. Other settings stay company-wide. Changing is gated again
// inside each screen by the role of its PUT endpoint (rules: engineer; the others: admin, provisional Q-54). The server decides too.
const access = { kind: 'role', minRole: 'viewer', unrestrictedScope: true } as const;

export default defineFeature({
  id: 'alerting',
  i18n: [messages],
  routes: [
    { id: 'alerting.rules', path: '/settings/alert-rules', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('rulesTitle'), component: () => import('./RulesPage') },
    { id: 'alerting.notifications', path: '/settings/notifications', access, title: messages.ref('notifTitle'), component: () => import('./NotificationsPage') },
    { id: 'alerting.templates', path: '/settings/templates', access, title: messages.ref('tplTitle'), component: () => import('./TemplatesPage') },
    { id: 'alerting.integrations', path: '/settings/integrations', access, title: messages.ref('intTitle'), component: () => import('./IntegrationsPage') },
  ],
  navigation: [
    { id: 'alerting.rules.nav', section: 'settings', label: messages.ref('rulesNav'), icon: SlidersHorizontal, to: '/settings/alert-rules', order: 20 },
    { id: 'alerting.notifications.nav', section: 'settings', label: messages.ref('notifNav'), icon: BellRinging, to: '/settings/notifications', order: 30 },
    { id: 'alerting.integrations.nav', section: 'settings', label: messages.ref('intNav'), icon: Plugs, to: '/settings/integrations', order: 65 },
  ],
  // N5 templates are not in the settings menu (README: G1-G4 only); the notifications page links them. Kept in the Ctrl+K palette.
  commands: [{ id: 'alerting.templates.open', label: messages.ref('tplNav'), action: { kind: 'navigate', to: '/settings/templates' } }],
});
