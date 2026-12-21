import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'checks',
  i18n: [messages],
  routes: [
    // G1 "Все проверки" (settings menu of the mockup): any member sees checks (BUSINESS_LOGIC 1: "Просмотр"); editing is offered to engineers.
    { id: 'checks.all', path: '/settings/checks', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('allTitle'), component: () => import('./ChecksPage') },
    // BUSINESS_LOGIC 1: an engineer and up add checks; for a member limited to some environments only a service whose environments are all
    // theirs (Q-51 item 6, checked in the screen once the service is loaded). The server decides again.
    // T-390: G1 "Новая проверка" and the A1 button "Проверка" (wide layout): the service is picked on the screen (the same rule of rights
    // per service, applied to the list it offers); `?from=all` goes back to G1, anything else to the overview.
    { id: 'checks.create', path: '/checks/new', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('title'), component: () => import('./NewCheckPage') },
    { id: 'checks.new', path: '/services/$serviceId/checks/new', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('title'), component: () => import('./CheckFormPage') },
    // K1 for a saved check: the same rights; `?from=all` returns to G1 after saving.
    { id: 'checks.edit', path: '/services/$serviceId/checks/$checkId/edit', access: { kind: 'role', minRole: 'engineer' }, title: messages.ref('titleEdit'), component: () => import('./CheckFormPage') },
  ],
  // The first entry of the settings menu (README "Оболочки экранов"); the shell's "Настройки" of the app menu opens it.
  navigation: [{ id: 'checks.all.nav', section: 'settings', label: messages.ref('allTitle'), icon: Pulse, to: '/settings/checks', order: 10 }],
});
