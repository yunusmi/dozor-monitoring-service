import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'search',
  i18n: [messages],
  routes: [
    // any member may search; the server returns only what the role and the environment scope allow
    { id: 'search.page', path: '/search', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./SearchPage') },
  ],
  // X6 in the Ctrl+K palette: the same results as the /search page, under the palette's commands
  paletteSearch: () => import('./PaletteSearch'),
  commands: [
    { id: 'search.open', label: messages.ref('command'), keywords: messages.ref('commandWords'), action: { kind: 'navigate', to: '/search' } },
  ],
});
