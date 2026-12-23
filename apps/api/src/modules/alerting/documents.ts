// Pure rules of the documents this module saves: the routes matrix, message templates and personal notification rules. The worker reads
// exactly what is written here (apps/worker/src/notifier/core/load.ts): routes as rows, a template body (normalised again before it is
// rendered), steps as `[{channel, delay_s}]`, quiet hours as `{from, to}`.
import { PERSONAL_RULE_LIMITS } from '@dozor/contracts/me';
import { MAX_ROUTES } from '@dozor/contracts/routes';
import { validateTemplate, validateUserRule, type RuleLimits, type TemplateChannel } from '@dozor/core/notify';
import { ApiError } from '../../app/index.ts';
import { type RouteRecord, StoredDataError, type UserRuleRecord, type UserRuleWrite } from './store.ts';

// ---- routes ----

export const routeKey = (r: RouteRecord): string => `${r.event}\n${r.channelId}`;

/** The matrix of the request: one row per pair (a repeated pair is refused with its index). */
export function requestedRoutes(rows: readonly { readonly event: string; readonly channel_id: string }[]): RouteRecord[] {
  if (rows.length > MAX_ROUTES) throw new ApiError('validation_failed', `at most ${MAX_ROUTES} routes`, { field: 'body.routes' });
  const seen = new Set<string>();
  return rows.map((row, index) => {
    const route = { event: row.event, channelId: row.channel_id.toLowerCase() };
    const key = routeKey(route);
    if (seen.has(key)) throw new ApiError('validation_failed', 'the same route is listed twice', { field: `body.routes.${String(index)}` });
    seen.add(key);
    return route;
  });
}

/** What changes between the stored and the requested matrix. */
export function routesDiff(stored: readonly RouteRecord[], wanted: readonly RouteRecord[]): { removed: RouteRecord[]; added: RouteRecord[] } {
  const before = new Set(stored.map(routeKey));
  const after = new Set(wanted.map(routeKey));
  return { removed: stored.filter((r) => !after.has(routeKey(r))), added: wanted.filter((r) => !before.has(routeKey(r))) };
}

export const routesAnswer = (rows: readonly RouteRecord[]): { routes: { event: string; channel_id: string }[] } => ({
  routes: [...rows].sort((a, b) => routeKey(a).localeCompare(routeKey(b))).map((r) => ({ event: r.event, channel_id: r.channelId })),
});

// ---- templates ----

/**
 * Line ends of a template become LF. The SAME function as `normaliseTemplate` of apps/worker/src/notifier/core/render.ts (T-052), which
 * the API cannot import (another app); the test of this module holds both to the same cases.
 */
export function normaliseTemplate(source: string): string {
  return source.replace(/\r\n?/g, '\n');
}

/** Channels whose messages are rendered from a template. A webhook carries a fixed JSON body (notifier README §3): no template. */
export const TEMPLATE_CHANNELS: readonly TemplateChannel[] = ['telegram', 'email', 'push'];

/** The body to store, or a refusal naming the first error of core (its code only: never a part of the text). */
export function templateToStore(channel: string, body: string): string {
  const channelOf = TEMPLATE_CHANNELS.find((c) => c === channel);
  if (channelOf === undefined) throw new ApiError('validation_failed', 'a webhook delivery carries a fixed JSON body and uses no template', { field: 'params.channel' });
  const normalised = normaliseTemplate(body);
  const [first] = validateTemplate(normalised, { channel: channelOf });
  if (first !== undefined) throw new ApiError('validation_failed', `the template cannot be used: ${first.code}`, { field: 'body.body' });
  return normalised;
}

// ---- personal notification rules (Q-52) ----

/**
 * Q-52 (owner 2026-12-01): at most 10 steps, a step delay of at most 60 min. The values of contracts PERSONAL_RULE_LIMITS, which the
 * clients check before sending and apps/worker/src/notifier/core/params.ts PERSONAL_LIMITS (T-052) skips a step over at delivery; the
 * API refuses them on save.
 */
export const PERSONAL_LIMITS: RuleLimits = PERSONAL_RULE_LIMITS;

/**
 * The M5 Recovery switch (`recovery`, T-416) answered to a member who never chose (no row of user_notification_settings). OPEN product
 * question (T-392 report): INTERIM `true`, today's behaviour, the same answer as `recoveryWithoutChoice: 'deliver'` of the worker
 * (apps/worker/src/notifier/core/params.ts INTERIM_NOTIFIER_POLICY). KEEP IN STEP: the owner's answer changes both (a test of this module
 * reads the worker's value).
 */
