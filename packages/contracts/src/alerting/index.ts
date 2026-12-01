import { z } from 'zod';
import { CHECK_KINDS, NONE, USER, Uuid, boundedRecord, defineEndpoint, obj, type Mode } from '../common/index.ts';

// Alert rules: thresholds, flapping, cooldowns, lifecycle, with a per-environment override (API.md).
// The split between thresholds here and in checks.config is an open question (Q-25); the document below is derived
// from BUSINESS_LOGIC 3-4 and DATA_MODEL (checks, alert-retention rows of the mapping table).

const Minutes = z.int().min(0).max(10_080);
const Level = z.number().min(0).max(1_000_000_000).nullable();
export const Threshold = (m: Mode) => obj(m, { warning: Level, critical: Level });

const ruleShape = (m: Mode) => ({
  flap_n: z.int().min(1).max(20),
  flap_m: z.int().min(1).max(20),
  min_locations: z.int().min(1).max(10),
  /** Minimum time between repeated notifications of an open incident (15 / 5 min by default per BUSINESS_LOGIC 4). */
  cooldown_warning_min: Minutes,
  cooldown_critical_min: Minutes,
  /** Orphaned incidents are closed by the janitor after this many days (7 in BUSINESS_LOGIC 4). */
  orphan_close_days: z.int().min(1).max(400),
  /** An incident open longer than this is closed by the janitor; `null` = never. */
  max_open_days: z.int().min(1).max(3650).nullable(),
  /** Thresholds by check kind. */
  thresholds: boundedRecord(Threshold(m), CHECK_KINDS.length),
});

const RuleSet = (m: Mode) => obj(m, ruleShape(m));
/** Overrides carry only the fields they change. */
const RuleOverride = (m: Mode) =>
  obj(m, {
    env_id: Uuid,
    rules: obj(m, {
      flap_n: z.int().min(1).max(20).optional(),
      flap_m: z.int().min(1).max(20).optional(),
      min_locations: z.int().min(1).max(10).optional(),
      cooldown_warning_min: Minutes.optional(),
      cooldown_critical_min: Minutes.optional(),
      orphan_close_days: z.int().min(1).max(400).optional(),
      max_open_days: z.int().min(1).max(3650).nullable().optional(),
      thresholds: boundedRecord(Threshold(m), CHECK_KINDS.length).optional(),
    }),
  });

export const AlertRules = (m: Mode) =>
  obj(m, { defaults: RuleSet(m), overrides: z.array(RuleOverride(m)).max(100) });
export const AlertRulesRequest = AlertRules('req');
export const AlertRulesResponse = AlertRules('res');

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'alertRules.get', method: 'GET', path: '/api/v1/alert-rules', auth: USER, response: AlertRulesResponse, summary: 'Alert rules with per-environment overrides' }),
  defineEndpoint({ ...NONE, id: 'alertRules.put', method: 'PUT', path: '/api/v1/alert-rules', auth: USER, body: AlertRulesRequest, response: AlertRulesResponse, summary: 'Replace the alert rules' }),
] as const;

