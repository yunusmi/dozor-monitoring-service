import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'checks',
  i18n: [messages],
  routes: [
    // G1 "Все проверки" (settings menu of the mockup): any member sees checks (BUSINESS_LOGIC 1: "Просмотр"); editing is offered to engineers.
    // The menu entry is not registered here (the shell menu is redone by a later task).
    { id: 'checks.all', path: '/settings/checks', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('allTitle'), component: () => import('./ChecksPage') },
    // BUSINESS_LOGIC 1: an engineer and up add checks; for a member limited to some environments only a service whose environments are all
    // theirs (Q-51 item 6, checked in the screen once the service is loaded). The server decides again.
    { id: 'checks.new', path: '/services/$serviceId/checks/new', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('title'), component: () => import('./CheckFormPage') },
    // K1 for a saved check: the same rights; `?from=all` returns to G1 after saving.
    { id: 'checks.edit', path: '/services/$serviceId/checks/$checkId/edit', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('titleEdit'), component: () => import('./CheckFormPage') },
  ],
});
