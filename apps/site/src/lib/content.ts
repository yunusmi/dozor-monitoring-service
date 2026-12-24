import type { IconName } from '../components/icon-data';
import type { MessageKey } from '../i18n';

export type ServiceState = 'down' | 'degraded' | 'ok';

export interface HeroRow {
  name: string;
  state: ServiceState;
  /** Indexes (0..59) of the intervals drawn as failed / degraded; the rest are healthy. */
  down: readonly number[];
  degraded: readonly number[];
}

export const BAR_COUNT = 60;

// Illustrative sample for the hero picture (mockup L1): invented names, no percentages are shown anywhere.
export const HERO_ROWS: readonly HeroRow[] = [
  { name: 'payments-api', state: 'down', down: [59], degraded: [33] },
  { name: 'postgres-main', state: 'down', down: [59], degraded: [] },
  { name: 'checkout-web', state: 'degraded', down: [], degraded: [59] },
  { name: 'orders-service', state: 'ok', down: [], degraded: [] },
  { name: 'redis-cache', state: 'ok', down: [], degraded: [17] },
  { name: 'rabbitmq', state: 'ok', down: [], degraded: [] },
];

export const STATE_KEY: Record<ServiceState, MessageKey> = {
  down: 'state.down',
  degraded: 'state.degraded',
  ok: 'state.ok',
};

export function barKinds(row: HeroRow): ServiceState[] {
  return Array.from({ length: BAR_COUNT }, (_, i): ServiceState => (row.down.includes(i) ? 'down' : row.degraded.includes(i) ? 'degraded' : 'ok'));
}

export const STATS: readonly { value: MessageKey; label: MessageKey }[] = [
  { value: 'stats.1.value', label: 'stats.1.label' },
  { value: 'stats.2.value', label: 'stats.2.label' },
  { value: 'stats.3.value', label: 'stats.3.label' },
  { value: 'stats.4.value', label: 'stats.4.label' },
];

export const FLOW: readonly { n: string; icon: IconName; title: MessageKey; text: MessageKey }[] = [
  { n: '01', icon: 'pulse', title: 'flow.1.title', text: 'flow.1.text' },
  { n: '02', icon: 'tree', title: 'flow.2.title', text: 'flow.2.text' },
  { n: '03', icon: 'mobile', title: 'flow.3.title', text: 'flow.3.text' },
  { n: '04', icon: 'broadcast', title: 'flow.4.title', text: 'flow.4.text' },
];

export const GROUPED: readonly { icon: IconName; name: string; root: boolean; indent: 0 | 1 | 2 }[] = [
  { icon: 'database', name: 'postgres-main', root: true, indent: 0 },
  { icon: 'cube', name: 'payments-api', root: false, indent: 1 },
  { icon: 'cube', name: 'orders-service', root: false, indent: 1 },
  { icon: 'globe', name: 'checkout-web', root: false, indent: 2 },
];

export const CHANNELS: readonly string[] = ['iOS', 'Android', 'Telegram', 'Email', 'Webhook'];

export const CHECKS: readonly { icon: IconName; name: MessageKey }[] = [
  { icon: 'globe', name: 'checks.http' },
  { icon: 'lock', name: 'checks.ssl' },
  { icon: 'database', name: 'checks.postgres' },
  { icon: 'lightning', name: 'checks.redis' },
  { icon: 'tray', name: 'checks.rabbitmq' },
  { icon: 'stack', name: 'checks.kafka' },
  { icon: 'plug', name: 'checks.tcp' },
  { icon: 'at', name: 'checks.dns' },
  { icon: 'heartbeat', name: 'checks.cron' },
  { icon: 'cube', name: 'checks.kubernetes' },
  { icon: 'drives', name: 'checks.servers' },
];

export const START: readonly { n: string; icon: IconName; title: MessageKey; text: MessageKey }[] = [
  { n: '01', icon: 'userPlus', title: 'start.1.title', text: 'start.1.text' },
  { n: '02', icon: 'listPlus', title: 'start.2.title', text: 'start.2.text' },
  { n: '03', icon: 'cpu', title: 'start.3.title', text: 'start.3.text' },
  { n: '04', icon: 'mobile', title: 'start.4.title', text: 'start.4.text' },
];

export const REGIONS: readonly { name: MessageKey; note: MessageKey }[] = [
  { name: 'data.ru.name', note: 'data.ru.note' },
  { name: 'data.eu.name', note: 'data.eu.note' },
];

// The public API prefix "/api/public/v1" follows mockup Q2; API.md writes "/public/v1". The real prefix is open question Q-68
// (decided in T-090): update these paths and CURL_SAMPLE when it is.
export const PUBLIC_ENDPOINTS: readonly { path: string; note: MessageKey }[] = [
  { path: '/api/public/v1/{page}/status', note: 'docs.ep.status' },
  { path: '/api/public/v1/{page}/components', note: 'docs.ep.components' },
  { path: '/api/public/v1/{page}/incidents', note: 'docs.ep.incidents' },
  { path: '/api/public/v1/{page}/badge.svg', note: 'docs.ep.badge' },
];

// Code samples are not translated. The Terraform sample is the one drawn in mockup Q2; the curl line calls the first public method.
export const TERRAFORM_SAMPLE = `resource "dozor_service" "gateway" {
  name  = "gateway"
  owner = "Backend"

  base_url = {
    production = "https://gateway.example.com"
    staging    = "https://stage.gateway.example.com"
  }

  depends_on_services = [dozor_service.auth.id]
}

resource "dozor_http_check" "push_health" {
  service  = dozor_service.gateway.id
  method   = "GET"
  path     = "/push-api/health"
  interval = "30s"
  regions  = ["fra", "hel", "msk"] # example values

  expect {
    status    = 200
    json_path = "$.status"
    equals    = "ok"
  }
}`;

export const CURL_SAMPLE = 'curl https://app.dozor.run/public/v1/acme/status';
