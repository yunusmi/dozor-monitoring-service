import { ApiError } from '../../app/public';
import { type CreatePageInput, type DnsChallengeRow, type PageRow, type PagePatch, type PreviewFeed, type PreviewState, type ServiceOption, type StatusPagesSource, type VerifyOutcome } from './source';

export interface FakeStatusPages extends StatusPagesSource {
  readonly calls: string[];
  /** Makes the next verify-domain answer verified (the customer "published the DNS record"). */
  dnsReady(value: boolean): void;
  /** The last patch the "server" got. */
  lastPatch(): PagePatch | null;
  /** Somebody else changes the saved page (another tab, another person). */
  external(id: string, change: (row: PageRow) => PageRow): void;
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the call of the named action ("list", "create", "update", "verify", "services", "preview"); null = work. */
  fail?: (action: string) => Error | null;
  /** Holds the named action until the returned promise settles (a slow answer under the test's control); undefined: no hold. */
  hold?: (action: string) => Promise<void> | undefined;
  /** An error AFTER the action was applied: the answer is lost, the change is saved. */
  failAfter?: (action: string) => Error | null;
  preview?: PreviewFeed;
  services?: readonly ServiceOption[];
  /** Domains already verified by other companies: verifying the same one is a conflict. */
  takenDomains?: readonly string[];
}

export function createFakeStatusPages(initial: readonly PageRow[], options: FakeOptions = {}): FakeStatusPages {
  let rows = [...initial];
  const calls: string[] = [];
  let next = 1;
  let ready = false;
  let patched: PagePatch | null = null;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const held = options.hold?.(action);
    if (held !== undefined) await held;
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  const find = (id: string): PageRow => {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
    return row;
  };
  const put = (row: PageRow): PageRow => { rows = rows.map((r) => (r.id === row.id ? row : r)); return row; };
  return {
    calls,
    dnsReady: (value) => { ready = value; },
    lastPatch: () => patched,
    external: (id, change) => { put(change(find(id))); },
    async list() {
      await enter('list');
      return rows;
    },
    async create(input: CreatePageInput) {
      await enter('create');
      if (rows.some((r) => r.slug === input.slug)) throw slugTaken();
      const row: PageRow = { id: `sp-${String(next++)}`, name: input.name, slug: input.slug, customDomain: null, domainVerifiedAt: null, options: {}, components: [], domainChallenge: null };
      rows = [...rows, row];
      return row;
    },
    async update(id, patch) {
      await enter('update');
      patched = patch;
      const old = find(id);
      if (patch.slug !== undefined && rows.some((r) => r.id !== id && r.slug === patch.slug)) throw slugTaken();
      const domainChanged = patch.customDomain !== undefined && patch.customDomain !== old.customDomain;
      const components = patch.components === undefined
        ? old.components
        : patch.components.map((c, i) => {
            const prior = old.components.find((o) => o.name === c.name);
            return { id: prior?.id ?? `cmp-${String(next++)}-${String(i)}`, name: c.name, serviceIds: [...c.serviceIds] };
          });
      const late = options.failAfter?.('update') ?? null;
      const applied = put({
        ...old,
        name: patch.name ?? old.name,
        slug: patch.slug ?? old.slug,
        customDomain: patch.customDomain === undefined ? old.customDomain : patch.customDomain,
        domainVerifiedAt: domainChanged ? null : old.domainVerifiedAt,
        domainChallenge: domainChanged ? challengeFor(patch.customDomain ?? null) : old.domainChallenge,
        options: patch.options ?? old.options,
        components,
      });
      if (late !== null) throw late;
      return applied;
    },
    async verifyDomain(id): Promise<VerifyOutcome> {
      await enter('verify');
      const row = find(id);
      if (row.customDomain === null) throw new ApiError({ code: 'validation_failed', status: 422, message: 'no domain' });
      if (options.takenDomains?.includes(row.customDomain) === true) throw new ApiError({ code: 'conflict', status: 409, message: 'conflict', field: 'body.custom_domain' });
      if (!ready) return { verified: false, verifiedAt: null, challenge: challengeFor(row.customDomain) };
      const verifiedAt = new Date().toISOString();
      put({ ...row, domainVerifiedAt: verifiedAt });
      return { verified: true, verifiedAt, challenge: null };
    },
    async services() {
      await enter('services');
      return options.services ?? SAMPLE_SERVICES;
    },
    async preview() {
      await enter('preview');
      return options.preview ?? SAMPLE_PREVIEW;
    },
  };
}

