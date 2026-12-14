// Every REST endpoint of the contracts, by area (the directory of @dozor/contracts the descriptor lives in).
// The contracts keep their own single list for tests only, so this package assembles it from the public domain exports; a test
// compares it with that list and with the endpoint table, so a new domain cannot be forgotten silently.
import { endpoints as agents } from '@dozor/contracts/agents';
import { endpoints as alerting } from '@dozor/contracts/alerting';
import { endpoints as analytics } from '@dozor/contracts/analytics';
import { endpoints as auth } from '@dozor/contracts/auth';
import { endpoints as channels } from '@dozor/contracts/channels';
import { endpoints as checks } from '@dozor/contracts/checks';
import type { Endpoint } from '@dozor/contracts/common';
import { endpoints as deploys } from '@dozor/contracts/deploys';
import { endpoints as digest } from '@dozor/contracts/digest';
import { endpoints as environments } from '@dozor/contracts/environments';
import { endpoints as heartbeat } from '@dozor/contracts/heartbeat';
import { endpoints as imports } from '@dozor/contracts/imports';
import { endpoints as incidents } from '@dozor/contracts/incidents';
import { endpoints as maintenance } from '@dozor/contracts/maintenance';
import { endpoints as me } from '@dozor/contracts/me';
import { endpoints as oncall } from '@dozor/contracts/oncall';
import { endpoints as orgs } from '@dozor/contracts/orgs';
import { endpoints as policies } from '@dozor/contracts/policies';
import { endpoints as publicApi } from '@dozor/contracts/public';
import { endpoints as routes } from '@dozor/contracts/routes';
import { endpoints as secrets } from '@dozor/contracts/secrets';
import { endpoints as services } from '@dozor/contracts/services';
import { endpoints as slo } from '@dozor/contracts/slo';
import { endpoints as statusPages } from '@dozor/contracts/status-pages';
import { endpoints as telegram } from '@dozor/contracts/telegram';
import { endpoints as templates } from '@dozor/contracts/templates';

export interface Area {
  /** The contracts directory; also the OpenAPI tag. */
  readonly name: string;
  readonly endpoints: readonly Endpoint[];
}

export const AREAS: readonly Area[] = [
  { name: 'auth', endpoints: auth },
  { name: 'me', endpoints: me },
  { name: 'orgs', endpoints: orgs },
  { name: 'environments', endpoints: environments },
  { name: 'services', endpoints: services },
  { name: 'checks', endpoints: checks },
  { name: 'secrets', endpoints: secrets },
  { name: 'agents', endpoints: agents },
  { name: 'heartbeat', endpoints: heartbeat },
  { name: 'incidents', endpoints: incidents },
  { name: 'analytics', endpoints: analytics },
  { name: 'maintenance', endpoints: maintenance },
  { name: 'oncall', endpoints: oncall },
  { name: 'policies', endpoints: policies },
  { name: 'alerting', endpoints: alerting },
  { name: 'channels', endpoints: channels },
  { name: 'routes', endpoints: routes },
  { name: 'templates', endpoints: templates },
  { name: 'digest', endpoints: digest },
  { name: 'slo', endpoints: slo },
  { name: 'deploys', endpoints: deploys },
  { name: 'status-pages', endpoints: statusPages },
  { name: 'public', endpoints: publicApi },
  { name: 'imports', endpoints: imports },
  { name: 'telegram', endpoints: telegram },
];

export interface AreaEndpoint {
  readonly area: string;
  readonly endpoint: Endpoint;
}

export const ALL_ENDPOINTS: readonly AreaEndpoint[] = AREAS.flatMap((a) => a.endpoints.map((endpoint) => ({ area: a.name, endpoint })));
