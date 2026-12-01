// Environment copy (BUSINESS_LOGIC 2, API POST /environments/{id}/copy): host rewrite `from -> to` with `{service}`.
// The templates are never compiled into a regular expression: the host is compared by prefix, suffix and a fixed
// character check of the middle part, so user input cannot inject syntax and cannot cause backtracking.

import { validateEnvironmentKey, validateEnvironmentName } from './environment.ts';
import type { EnvKeyError, EnvNameError } from './environment.ts';

const PLACEHOLDER = '{service}';

export interface RewriteRule {
  /** Host template of the source environment, e.g. `{service}.padelapp.club`. */
  readonly from: string;
  /** Host template of the new environment, e.g. `stage.{service}.padelapp.club`. */
  readonly to: string;
}

export type RewriteRuleError =
  | 'rewrite_from_empty'
  | 'rewrite_from_invalid'
  | 'rewrite_from_multiple_placeholders'
  | 'rewrite_to_empty'
  | 'rewrite_to_invalid'
  | 'rewrite_to_placeholder_without_source';

interface CompiledRule {
  readonly prefix: string;
  readonly suffix: string;
  /** False when `from` is a literal host (no placeholder). */
  readonly captures: boolean;
  readonly to: string;
}

// Labels of letters, digits and hyphens separated by single dots. The placeholder is replaced by "x" before the check.
const HOST_SHAPE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const SERVICE_CAPTURE = /^[a-z0-9-]+$/;

function countPlaceholders(t: string): number {
  return t.split(PLACEHOLDER).length - 1;
}

function hostTemplateIsValid(t: string): boolean {
  return HOST_SHAPE.test(t.split(PLACEHOLDER).join('x'));
}

export type CompileResult =
  | { readonly ok: true; readonly rule: CompiledRule }
  | { readonly ok: false; readonly error: RewriteRuleError };

function compileRule(rule: RewriteRule): CompileResult {
  const from = rule.from.trim().toLowerCase();
  const to = rule.to.trim().toLowerCase();
  if (from === '') return { ok: false, error: 'rewrite_from_empty' };
  if (to === '') return { ok: false, error: 'rewrite_to_empty' };
  const fromCount = countPlaceholders(from);
  if (fromCount > 1) return { ok: false, error: 'rewrite_from_multiple_placeholders' };
  if (!hostTemplateIsValid(from)) return { ok: false, error: 'rewrite_from_invalid' };
  if (!hostTemplateIsValid(to)) return { ok: false, error: 'rewrite_to_invalid' };
  if (fromCount === 0 && countPlaceholders(to) > 0) return { ok: false, error: 'rewrite_to_placeholder_without_source' };
  const at = from.indexOf(PLACEHOLDER);
  return {
    ok: true,
    rule: {
      prefix: at < 0 ? from : from.slice(0, at),
      suffix: at < 0 ? '' : from.slice(at + PLACEHOLDER.length),
      captures: at >= 0,
      to,
    },
  };
}

/** Checks both templates; null when the rule is usable. */
export function validateRewriteRule(rule: RewriteRule): RewriteRuleError | null {
  const c = compileRule(rule);
  return c.ok ? null : c.error;
}

/** Returns the `{service}` value when the host fits the template, or null. Case-insensitive. */
function matchHost(host: string, r: CompiledRule): string | null {
  const h = host.toLowerCase();
  if (!r.captures) return h === r.prefix ? '' : null;
  if (h.length <= r.prefix.length + r.suffix.length) return null;
  if (!h.startsWith(r.prefix) || !h.endsWith(r.suffix)) return null;
  const middle = h.slice(r.prefix.length, h.length - r.suffix.length);
  return SERVICE_CAPTURE.test(middle) ? middle : null;
}

export type RewriteStatus = 'rewritten' | 'unmatched' | 'invalid_url';

export interface RewriteResult {
  readonly status: RewriteStatus;
  readonly matched: boolean;
  /** The new address; for unmatched and invalid addresses the original, copied as is. */
  readonly url: string;
  /** Captured `{service}` value when matched with a placeholder. */
  readonly service: string | null;
}

function spliceHost(raw: string, parsed: URL, newHost: string): string {
  const simple = !/[\u0000- ]/.test(raw);
  const m = simple ? /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(raw) : null;
  if (m !== null) {
    const authority = m[2] ?? '';
    const at = authority.lastIndexOf('@');
    const userinfo = authority.slice(0, at + 1);
    const hostPort = authority.slice(at + 1);
    const colon = hostPort.lastIndexOf(':');
    const port = colon >= 0 ? hostPort.slice(colon) : '';
    return `${m[1] ?? ''}${userinfo}${newHost}${port}${m[3] ?? ''}`;
  }
  const copy = new URL(parsed.href);
  copy.hostname = newHost;
  return copy.href;
}

