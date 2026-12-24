import { toClient } from '@dozor/contracts/common';
import { DnsChallenge, StatusPage, VerifyDomainResult } from '@dozor/contracts/status-pages';
import { isApiError, type useApi } from '../../app/public';

/**
 * P1 = `packages/contracts/src/status-pages` (GET/POST /status-pages, PATCH /status-pages/{id}, POST /status-pages/{id}/verify-domain);
 * paths are relative to the api base. ASSUMPTIONS, one place to change:
 *  - `options` is a free JSON object in the contract. This screen reads and writes four switches in it (`auto_status`, `critical_template`,
 *    `subscriptions`, `show_response_time`) and the text `critical_message`; any other key a newer server keeps there is carried through
 *    unchanged. `critical_template` + `critical_message` are read by the server (contracts StatusPageServerOptions, T-268): off when missing.
 *  - The CNAME target is not in the contract; it is the constant CNAME_TARGET (mockup P1: status.dozor.run).
 *  - Domain states: none (no domain), verified (`domain_verified_at` set), pending (set, not verified yet), failed (the last
 *    verify-domain answered `verified: false`; known to this screen only, the server stores no "failed" state).
 *  - Draft and published (T-347): the API has NO draft/published flag and no unpublished page. What the server answers IS the public page;
 *    the draft lives only in this screen (local state) until "Опубликовать" sends the PATCH. A new page is public at once (GAP, reported).
 *  - A domain counts for uniqueness only once verified (T-023): saving a taken, unverified domain is fine; a 409 on verify means it was
 *    verified by another company meanwhile. The API refuses a taken slug with `slug_taken` on `body.slug` and a domain another company
 *    confirmed with `conflict` on `body.custom_domain` (apps/api status module).
 *  - The services list for the component picker is GET /services (Page of Service), read through every page (a cut list would hide services).
 *  - The live preview is drawn from the DRAFT (title, address, components, their order, the switches). Only the live state comes from the
 *    server: GET /status-pages/{id}/preview -> {notice, components: {<component id>: {state, uptime, response_ms, days[]}}, incidents: [...]},
 *    served by the API (T-090) but declared there as a local TODO-contract, not in packages/contracts (GAP). Its state is the state of the
 *    SAVED components: a new component, or one whose services changed in the draft, is drawn without state until it is published. When the
 *    preview cannot be read, the draft is still drawn. All strings of the answer are shown as TEXT only.
 *  - The TXT challenge comes with the page answer (`domain_challenge`, T-273; the API adds it to the contract's StatusPage as a local
 *    TODO-contract) and, after a check, from the verify-domain answer. A page answer without it (an older server) shows it after a check.
 *    CONTRACT QUESTION (apex domains need ALIAS/ANAME, internationalised names): see the report.
 *  - minRole: engineer changes the page, admin changes or verifies the domain; a member with a limited scope (Q-51) only views.
 */
export const CNAME_TARGET = 'status.dozor.run';

const fieldIs = (field: string | undefined, name: string): boolean => field === name || field === `body.${name}`;
/**
 * Which unique name a refusal is about. The API answers `slug_taken` on `body.slug` and `conflict` on `body.custom_domain`; the bare
 * field name is accepted too. Any other conflict is neither (a generic failure, never a guess).
 */
export function takenField(error: unknown): 'slug' | 'domain' | null {
  if (!isApiError(error)) return null;
  if (error.code === 'slug_taken') return 'slug';
  if (error.code !== 'conflict') return null;
  if (fieldIs(error.field, 'custom_domain')) return 'domain';
  return fieldIs(error.field, 'slug') ? 'slug' : null;
}

export interface OptionToggles {
  readonly autoStatus: boolean;
  readonly criticalTemplate: boolean;
  readonly subscriptions: boolean;
  readonly showResponseTime: boolean;
}
/** criticalTemplate is off when missing: the server publishes nothing for a page without `critical_template: true` (BUSINESS_LOGIC 7, T-268). */
export const DEFAULT_TOGGLES: OptionToggles = { autoStatus: true, criticalTemplate: false, subscriptions: true, showResponseTime: false };
const TOGGLE_KEYS = { autoStatus: 'auto_status', criticalTemplate: 'critical_template', subscriptions: 'subscriptions', showResponseTime: 'show_response_time' } as const;

