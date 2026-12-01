// Environment copy (BUSINESS_LOGIC 2, API POST /environments/{id}/copy): host rewrite `from -> to` with `{service}`.
// The templates are never compiled into a regular expression: the host is compared by prefix, suffix and a fixed
// character check of the middle part, so user input cannot inject syntax and cannot cause backtracking.
// Every rewritten address is parsed again and must differ from the source in the host only.

import { validateEnvironmentKey, validateEnvironmentName } from './environment.ts';
import type { EnvKeyError, EnvNameError } from './environment.ts';
import { hasInvisibleCharacters, trimSpaces } from './text.ts';
import { MAX_HOST_LENGTH, MAX_URL_LENGTH, isHostName, isIpLiteral, parseBaseUrl, parseStrictUrl } from './urls.ts';
import type { BaseUrlError, CheckVia } from './urls.ts';

const PLACEHOLDER = '{service}';
// Stands in for the placeholder while a template goes through the URL parser (IDN to punycode).
const SENTINEL = 'xqzsvcqzx';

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
  | 'rewrite_to_placeholder_without_source'
  | 'rewrite_to_without_placeholder'
  | 'rewrite_to_equals_from';

interface CompiledRule {
  readonly prefix: string;
  readonly suffix: string;
  /** False when `from` is a literal host (no placeholder). */
  readonly captures: boolean;
  readonly to: string;
}

const SERVICE_CAPTURE = /^[a-z0-9-]+$/;
// What may stand in a template next to the placeholder: ASCII host characters or letters of other alphabets.
const TEMPLATE_CHARS = /^[a-z0-9_.\-\u0080-\uffff]*$/;

function countPlaceholders(t: string): number {
  return t.split(PLACEHOLDER).length - 1;
}

/** Lower-case ASCII (punycode) form of a template, placeholders kept; null when it is not a plain host template. */
function normalizeTemplate(raw: string, allowUnderscore: boolean): string | null {
  const t = trimSpaces(raw).toLowerCase();
  if (t.length > MAX_HOST_LENGTH || hasInvisibleCharacters(t)) return null;
  const count = countPlaceholders(t);
  if (!TEMPLATE_CHARS.test(t.split(PLACEHOLDER).join(''))) return null;
  let host: string;
  try {
    host = new URL(`https://${t.split(PLACEHOLDER).join(SENTINEL)}/`).hostname;
  } catch {
    return null;
  }
  // The stand-in must be there once per placeholder: a template that contains the stand-in itself is refused.
  if (host.split(SENTINEL).length - 1 !== count) return null;
  // The placeholder cannot share a label with non-ASCII letters: punycode would encode them together.
  if (host.split('.').some((label) => label.startsWith('xn--') && label.includes(SENTINEL))) return null;
  const out = host.split(SENTINEL).join(PLACEHOLDER);
  if (!isHostName(out.split(PLACEHOLDER).join('x'), allowUnderscore)) return null;
  return out;
}

export interface TemplateOptions {
  /** May host labels contain `_`? Asked of the caller, no default (the `{service}` value never contains it). */
  readonly allowUnderscoreHosts: boolean;
}

type CompileResult =
  | { readonly ok: true; readonly rule: CompiledRule }
  | { readonly ok: false; readonly error: RewriteRuleError };