function rewriteCompiled(baseUrl: string, r: CompiledRule): RewriteResult {
  const raw = baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { status: 'invalid_url', matched: false, url: baseUrl, service: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { status: 'invalid_url', matched: false, url: baseUrl, service: null };
  }
  const service = matchHost(parsed.hostname, r);
  if (service === null) return { status: 'unmatched', matched: false, url: baseUrl, service: null };
  const newHost = r.to.split(PLACEHOLDER).join(service);
  return {
    status: 'rewritten',
    matched: true,
    url: spliceHost(raw, parsed, newHost),
    service: r.captures ? service : null,
  };
}

export type RewriteOutcome =
  | { readonly ok: true; readonly result: RewriteResult }
  | { readonly ok: false; readonly error: RewriteRuleError };

/** Rewrites one base URL: host from the rule, scheme, credentials, port, path, query and fragment untouched. */
export function rewriteBaseUrl(baseUrl: string, rule: RewriteRule): RewriteOutcome {
  const c = compileRule(rule);
  if (!c.ok) return { ok: false, error: c.error };
  return { ok: true, result: rewriteCompiled(baseUrl, c.rule) };
}

export interface CopyFlags {
  readonly checks: boolean;
  readonly rules: boolean;
  readonly secrets: boolean;
  readonly oncall: boolean;
}

/** Defaults: checks yes, rules yes, secrets no (usually the new environment has its own), on-call no. */
export function resolveCopyFlags(flags: Partial<CopyFlags> | undefined): CopyFlags {
  return {
    checks: flags?.checks ?? true,
    rules: flags?.rules ?? true,
    secrets: flags?.secrets ?? false,
    oncall: flags?.oncall ?? false,
  };
}

export interface CopySourceService {
  readonly serviceId: string;
  readonly serviceName: string;
  /** Base URL in the source environment; null when the service has none there. */
  readonly baseUrl: string | null;
}

export interface CopyPreviewItem {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly matched: boolean;
  readonly status: RewriteStatus | 'no_url';
  /** Not matched and invalid addresses are copied as is and must be edited by hand. */
  readonly needsManualEdit: boolean;
}

export type CopyPlanError =
  | { readonly field: 'name'; readonly code: EnvNameError }
  | { readonly field: 'key'; readonly code: EnvKeyError }
  | { readonly field: 'rewrite'; readonly code: RewriteRuleError };

export interface CopyPlan {
  /** False when there are errors: nothing may be written. */
  readonly valid: boolean;
  readonly errors: readonly CopyPlanError[];
  readonly flags: CopyFlags;
  readonly items: readonly CopyPreviewItem[];
  readonly summary: {
    readonly total: number;
    readonly matched: number;
    readonly needsManualEdit: number;
    readonly withoutUrl: number;
  };
}

export interface CopyInput {
  readonly name: string;
  readonly key: string;
  readonly existingEnvironments: readonly { readonly name: string; readonly key: string }[];
  readonly rewrite: RewriteRule;
  readonly flags?: Partial<CopyFlags>;
  readonly services: readonly CopySourceService[];
}

/**
 * The copy decision. With `dry_run` the caller returns `items` and `summary` as the preview and writes nothing;
 * otherwise it applies the plan when `valid`.
 */
export function planEnvironmentCopy(input: CopyInput): CopyPlan {
  const errors: CopyPlanError[] = [];
  const nameCheck = validateEnvironmentName(input.name, input.existingEnvironments.map((e) => e.name));
  if (!nameCheck.ok) errors.push({ field: 'name', code: nameCheck.error });
  const keyCheck = validateEnvironmentKey(input.key, input.existingEnvironments.map((e) => e.key));
  if (!keyCheck.ok) errors.push({ field: 'key', code: keyCheck.error });

  const compiled = compileRule(input.rewrite);
  if (!compiled.ok) errors.push({ field: 'rewrite', code: compiled.error });

  const items: CopyPreviewItem[] = input.services.map((s) => {
    if (s.baseUrl === null || !compiled.ok) {
      return {
        serviceId: s.serviceId,
        serviceName: s.serviceName,
        from: s.baseUrl,
        to: null,
        matched: false,
        status: s.baseUrl === null ? 'no_url' : 'unmatched',
        needsManualEdit: s.baseUrl !== null,
      } satisfies CopyPreviewItem;
    }
    const r = rewriteCompiled(s.baseUrl, compiled.rule);
    return {
      serviceId: s.serviceId,
      serviceName: s.serviceName,
      from: s.baseUrl,
      to: r.url,
      matched: r.matched,
      status: r.status,
      needsManualEdit: !r.matched,
    } satisfies CopyPreviewItem;
  });

  return {
    valid: errors.length === 0,
    errors,
    flags: resolveCopyFlags(input.flags),
    items,
    summary: {
      total: items.length,
      matched: items.filter((i) => i.matched).length,
      needsManualEdit: items.filter((i) => i.needsManualEdit).length,
      withoutUrl: items.filter((i) => i.status === 'no_url').length,
    },
  };
}
