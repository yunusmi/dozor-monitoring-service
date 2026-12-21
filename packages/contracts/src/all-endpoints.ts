// Test support only: every REST endpoint of every domain in one list (production code has no shared registry).
import type { Endpoint } from './common/index.ts';
import { endpoints as auth } from './auth/index.ts';
import { endpoints as me } from './me/index.ts';
import { endpoints as orgs } from './orgs/index.ts';
import { endpoints as environments } from './environments/index.ts';
import { endpoints as services } from './services/index.ts';
import { endpoints as checks } from './checks/index.ts';
import { endpoints as secrets } from './secrets/index.ts';
import { endpoints as agents } from './agents/index.ts';
import { endpoints as heartbeat } from './heartbeat/index.ts';
import { endpoints as incidents } from './incidents/index.ts';
import { endpoints as analytics } from './analytics/index.ts';
import { endpoints as maintenance } from './maintenance/index.ts';
import { endpoints as oncall } from './oncall/index.ts';
import { endpoints as policies } from './policies/index.ts';
import { endpoints as alerting } from './alerting/index.ts';
import { endpoints as channels } from './channels/index.ts';
import { endpoints as routes } from './routes/index.ts';
import { endpoints as templates } from './templates/index.ts';
import { endpoints as digest } from './digest/index.ts';
import { endpoints as slo } from './slo/index.ts';
import { endpoints as deploys } from './deploys/index.ts';
import { endpoints as statusPages } from './status-pages/index.ts';
import { endpoints as publicApi } from './public/index.ts';
import { endpoints as imports } from './imports/index.ts';
import { endpoints as telegram } from './telegram/index.ts';
import { endpoints as search } from './search/index.ts';

export const endpoints: readonly Endpoint[] = [
  ...auth,
  ...me,
  ...orgs,
  ...environments,
  ...services,
  ...checks,
  ...secrets,
  ...agents,
  ...heartbeat,
  ...incidents,
  ...analytics,
  ...maintenance,
  ...oncall,
  ...policies,
  ...alerting,
  ...channels,
  ...routes,
  ...templates,
  ...digest,
  ...slo,
  ...deploys,
  ...statusPages,
  ...publicApi,
  ...imports,
  ...telegram,
  ...search,
];
