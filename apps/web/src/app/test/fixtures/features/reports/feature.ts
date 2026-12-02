import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('reports', {
  ru: { title: 'Отчёты', signOut: 'Выйти' },
  en: { title: 'Reports', signOut: 'Sign out' },
});

export default defineFeature({
  id: 'reports',
  i18n: [messages],
  routes: [{ id: 'reports.home', path: '/reports', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./ReportsPage') }],
  navigation: [{ id: 'reports.nav', section: 'product', label: messages.ref('title'), icon: Cube, to: '/reports', order: 35 }],
});
