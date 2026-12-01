import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('incidents', {
  ru: { title: 'Инциденты', open: 'Открыть инцидент', keywords: 'сбой авария', boom: 'Сломать', one: 'Инцидент', field: 'Заметка' },
  en: { title: 'Incidents', open: 'Open an incident', keywords: 'outage failure', boom: 'Break', one: 'Incident', field: 'Note' },
});

export default defineFeature({
  id: 'incidents',
  i18n: [messages],
  routes: [
    { id: 'incidents.list', path: '/incidents', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./IncidentsPage') },
    { id: 'incidents.boom', path: '/incidents/boom', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('boom'), component: () => import('./BoomPage') },
    { id: 'incidents.one', path: '/incidents/$incidentId', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('one'), component: () => import('./IncidentPage') },
  ],
  navigation: [
    { id: 'incidents.nav', section: 'product', label: messages.ref('title'), icon: Siren, to: '/incidents', order: 30, useBadge: () => 1 },
  ],
  commands: [
    { id: 'incidents.open', label: messages.ref('open'), keywords: messages.ref('keywords'), action: { kind: 'navigate', to: '/incidents' } },
  ],
});
