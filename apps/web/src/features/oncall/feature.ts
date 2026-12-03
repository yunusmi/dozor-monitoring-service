import { CalendarDots } from '@phosphor-icons/react/dist/ssr/CalendarDots';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'oncall',
  i18n: [messages],
  routes: [
    // any member may read the schedule (a limited member only sees it); changing is gated inside the screen: engineer or above
    // without an environment restriction (BUSINESS_LOGIC 1, Q-51). The server decides again.
    { id: 'oncall.page', path: '/oncall', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./OnCallPage') },
  ],
  navigation: [{ id: 'oncall.nav', section: 'product', label: messages.ref('navLabel'), icon: CalendarDots, to: '/oncall', order: 40 }],
});