/**
 * The switches as stored. `criticalTemplate` reads on only with a non-blank `critical_message`: a page saved before T-268 kept
 * `critical_template: true` without a text (the server publishes nothing for it), so it is shown off; saving another field then does not
 * stop on a missing template, and the next save writes it off, so a text added later never turns it on silently.
 */
export function readToggles(options: Readonly<Record<string, unknown>>): OptionToggles {
  const pick = (k: keyof OptionToggles): boolean => {
    const v = options[TOGGLE_KEYS[k]];
    return typeof v === 'boolean' ? v : DEFAULT_TOGGLES[k];
  };
  const text = options['critical_message'];
  const hasText = typeof text === 'string' && text.trim() !== '';
  return { autoStatus: pick('autoStatus'), criticalTemplate: pick('criticalTemplate') && hasText, subscriptions: pick('subscriptions'), showResponseTime: pick('showResponseTime') };
}
export function writeToggles(options: Readonly<Record<string, unknown>>, toggles: OptionToggles): Record<string, unknown> {
  const out: Record<string, unknown> = { ...options };
  for (const k of Object.keys(TOGGLE_KEYS) as (keyof OptionToggles)[]) out[TOGGLE_KEYS[k]] = toggles[k];
  return out;
}

/** The text of the automatic update of a Critical incident (`critical_message`); '' when missing. */
export function readTemplate(options: Readonly<Record<string, unknown>>): string {
  const v = options['critical_message'];
  return typeof v === 'string' ? v : '';
}
/** The options with the switches and the template written; the template key is written only when it changed (unknown keys survive). */
export function writeOptions(options: Readonly<Record<string, unknown>>, toggles: OptionToggles, template: string): Record<string, unknown> {
  const out = writeToggles(options, toggles);
  if (template !== readTemplate(options)) out['critical_message'] = template;
  return out;
}

export interface ComponentRow {
  readonly id: string;
  readonly name: string;
  readonly serviceIds: readonly string[];
}
export interface PageRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly customDomain: string | null;
  readonly domainVerifiedAt: string | null;
  /** The whole options object, so that keys unknown to this screen survive a save. */
  readonly options: Readonly<Record<string, unknown>>;
  readonly components: readonly ComponentRow[];
  /** The TXT record that proves the custom domain (`domain_challenge` of the page answer); null without a domain or from an older server. */
  readonly domainChallenge: DnsChallengeRow | null;
}
export interface ComponentWrite {
  readonly name: string;
  readonly serviceIds: readonly string[];
}
export interface PagePatch {
  readonly name?: string;
  readonly slug?: string;
  readonly customDomain?: string | null;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly components?: readonly ComponentWrite[];
}
export interface CreatePageInput {
  readonly name: string;
  readonly slug: string;
}
export interface DnsChallengeRow {
  readonly name: string;
  readonly content: string;
}
export interface VerifyOutcome {
  readonly verified: boolean;
  readonly verifiedAt: string | null;
  readonly challenge: DnsChallengeRow | null;
}
export interface ServiceOption {
  readonly id: string;
  readonly name: string;
}

export type PreviewState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'maintenance' | 'unknown';
export interface PreviewComponent {
  readonly state: PreviewState;
  /** Percent, or null when not known. */
  readonly uptime: number | null;
  readonly responseMs: number | null;
  /** Oldest first; one state per day. */
  readonly days: readonly PreviewState[];
}
export interface PreviewUpdate {
  readonly id: string;
  readonly at: string | null;
  readonly body: string;
}
export interface PreviewIncident {
  readonly id: string;
  readonly title: string;
  readonly updates: readonly PreviewUpdate[];
}
export interface PreviewFeed {
  readonly notice: { readonly title: string; readonly body: string } | null;
  readonly components: ReadonlyMap<string, PreviewComponent>;
  readonly incidents: readonly PreviewIncident[];
}

