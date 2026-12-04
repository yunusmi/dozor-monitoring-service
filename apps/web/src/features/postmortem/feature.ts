import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'postmortem',
  i18n: [messages],
  routes: [
    // any member may read a postmortem; writing is gated inside the screen (engineer and above, in the incident's environment). The server decides again.
    { id: 'postmortem.page', path: '/incidents/$incidentId/postmortem', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./PostmortemPage') },
  ],
});
