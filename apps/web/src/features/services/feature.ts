import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'services',
  i18n: [messages],
  routes: [
    // any member may see services (BUSINESS_LOGIC 1: "Просмотр"); changing is gated inside the screens: engineer and up, and for a limited
    // member only a service whose environments are all in scope (Q-51). The server decides again.
    { id: 'services.list', path: '/services', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./ServicesPage') },
    // static before dynamic: `/services/new` is the wizard, never a service called "new"
    { id: 'services.new', path: '/services/new', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('wizardTitle'), component: () => import('./NewServicePage') },
    { id: 'services.one', path: '/services/$serviceId', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./ServicePage') },
  ],
  navigation: [{ id: 'services.nav', section: 'product', label: messages.ref('navLabel'), icon: Cube, to: '/services', order: 20 }],
});