function compileRule(rule: RewriteRule, options: TemplateOptions): CompileResult {
  if (trimSpaces(rule.from) === '') return { ok: false, error: 'rewrite_from_empty' };
  if (trimSpaces(rule.to) === '') return { ok: false, error: 'rewrite_to_empty' };
  if (countPlaceholders(rule.from.toLowerCase()) > 1) return { ok: false, error: 'rewrite_from_multiple_placeholders' };
  const from = normalizeTemplate(rule.from, options.allowUnderscoreHosts);
  if (from === null) return { ok: false, error: 'rewrite_from_invalid' };
  const to = normalizeTemplate(rule.to, options.allowUnderscoreHosts);
  if (to === null) return { ok: false, error: 'rewrite_to_invalid' };
  const at = from.indexOf(PLACEHOLDER);
  const toCount = countPlaceholders(to);
  if (at < 0 && toCount > 0) return { ok: false, error: 'rewrite_to_placeholder_without_source' };
  // Without the placeholder in `to`, every service would land on one address.
  if (at >= 0 && toCount === 0) return { ok: false, error: 'rewrite_to_without_placeholder' };
  if (to === from) return { ok: false, error: 'rewrite_to_equals_from' };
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
export function validateRewriteRule(rule: RewriteRule, options: TemplateOptions): RewriteRuleError | null {
  const c = compileRule(rule, options);
  return c.ok ? null : c.error;
}

/** Returns the `{service}` value when the host (lower case, from the URL parser) fits the template, or null. */
function matchHost(h: string, r: CompiledRule): string | null {
  if (!r.captures) return h === r.prefix ? '' : null;
  if (!h.startsWith(r.prefix) || !h.endsWith(r.suffix)) return null;
  // Empty when prefix and suffix overlap: not a service.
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
  /** Why the resulting address would not be accepted as a base URL (https, IP, credentials, port, ...). */
  readonly problems: readonly BaseUrlError[];
}

export interface RewriteOptions extends TemplateOptions {
  /** Where the checks of the address run from: decides whether an http result is flagged. */
  readonly via: CheckVia;
}

// An IP literal is always flagged here, also for an agent: a copied one still points at the machine of the source.
function problemsOf(url: string, options: RewriteOptions): readonly BaseUrlError[] {
  const problems: BaseUrlError[] = [];
  const r = parseBaseUrl(url, { via: options.via, onboarding: false, allowUnderscoreHosts: options.allowUnderscoreHosts });
  if (!r.ok && r.error.code !== 'base_url_ip_literal') problems.push(r.error.code);
  const parsed = parseStrictUrl(trimSpaces(url));
  if (parsed !== null && isIpLiteral(parsed.hostname)) problems.push('base_url_ip_literal');
  return problems;
}

function unchanged(baseUrl: string, status: RewriteStatus, options: RewriteOptions): RewriteResult {
  return { status, matched: false, url: baseUrl, service: null, problems: status === 'invalid_url' ? [] : problemsOf(baseUrl, options) };
}

/** Replaces the host text inside `scheme://[userinfo@]host[:port]rest`; null when the text does not have that shape. */
function spliceHost(raw: string, newHost: string): string | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:[/]{2})([^/?#]*)([\s\S]*)$/.exec(raw);
  if (m === null) return null;
  const authority = m[2] ?? '';
  const at = authority.lastIndexOf('@');
  const hostPort = authority.slice(at + 1);
  const colon = hostPort.lastIndexOf(':');
  const port = colon >= 0 ? hostPort.slice(colon) : '';
  return `${m[1] ?? ''}${authority.slice(0, at + 1)}${newHost}${port}${m[3] ?? ''}`;
}

/** The result differs from the source in the host and nowhere else. */
function sameExceptHost(a: URL, b: URL, newHost: string): boolean {
  return (
    b.hostname === newHost &&
    a.protocol === b.protocol &&
    a.username === b.username &&
    a.password === b.password &&
    a.port === b.port &&
    a.pathname === b.pathname &&
    a.search === b.search &&
    a.hash === b.hash
  );
}

/**
 * Both hosts are well formed, and the captured text is not a piece of punycode: cutting `xn--...` apart or gluing it
 * to other letters gives another name, and `{service}` is meant for `[a-z0-9-]+` as people write it.
 */
function usableHosts(host: string, newHost: string, service: string, r: CompiledRule, options: RewriteOptions): boolean {
  if (!isHostName(host, options.allowUnderscoreHosts) || !isHostName(newHost, options.allowUnderscoreHosts)) return false;
  if (!r.captures) return true;
  const touched = `${r.prefix.slice(r.prefix.lastIndexOf('.') + 1)}${service}${r.suffix.split('.', 1)[0] ?? ''}`;
  const built = r.to.split('.').filter((label) => label.includes(PLACEHOLDER));
  return !touched.startsWith('xn--') && !built.some((label) => label.split(PLACEHOLDER).join(service).startsWith('xn--'));
}

function rewriteCompiled(baseUrl: string, r: CompiledRule, options: RewriteOptions): RewriteResult {
  const raw = trimSpaces(baseUrl);
  if (raw.length > MAX_URL_LENGTH) return unchanged(baseUrl, 'invalid_url', options);
  const parsed = parseStrictUrl(raw);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    // Backslashes, missing `//`, control characters, spaces and the like: the address is not trusted.
    return unchanged(baseUrl, parseStrictUrl(raw) === null && looksLikeUrl(raw) ? 'unmatched' : 'invalid_url', options);
  }
  const service = matchHost(parsed.hostname, r);
  if (service === null) return unchanged(baseUrl, 'unmatched', options);
  const newHost = r.to.split(PLACEHOLDER).join(service);
  if (!usableHosts(parsed.hostname, newHost, service, r, options)) return unchanged(baseUrl, 'unmatched', options);
  const spliced = spliceHost(raw, newHost);
  let reparsed: URL | null = null;
  if (spliced !== null) {
    try {
      reparsed = new URL(spliced);
    } catch {
      reparsed = null;
    }
  }
  if (spliced === null || reparsed === null || !sameExceptHost(parsed, reparsed, newHost)) {
    return unchanged(baseUrl, 'unmatched', options);
  }
  return {
    status: 'rewritten',
    matched: true,
    url: spliced,
    service: r.captures ? service : null,
    problems: problemsOf(spliced, options),
  };
}

// An address that has a scheme and a host part but is written in a way the strict parser refuses.
function looksLikeUrl(raw: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:[/\\]/.test(raw);
}

