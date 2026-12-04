import { ClockCounterClockwise } from '@phosphor-icons/react/dist/ssr/ClockCounterClockwise';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export const AUDIT_PATH = '/settings/audit';

export default defineFeature({
  id: 'audit',
  i18n: [messages],
  routes: [
    // audit.view of rbac.ts: owner and admin, company-level. A limited scope or an unknown role gets the forbidden screen; the server decides again.
    { id: 'audit.page', path: AUDIT_PATH, access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./AuditPage') },
  ],
  navigation: [
    { id: 'audit.nav', section: 'settings', label: messages.ref('navLabel'), icon: ClockCounterClockwise, to: AUDIT_PATH, order: 90 },
  ],
});