export const RECOVERY_WITHOUT_CHOICE_INTERIM: boolean = true;

/** The switch in force: the stored choice, or the interim default for a member who never chose. */
export const recoveryInForce = (stored: boolean | null, withoutChoice: boolean = RECOVERY_WITHOUT_CHOICE_INTERIM): boolean => stored ?? withoutChoice;

type RuleBody = {
  readonly severity: 'warning' | 'critical';
  readonly steps: readonly { readonly channel: 'push' | 'telegram' | 'email'; readonly delay_s: number }[];
  readonly quiet_hours: { readonly from: string; readonly to: string; readonly timezone?: string | undefined } | null;
  readonly only_on_shift: boolean;
};

const RULE_FIELD: Readonly<Record<string, string>> = {
  'rule.steps.too_many': 'steps',
  'rule.steps.empty': 'steps',
  'rule.quiet_hours.empty_window': 'quiet_hours',
  'rule.quiet_hours.malformed': 'quiet_hours',
};

/** The rules of the request checked with core and the limits of Q-52; one rule per severity. */
export function userRulesToStore(rules: readonly RuleBody[]): UserRuleWrite[] {
  const seen = new Set<string>();
  return rules.map((rule, index) => {
    const at = `body.rules.${String(index)}`;
    if (seen.has(rule.severity)) throw new ApiError('validation_failed', 'one rule per severity', { field: `${at}.severity` });
    seen.add(rule.severity);
    const errors = validateUserRule(
      {
        severity: rule.severity,
        steps: rule.steps.map((s) => ({ channel: s.channel, delayS: s.delay_s })),
        quietHours: rule.quiet_hours === null ? null : { from: rule.quiet_hours.from, to: rule.quiet_hours.to },
        onlyOnShift: rule.only_on_shift,
      },
      PERSONAL_LIMITS,
    );
    const [first] = errors;
    if (first !== undefined) {
      const field =
        'index' in first ? `${at}.steps.${String(first.index)}.delay_s` : first.code === 'rule.quiet_hours.invalid_time' ? `${at}.quiet_hours.${first.field}` : `${at}.${RULE_FIELD[first.code] ?? 'steps'}`;
      const message =
        first.code === 'rule.step.delay_too_large'
          ? `a step waits at most ${String(PERSONAL_LIMITS.maxDelayS)} seconds`
          : first.code === 'rule.steps.too_many'
            ? `at most ${String(PERSONAL_LIMITS.maxSteps)} steps`
            : `the rule cannot be used: ${first.code}`;
      throw new ApiError('validation_failed', message, { field });
    }
    const quiet = rule.quiet_hours;
    return {
      severity: rule.severity,
      steps: rule.steps.map((s) => ({ channel: s.channel, delay_s: s.delay_s })),
      quietHours: quiet === null ? null : { from: quiet.from, to: quiet.to, ...(quiet.timezone === undefined ? {} : { timezone: quiet.timezone }) },
      onlyOnShift: rule.only_on_shift,
    };
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The answer of stored rules. A row of another shape (steps that are not a list of objects, quiet hours that are neither null nor an
 * object) fails closed with StoredDataError (T-416): leaving it out would show the member no rule, and the client's next PUT, which
 * replaces the whole set, would delete it. The values themselves are checked by the response schema of the contract.
 */
export function userRulesAnswer(rows: readonly UserRuleRecord[]): { rules: unknown[] } {
  const SEVERITY_ORDER = ['critical', 'warning'];
  const rules = [...rows]
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
    .map((row) => {
      const stored: unknown = row.steps;
      if (!Array.isArray(stored)) throw new StoredDataError('the steps of a stored rule are not a list');
      const steps = stored.map((s: unknown) => {
        if (!isRecord(s)) throw new StoredDataError('a step of a stored rule is not an object');
        return { channel: s['channel'], delay_s: s['delay_s'] };
      });
      const q = row.quietHours;
      if (q !== null && !isRecord(q)) throw new StoredDataError('the quiet hours of a stored rule are not an object');
      const quiet = q === null ? null : { from: q['from'], to: q['to'], ...(typeof q['timezone'] === 'string' ? { timezone: q['timezone'] } : {}) };
      return { severity: row.severity, steps, quiet_hours: quiet, only_on_shift: row.onlyOnShift };
    });
  return { rules };
}