export interface StatusPagesSource {
  list(signal: AbortSignal): Promise<readonly PageRow[]>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  create(input: CreatePageInput, idempotencyKey: string): Promise<PageRow>;
  update(id: string, patch: PagePatch): Promise<PageRow>;
  verifyDomain(id: string, idempotencyKey: string): Promise<VerifyOutcome>;
  services(signal: AbortSignal): Promise<readonly ServiceOption[]>;
  preview(id: string, signal: AbortSignal): Promise<PreviewFeed>;
}

const CLIENT_PAGE = toClient(StatusPage);
const CLIENT_VERIFY = toClient(VerifyDomainResult);
const PAGES_PATH = '/status-pages';
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tolerant reading of one page; only the known fields are copied. null: not a status page of the contract. */
export function parsePage(raw: unknown): PageRow | null {
  const parsed = CLIENT_PAGE.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const options = isRecord(p.options) ? { ...p.options } : {};
  const components = [...p.components].sort((a, b) => a.position - b.position).map((c) => ({ id: c.id, name: c.name, serviceIds: [...c.service_ids] }));
  return { id: p.id, name: p.name, slug: p.slug, customDomain: p.custom_domain, domainVerifiedAt: p.domain_verified_at, options, components, domainChallenge: readChallenge(raw) };
}

/**
 * `domain_challenge` of the page answer (T-273). Read with the bounded server schema: a record that is too long, has control characters or
 * is of another type is not shown at all (a half record would be published wrong). It belongs to the page's domain only.
 */
function readChallenge(raw: unknown): DnsChallengeRow | null {
  if (!isRecord(raw)) return null;
  const domain = raw['custom_domain'];
  const parsed = DnsChallenge.safeParse(raw['domain_challenge']);
  if (!parsed.success || typeof domain !== 'string') return null;
  return challengeIsFor(parsed.data.name, domain) ? { name: parsed.data.name, content: parsed.data.content } : null;
}

/** The name of the TXT proof the API writes for a domain (apps/api domains module: TXT_PREFIX `_dozor-verification`). */
export const TXT_PREFIX = '_dozor-verification';
const canonical = (name: string): string => name.trim().toLowerCase().replace(/\.$/, '');
/**
 * Is this TXT record the proof of exactly this domain? Only `_dozor-verification.<domain>`, compared without case and a final dot on both
 * sides; a record of another domain (a stale or mixed-up answer) is never shown.
 */
export function challengeIsFor(name: string, domain: string): boolean {
  return canonical(name) === `${TXT_PREFIX}.${canonical(domain)}`;
}

function parseOnePage(raw: unknown): PageRow {
  const row = parsePage(raw);
  if (row === null) throw new TypeError('status pages: unreadable page');
  return row;
}

/** A page of pages: `{items, next_cursor}`. A row that is not a page is an error: a half list would hide a page. */
function parsePageOfPages(raw: unknown): { rows: PageRow[]; next: string | null } {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError('status pages: the answer is not a page');
  const rows = (raw['items'] as unknown[]).map(parseOnePage);
  const next = raw['next_cursor'];
  return { rows, next: typeof next === 'string' ? next : null };
}

function parseServiceOptions(raw: unknown): { rows: ServiceOption[]; next: string | null } {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError('services: the answer is not a page');
  const rows: ServiceOption[] = [];
  for (const item of raw['items'] as unknown[]) {
    if (isRecord(item) && typeof item['id'] === 'string' && typeof item['name'] === 'string') rows.push({ id: item['id'], name: item['name'] });
  }
  const next = raw['next_cursor'];
  return { rows, next: typeof next === 'string' ? next : null };
}

export function parseVerify(raw: unknown): VerifyOutcome {
  const parsed = CLIENT_VERIFY.safeParse(raw);
  if (!parsed.success) throw new TypeError('status pages: unreadable verification answer');
  const v = parsed.data;
  return { verified: v.verified, verifiedAt: v.domain_verified_at, challenge: v.challenge === undefined ? null : { name: v.challenge.name, content: v.challenge.content } };
}

