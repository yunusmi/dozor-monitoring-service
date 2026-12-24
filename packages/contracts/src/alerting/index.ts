import { z } from 'zod';
import { CheckKind, LIMITS, NONE, USER, Uuid, boundedRecord, defineEndpoint, obj, type Mode } from '../common/index.ts';

// Alert rules: thresholds, flapping, cooldowns, lifecycle, with a per-environment override (API.md).
// The split between thresholds here and in checks.config is an open question (Q-25); the document below is derived
// from BUSINESS_LOGIC 3-4 and DATA_MODEL.

const Minutes = z.int().min(0).max(10_080);
const Level = z.number().min(0).max(1_000_000_000).nullable();
export const Threshold = (m: Mode) => obj(m, { warning: Level, critical: Level });
export const MAX_METRICS_PER_KIND = 20;

/** Thresholds by check kind, several metrics per kind (a node has disk, mem and cpu): `{node: {disk: {...}}}`. */
const thresholds = (m: Mode) => z.partialRecord(CheckKind, boundedRecord(Threshold(m), MAX_METRICS_PER_KIND));

const Flap = z.int().min(1).max(20);
const MinLocations = z.int().min(1).max(10);
const OrphanDays = z.int().min(1).max(400);
const MaxOpenDays = z.int().min(1).max(3650).nullable();

const ruleShape = (m: Mode) => ({
  flap_n: Flap,
  flap_m: Flap,
  min_locations: MinLocations,
  /** Minimum time between repeated notifications of an open incident (15 / 5 min by default per BUSINESS_LOGIC 4). */
  cooldown_warning_min: Minutes,
  cooldown_critical_min: Minutes,
  /** Orphaned incidents are closed by the janitor after this many days (7 in BUSINESS_LOGIC 4). */
  orphan_close_days: OrphanDays,
  /** An incident open longer than this is closed by the janitor; `null` = never. */
  max_open_days: MaxOpenDays,
  thresholds: thresholds(m),
});

const flapOrder = (r: { flap_n?: number | undefined; flap_m?: number | undefined }): boolean =>
  r.flap_n === undefined || r.flap_m === undefined || r.flap_n <= r.flap_m;
const flapIssue = { message: 'flap_n must not exceed flap_m', path: ['flap_n'] };

const RuleSet = (m: Mode) => obj(m, ruleShape(m)).check(z.refine(flapOrder, flapIssue));
/** Overrides carry only the fields they change. */
const RuleOverride = (m: Mode) =>
  obj(m, {
    env_id: Uuid,
    rules: obj(m, {
      flap_n: Flap.optional(),
      flap_m: Flap.optional(),
      min_locations: MinLocations.optional(),
      cooldown_warning_min: Minutes.optional(),
      cooldown_critical_min: Minutes.optional(),
      orphan_close_days: OrphanDays.optional(),
      max_open_days: MaxOpenDays.optional(),
      thresholds: thresholds(m).optional(),
    }).check(z.refine(flapOrder, flapIssue)),
  });

export const AlertRules = (m: Mode) =>
  obj(m, { defaults: RuleSet(m), overrides: z.array(RuleOverride(m)).max(LIMITS.environments) }).check(
    z.refine((r) => new Set(r.overrides.map((o) => o.env_id)).size === r.overrides.length, {
      message: 'one override per environment',
      path: ['overrides'],
    }),
  );
export const AlertRulesRequest = AlertRules('req');
export const AlertRulesResponse = AlertRules('res');

/** Alert rules with per-environment overrides */
export const alertRulesGet = defineEndpoint({ ...NONE, id: 'alertRules.get', action: 'rules.view', method: 'GET', path: '/api/v1/alert-rules', auth: USER, response: AlertRulesResponse, summary: 'Alert rules with per-environment overrides' });
/** Replace the alert rules */
export const alertRulesPut = defineEndpoint({ ...NONE, id: 'alertRules.put', action: 'rules.manage', minRole: 'engineer', method: 'PUT', path: '/api/v1/alert-rules', auth: USER, body: AlertRulesRequest, response: AlertRulesResponse, summary: 'Replace the alert rules' });

// ---- integrations of G4 (T-311) ----
// The switches of the integrations block of G4 and how long the alert history is kept, as the web G4 screen reads and sends them
// (apps/web features/alerting source.ts). NO SERVER YET: there is no table to keep them (a migration, T-311 report), and none of the
// four integrations exists in the product, so what a switch does is an open question for the owner. The descriptors fix the shape.

/** The integrations of the G4 mockup: Prometheus /metrics export, Grafana annotations, OpenTelemetry export, GitHub deploys. */
export const INTEGRATION_IDS = ['prometheus', 'grafana', 'opentelemetry', 'github'] as const;
export const IntegrationId = z.enum(INTEGRATION_IDS);
/** Days the alert history is kept. The lower bound of org settings (>= 1, Q-62); the upper one is a technical bound of 10 years. */
export const AlertHistoryDays = z.int().min(1).max(3650);
export const IntegrationItem = (m: Mode) => obj(m, { id: IntegrationId, enabled: z.boolean() });
export const Integrations = (m: Mode) =>
  obj(m, { items: z.array(IntegrationItem(m)).max(INTEGRATION_IDS.length), alert_history_days: AlertHistoryDays }).check(
    z.refine((r) => new Set(r.items.map((i) => i.id)).size === r.items.length, { message: 'one item per integration', path: ['items'] }),
  );
export const IntegrationsRequest = Integrations('req');
export const IntegrationsResponse = Integrations('res');

/** Switches of the integrations and the alert history (G4); not served yet (no table, see above) */
export const integrationsGet = defineEndpoint({ ...NONE, id: 'integrations.get', action: 'view', method: 'GET', path: '/api/v1/integrations', auth: USER, response: IntegrationsResponse, summary: 'Integrations and alert history' });
/** Replace the switches of the integrations and the alert history; not served yet (no table, see above) */
export const integrationsPut = defineEndpoint({ ...NONE, id: 'integrations.put', action: 'integrations.manage', minRole: 'admin', method: 'PUT', path: '/api/v1/integrations', auth: USER, body: IntegrationsRequest, response: IntegrationsResponse, summary: 'Replace integrations and alert history' });

export const endpoints = [alertRulesGet, alertRulesPut, integrationsGet, integrationsPut] as const;

