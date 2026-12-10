import { defineFeature } from '../../app/public';
import { messages } from './messages';

// K5 (deploys) and K3 (metrics) are sections of a service, not entries of the sidebar: the routes sit under /services/$serviceId. Since
// T-343 the deploys are also a tab of the service screen S3 (`DeploysList`); this page stays for the section links of K3 and old links.
export default defineFeature({
  id: 'deploys',
  i18n: [messages],
  routes: [
    // seeing deploys and metrics is for every member (the server filters by environment scope); marking a deploy is gated inside the screen (`deploys.mark`).
    { id: 'deploys.service', path: '/services/$serviceId/deploys', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('pageTitleDeploys'), component: () => import('./DeploysPage') },
    { id: 'deploys.metrics', path: '/services/$serviceId/metrics', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('pageTitleMetrics'), component: () => import('./MetricsPage') },
  ],
});
