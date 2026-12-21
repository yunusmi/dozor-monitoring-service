// Every REST endpoint of the contracts, by area (the directory of @dozor/contracts the descriptor lives in).
// The contracts keep their own single list for tests only, so this package assembles it from the public domain exports; a test
// compares it with that list and with the endpoint table, so a new domain cannot be forgotten silently.
import * as agents from '@dozor/contracts/agents';
import * as alerting from '@dozor/contracts/alerting';
import * as analytics from '@dozor/contracts/analytics';
import * as auth from '@dozor/contracts/auth';
import * as channels from '@dozor/contracts/channels';
import * as checks from '@dozor/contracts/checks';
import * as common from '@dozor/contracts/common';
import type { Endpoint } from '@dozor/contracts/common';
import * as deploys from '@dozor/contracts/deploys';
import * as digest from '@dozor/contracts/digest';
import * as environments from '@dozor/contracts/environments';
import * as heartbeat from '@dozor/contracts/heartbeat';
import * as imports from '@dozor/contracts/imports';
import * as incidents from '@dozor/contracts/incidents';
import * as maintenance from '@dozor/contracts/maintenance';
import * as me from '@dozor/contracts/me';
import * as oncall from '@dozor/contracts/oncall';
import * as orgs from '@dozor/contracts/orgs';
import * as policies from '@dozor/contracts/policies';
import * as publicApi from '@dozor/contracts/public';
import * as routes from '@dozor/contracts/routes';
import * as secrets from '@dozor/contracts/secrets';
import * as services from '@dozor/contracts/services';
import * as slo from '@dozor/contracts/slo';
import * as statusPages from '@dozor/contracts/status-pages';
import * as search from '@dozor/contracts/search';
import * as telegram from '@dozor/contracts/telegram';
import * as templates from '@dozor/contracts/templates';

export interface Area {
  /** The contracts directory; also the OpenAPI tag. */
  readonly name: string;
  readonly endpoints: readonly Endpoint[];
}

export const AREAS: readonly Area[] = [
  { name: 'auth', endpoints: auth.endpoints },
  { name: 'me', endpoints: me.endpoints },
  { name: 'orgs', endpoints: orgs.endpoints },
  { name: 'environments', endpoints: environments.endpoints },
  { name: 'services', endpoints: services.endpoints },
  { name: 'checks', endpoints: checks.endpoints },
  { name: 'secrets', endpoints: secrets.endpoints },
  { name: 'agents', endpoints: agents.endpoints },
  { name: 'heartbeat', endpoints: heartbeat.endpoints },
  { name: 'incidents', endpoints: incidents.endpoints },
  { name: 'analytics', endpoints: analytics.endpoints },
  { name: 'maintenance', endpoints: maintenance.endpoints },
  { name: 'oncall', endpoints: oncall.endpoints },
  { name: 'policies', endpoints: policies.endpoints },
  { name: 'alerting', endpoints: alerting.endpoints },
  { name: 'channels', endpoints: channels.endpoints },
  { name: 'routes', endpoints: routes.endpoints },
  { name: 'templates', endpoints: templates.endpoints },
  { name: 'digest', endpoints: digest.endpoints },
  { name: 'slo', endpoints: slo.endpoints },
  { name: 'deploys', endpoints: deploys.endpoints },
  { name: 'status-pages', endpoints: statusPages.endpoints },
  { name: 'public', endpoints: publicApi.endpoints },
  { name: 'imports', endpoints: imports.endpoints },
  { name: 'telegram', endpoints: telegram.endpoints },
  { name: 'search', endpoints: search.endpoints },
];

export interface AreaEndpoint {
  readonly area: string;
  readonly endpoint: Endpoint;
}

export const ALL_ENDPOINTS: readonly AreaEndpoint[] = AREAS.flatMap((a) => a.endpoints.map((endpoint) => ({ area: a.name, endpoint })));

export interface ContractModule {
  /** `common` or the directory of an area. */
  readonly name: string;
  /** Everything the module exports; its zod schemas give the shared schemas of the document their names (../names). */
  readonly exports: Readonly<Record<string, unknown>>;
}

/** The modules the descriptors of AREAS come from, and `common`. */
export const CONTRACT_MODULES: readonly ContractModule[] = [
  { name: 'common', exports: common },
  { name: 'auth', exports: auth },
  { name: 'me', exports: me },
  { name: 'orgs', exports: orgs },
  { name: 'environments', exports: environments },
  { name: 'services', exports: services },
  { name: 'checks', exports: checks },
  { name: 'secrets', exports: secrets },
  { name: 'agents', exports: agents },
  { name: 'heartbeat', exports: heartbeat },
  { name: 'incidents', exports: incidents },
  { name: 'analytics', exports: analytics },
  { name: 'maintenance', exports: maintenance },
  { name: 'oncall', exports: oncall },
  { name: 'policies', exports: policies },
  { name: 'alerting', exports: alerting },
  { name: 'channels', exports: channels },
  { name: 'routes', exports: routes },
  { name: 'templates', exports: templates },
  { name: 'digest', exports: digest },
  { name: 'slo', exports: slo },
  { name: 'deploys', exports: deploys },
  { name: 'status-pages', exports: statusPages },
  { name: 'public', exports: publicApi },
  { name: 'imports', exports: imports },
  { name: 'telegram', exports: telegram },
  { name: 'search', exports: search },
];
