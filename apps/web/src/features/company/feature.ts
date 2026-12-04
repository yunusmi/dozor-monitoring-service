import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export const COMPANY_PATH = '/settings/company';

export default defineFeature({
  id: 'company',
  i18n: [messages],
  routes: [
    // Every member may open it: leaving is theirs (Q-39 16). The company card, the numbers and the export are gated inside the screen
    // (rbac.ts view, org.settings, org.export): a limited scope gets only the leave section, an unknown role gets nothing.
    { id: 'company.page', path: COMPANY_PATH, access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./CompanyPage') },
  ],
  navigation: [
    { id: 'company.nav', section: 'settings', label: messages.ref('navLabel'), icon: Buildings, to: COMPANY_PATH, order: 80 },
  ],
});