const STATES: readonly PreviewState[] = ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance'];
/** A state this client does not know is "unknown", never "operational": a quiet green must not hide a newer kind of trouble. */
function readState(v: unknown): PreviewState {
  return typeof v === 'string' && (STATES as readonly string[]).includes(v) ? (v as PreviewState) : 'unknown';
}
const MAX_DAYS = 120;
const MAX_INCIDENTS = 20;
const MAX_UPDATES = 20;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

export function parsePreview(raw: unknown): PreviewFeed {
  if (!isRecord(raw)) throw new TypeError('status pages: unreadable preview');
  // a Map: an id like "__proto__" from the server must stay an ordinary key
  const components = new Map<string, PreviewComponent>();
  if (isRecord(raw['components'])) {
    for (const [id, c] of Object.entries(raw['components'])) {
      if (!isRecord(c)) continue;
      const days = Array.isArray(c['days']) ? (c['days'] as unknown[]).slice(-MAX_DAYS).map(readState) : [];
      components.set(id, { state: readState(c['state']), uptime: num(c['uptime']), responseMs: num(c['response_ms']), days });
    }
  }
  const incidents: PreviewIncident[] = [];
  if (Array.isArray(raw['incidents'])) {
    for (const i of (raw['incidents'] as unknown[]).slice(0, MAX_INCIDENTS)) {
      if (!isRecord(i) || typeof i['id'] !== 'string') continue;
      const updates: PreviewUpdate[] = [];
      if (Array.isArray(i['updates'])) {
        for (const u of (i['updates'] as unknown[]).slice(0, MAX_UPDATES)) {
          if (isRecord(u) && typeof u['id'] === 'string') updates.push({ id: u['id'], at: typeof u['at'] === 'string' ? u['at'] : null, body: str(u['body'], 2000) });
        }
      }
      incidents.push({ id: i['id'], title: str(i['title'], 300), updates });
    }
  }
  const n = raw['notice'];
  const notice = isRecord(n) ? { title: str(n['title'], 300), body: str(n['body'], 2000) } : null;
  return { notice, components, incidents };
}

const toComponentsBody = (components: readonly ComponentWrite[]) => components.map((c) => ({ name: c.name, service_ids: [...c.serviceIds] }));

export function createHttpStatusPagesSource(api: ReturnType<typeof useApi>): StatusPagesSource {
  const one = (id: string): string => `${PAGES_PATH}/${encodeURIComponent(id)}`;
  async function readAll<T>(path: string, signal: AbortSignal, parse: (raw: unknown) => { rows: T[]; next: string | null }): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer = await api.request({ path, query: { limit: PAGE_LIMIT, cursor }, signal, parse });
      rows.push(...answer.rows);
      if (answer.next === null) return rows;
      if (seen.has(answer.next)) throw new TypeError('status pages: the cursor repeats');
      seen.add(answer.next);
      cursor = answer.next;
    }
    throw new TypeError('status pages: too many pages');
  }
  return {
    list: (signal) => readAll(PAGES_PATH, signal, parsePageOfPages),
    create: (input, idempotencyKey) =>
      api.request({ method: 'POST', path: PAGES_PATH, idempotencyKey, body: { name: input.name, slug: input.slug, components: [] }, parse: parseOnePage }),
    update: (id, patch) => {
      const body: Record<string, unknown> = {};
      if (patch.name !== undefined) body['name'] = patch.name;
      if (patch.slug !== undefined) body['slug'] = patch.slug;
      if (patch.customDomain !== undefined) body['custom_domain'] = patch.customDomain;
      if (patch.options !== undefined) body['options'] = patch.options;
      if (patch.components !== undefined) body['components'] = toComponentsBody(patch.components);
      return api.request({ method: 'PATCH', path: one(id), body, parse: parseOnePage });
    },
    verifyDomain: (id, idempotencyKey) => api.request({ method: 'POST', path: `${one(id)}/verify-domain`, idempotencyKey, parse: parseVerify }),
    services: (signal) => readAll('/services', signal, parseServiceOptions),
    preview: (id, signal) => api.request({ path: `${one(id)}/preview`, signal, parse: parsePreview }),
  };
}