// the answers of the real API (apps/api status module): a taken slug is `slug_taken` on `body.slug`
const slugTaken = (): ApiError => new ApiError({ code: 'slug_taken', status: 409, message: 'this address is taken', field: 'body.slug' });

/** The TXT proof the API names for a domain (the domains module: `_dozor-verification.<domain>`). */
export function challengeFor(domain: string | null): DnsChallengeRow | null {
  return domain === null ? null : { name: `_dozor-verification.${domain}`, content: 'dozor-verification=demo-token' };
}

export const SAMPLE_SERVICES: readonly ServiceOption[] = [
  { id: 'svc-auth', name: 'auth' },
  { id: 'svc-sso', name: 'sso' },
  { id: 'svc-oauth', name: 'oauth' },
  { id: 'svc-gateway', name: 'gateway' },
  { id: 'svc-push', name: 'push-notifications' },
  { id: 'svc-user-notify', name: 'user-notifications' },
  { id: 'svc-chats', name: 'group-chats' },
  { id: 'svc-mailer', name: 'mailer' },
];

const days = (n: number, mark: Readonly<Record<number, 'degraded' | 'major_outage'>> = {}): PreviewState[] =>
  Array.from({ length: n }, (_, i) => mark[i] ?? 'operational');

export const SAMPLE_PREVIEW: PreviewFeed = {
  notice: { title: 'Плановые работы 4 дек, 02:00–02:30', body: 'Обновление API-шлюза. Возможны кратковременные ошибки push-уведомлений.' },
  components: new Map([
    ['cmp-app', { state: 'operational', uptime: 99.98, responseMs: 120, days: days(60, { 41: 'degraded' }) }],
    ['cmp-api', { state: 'major_outage', uptime: 99.93, responseMs: 480, days: days(60, { 59: 'major_outage' }) }],
    ['cmp-push', { state: 'degraded', uptime: 99.71, responseMs: 310, days: days(60, { 30: 'degraded', 31: 'degraded', 59: 'degraded' }) }],
    ['cmp-chats', { state: 'operational', uptime: 100, responseMs: 90, days: days(60) }],
    ['cmp-mail', { state: 'operational', uptime: 99.9, responseMs: 210, days: days(60, { 57: 'degraded' }) }],
  ]),
  incidents: [
    { id: 'inc-147', title: 'API gateway: ошибки 503', updates: [{ id: 'u2', at: '2026-12-03T03:30:00Z', body: 'Причина найдена, выкатываем исправление.' }, { id: 'u1', at: '2026-12-03T03:12:00Z', body: 'Расследуем рост ошибок.' }] },
  ],
};

/** Demo page (the mockup of P1): a verified domain, five components. */
export const SAMPLE_PAGES: readonly PageRow[] = [
  {
    id: 'sp-padel',
    name: 'PadelApp Status',
    slug: 'padelapp',
    customDomain: 'status.padelapp.club',
    domainVerifiedAt: '2026-11-20T10:00:00Z',
    options: { auto_status: true, critical_template: true, critical_message: 'Мы расследуем сбой и скоро сообщим подробности.', subscriptions: true, show_response_time: false },
    components: [
      { id: 'cmp-app', name: 'Приложение и вход', serviceIds: ['svc-auth', 'svc-sso', 'svc-oauth'] },
      { id: 'cmp-api', name: 'API', serviceIds: ['svc-gateway'] },
      { id: 'cmp-push', name: 'Push-уведомления', serviceIds: ['svc-push', 'svc-user-notify'] },
      { id: 'cmp-chats', name: 'Чаты', serviceIds: ['svc-chats'] },
      { id: 'cmp-mail', name: 'Почта', serviceIds: ['svc-mailer'] },
    ],
    domainChallenge: challengeFor('status.padelapp.club'),
  },
];
