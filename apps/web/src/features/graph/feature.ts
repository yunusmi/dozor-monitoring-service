import { Graph } from '@phosphor-icons/react/dist/ssr/Graph';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export const GRAPH_PATH = '/dependencies';

/**
 * K2 dependency graph. Seeing is for any member; the buttons that change a dependency are gated again inside the screen
 * (services.manage, environments). A service tab in the mockups, until that screen links here it is its own route.
 */
export default defineFeature({
  id: 'graph',
  i18n: [messages],
  routes: [{ id: 'graph.env', path: GRAPH_PATH, access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./GraphPage') }],
  navigation: [{ id: 'graph.nav', section: 'product', label: messages.ref('nav'), icon: Graph, to: GRAPH_PATH, order: 25 }],
});