export type RewriteOutcome =
  | { readonly ok: true; readonly result: RewriteResult }
  | { readonly ok: false; readonly error: RewriteRuleError };

/** Rewrites one base URL: host from the rule, scheme, credentials, port, path, query and fragment untouched. */
export function rewriteBaseUrl(baseUrl: string, rule: RewriteRule, options: RewriteOptions): RewriteOutcome {
  const c = compileRule(rule, options);
  if (!c.ok) return { ok: false, error: c.error };
  return { ok: true, result: rewriteCompiled(baseUrl, c.rule, options) };
}

export interface CopyFlags {
  readonly checks: boolean;
  readonly rules: boolean;
  readonly secrets: boolean;
  readonly oncall: boolean;
}

const FLAG_KEYS = ['checks', 'rules', 'secrets', 'oncall'] as const;

export interface ResolvedCopyFlags {
  readonly flags: CopyFlags;
  /** Keys that are not booleans, and unknown keys. */
  readonly invalid: readonly string[];
}

/**
 * Defaults: checks yes, rules yes, secrets no (usually the new environment has its own), on-call no.
 * Only booleans are accepted: "false", 0 or null are reported, never read as a value.
 */
export function resolveCopyFlags(input: unknown): ResolvedCopyFlags {
  const invalid: string[] = [];
  let src: Record<string, unknown> = {};
  if (input === undefined) src = {};
  else if (typeof input === 'object' && input !== null && !Array.isArray(input)) src = { ...input };
  else invalid.push('flags');
  for (const k of Object.keys(src)) if (!(FLAG_KEYS as readonly string[]).includes(k)) invalid.push(k);
  const pick = (key: (typeof FLAG_KEYS)[number], dflt: boolean): boolean => {
    const v = src[key];
    if (v === undefined) return dflt;
    if (typeof v === 'boolean') return v;
    invalid.push(key);
    return dflt;
  };
  const flags = { checks: pick('checks', true), rules: pick('rules', true), secrets: pick('secrets', false), oncall: pick('oncall', false) };
  return { flags, invalid };
}

export interface CopySourceService {
  readonly serviceId: string;
  readonly serviceName: string;
  /** Base URL in the source environment; null when the service has none there. */
  readonly baseUrl: string | null;
  /** Where the checks of the service run from; 'cloud' when at least one of them does. */
  readonly via: CheckVia;
}

export interface CopyPreviewItem {
  readonly serviceId: string;
  readonly serviceName: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly matched: boolean;
  readonly status: RewriteStatus | 'no_url';
  /** Why the new address would not pass as a base URL (https required, IP literal, credentials, ...). */
  readonly problems: readonly BaseUrlError[];
  /** Not matched, invalid and flagged addresses are copied as is or as rewritten and must be checked by hand. */
  readonly needsManualEdit: boolean;
}

export type CopyPlanError =
  | { readonly field: 'name'; readonly code: EnvNameError }
  | { readonly field: 'key'; readonly code: EnvKeyError }
  | { readonly field: 'rewrite'; readonly code: RewriteRuleError }
  | { readonly field: 'flags'; readonly code: 'copy_flag_invalid'; readonly key: string };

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
  readonly flags?: unknown;
  readonly services: readonly CopySourceService[];
  /** May host labels contain `_`? No default. */
  readonly allowUnderscoreHosts: boolean;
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

  const compiled = compileRule(input.rewrite, input);
  if (!compiled.ok) errors.push({ field: 'rewrite', code: compiled.error });

  const resolved = resolveCopyFlags(input.flags);
  for (const key of resolved.invalid) errors.push({ field: 'flags', code: 'copy_flag_invalid', key });

  const items: CopyPreviewItem[] = input.services.map((s) => {
    if (s.baseUrl === null) {
      return { serviceId: s.serviceId, serviceName: s.serviceName, from: null, to: null, matched: false, status: 'no_url', problems: [], needsManualEdit: false };
    }
    if (!compiled.ok) {
      return { serviceId: s.serviceId, serviceName: s.serviceName, from: s.baseUrl, to: null, matched: false, status: 'unmatched', problems: [], needsManualEdit: true };
    }
    const r = rewriteCompiled(s.baseUrl, compiled.rule, { via: s.via, allowUnderscoreHosts: input.allowUnderscoreHosts });
    return {
      serviceId: s.serviceId,
      serviceName: s.serviceName,
      from: s.baseUrl,
      to: r.url,
      matched: r.matched,
      status: r.status,
      problems: r.problems,
      needsManualEdit: !r.matched || r.problems.length > 0,
    };
  });

  return {
    valid: errors.length === 0,
    errors,
    flags: resolved.flags,
    items,
    summary: {
      total: items.length,
      matched: items.filter((i) => i.matched).length,
      needsManualEdit: items.filter((i) => i.needsManualEdit).length,
      withoutUrl: items.filter((i) => i.status === 'no_url').length,
    },
  };
}
