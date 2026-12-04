import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'checks',
  i18n: [messages],
  routes: [
    // BUSINESS_LOGIC 1: an engineer and up add checks; for a member limited to some environments only a service whose environments are all
    // theirs (Q-51 item 6, checked in the screen once the service is loaded). The server decides again.
    { id: 'checks.new', path: '/services/$serviceId/checks/new', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('title'), component: () => import('./CheckFormPage') },
  ],
});
