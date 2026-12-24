import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { defineFeature } from '../../app/public';
import { messages } from './messages';
import { useOpenBadge } from './badge';

export default defineFeature({
  id: 'incidents',
  i18n: [messages],
  routes: [
    // any member may read incidents; acting is gated inside the screen (engineer and above, BUSINESS_LOGIC 1). The server decides again.
    { id: 'incidents.list', path: '/incidents', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./IncidentsPage') },
    { id: 'incidents.one', path: '/incidents/$incidentId', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('one'), component: () => import('./IncidentPage') },
  ],
  navigation: [{ id: 'incidents.nav', section: 'product', label: messages.ref('title'), icon: Siren, to: '/incidents', order: 30, useBadge: useOpenBadge, openIncidents: true }],
  commands: [{ id: 'incidents.open', label: messages.ref('cmdOpen'), keywords: messages.ref('cmdWords'), action: { kind: 'navigate', to: '/incidents' } }],
});
