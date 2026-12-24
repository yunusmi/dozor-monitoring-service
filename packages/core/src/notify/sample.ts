import type { TemplateContext } from './template.ts';

/** Sample data of the preview: invented, never real. Values are data: `check.error` carries markup on purpose, to show it is escaped. */
export const SAMPLE_CONTEXT: TemplateContext = {
  'env.name': 'production',
  'service.name': 'gateway',
  'check.title': '/push-api/health',
  'check.error': 'HTTP 503 <upstream timeout>',
  'incident.id': 'INC-1042',
  'incident.started_at': Date.UTC(2026, 11, 3, 0, 12), // epoch ms: the time filters take a number
  'incident.regions': '3',
  cause: 'FCM quota',
  'oncall.telegram': '@anya_k',
  'deploy.version': '1.4.2',
};
