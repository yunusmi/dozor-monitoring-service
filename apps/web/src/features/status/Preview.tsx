import { Button } from '@dozor/ui/button';
import { UptimeBars, type UptimeDay, type UptimeState } from '@dozor/ui/uptime-bars';
import { useFormat } from '../../app/public';
import type { Draft, DraftComponent } from './draft';
import { messages } from './messages';
import type { PageRow, PreviewComponent, PreviewFeed, PreviewState } from './source';

/** A preview answer with the signature of the saved components it was asked for (componentsSignature of that base page). */
export interface ReadFeed {
  readonly feed: PreviewFeed;
  readonly base: string;
}
export type PreviewLoad = { readonly kind: 'loading' } | { readonly kind: 'error'; readonly retry: () => void } | { readonly kind: 'ready'; readonly read: ReadFeed };

/**
 * What the server computes the live state from: the saved components with their sets of services (sorted, without repeats). A feed read
 * for another signature was computed from other services and is not used.
 */
export function componentsSignature(page: Pick<PageRow, 'components'>): string {
  return JSON.stringify(page.components.map((c) => [c.id, [...new Set(c.serviceIds)].sort()]));
}

const BAR: Record<PreviewState, UptimeState> = { operational: 'up', degraded: 'degraded', partial_outage: 'down', major_outage: 'down', maintenance: 'none', unknown: 'none' };
const STATE_KEY = {
  operational: 'stateOperational',
  degraded: 'stateDegraded',
  partial_outage: 'statePartial',
  major_outage: 'stateMajor',
  maintenance: 'stateMaintenance',
  unknown: 'stateUnknown',
} as const;

/**
 * The live state of a component of the draft. The server computes it for the SAVED component from the SAVED services, so it is used only
 * when the feed was read for exactly this saved page (its signature: an answer kept from before a publish or a change elsewhere is not)
 * and the draft component is that saved component with the same services; a new component, or one whose services changed in the draft,
 * has no state until it is published (never the state of other services). null: no state to show.
 */
export function liveStateOf(component: DraftComponent, saved: PageRow, read: ReadFeed | null): PreviewComponent | null {
  if (read === null || read.base !== componentsSignature(saved)) return null;
  const feed = read.feed;
  const was = saved.components.find((c) => c.id === component.key);
  if (was === undefined) return null;
  // the same SET of services (the order does not matter, a repeated id does not count twice)
  const before = new Set(was.serviceIds);
  const now = new Set(component.serviceIds);
  const same = before.size === now.size && [...before].every((s) => now.has(s));
  return same ? (feed.components.get(component.key) ?? null) : null;
}

/**
 * The live preview of the public page, drawn from the draft in the editor. EVERY string (page title, component names, notice and incident
 * updates) goes in as a React text node: never as HTML, and nothing is loaded from another origin (no iframe, no image of the customer).
 */
export function Preview({ draft, saved, load }: { draft: Draft; saved: PageRow; load: PreviewLoad }) {
  const t = messages.useT();
  const format = useFormat();
  const read = load.kind === 'ready' ? load.read : null;
  // the notice and the incidents belong to the page, not to its components: they are shown from any answer of this page
  const feed = read?.feed ?? null;
  // a feed of this very saved page: a component without state then really waits for a publish (an older answer is being refreshed)
  const current = read !== null && read.base === componentsSignature(saved);
  const title = draft.name.trim() === '' ? t('previewUntitled') : draft.name.trim();
  const domain = draft.domain.trim();
  const where = domain === '' ? t('previewSlugHost', { slug: draft.slug }) : domain;
  // a letter of the title is the logo of the mockup; spread keeps a surrogate pair whole
  const initial = [...title][0]?.toUpperCase() ?? '';
  return (
    <section className="status-preview" aria-labelledby="status-preview-title">
      <h2 id="status-preview-title" className="status-preview-kicker">{t('previewKicker', { where })}</h2>
      <div className="status-frame" data-testid="status-preview">
        <div className="status-frame-head">
          <span className="status-logo" aria-hidden="true">{initial}</span>
          <span className="status-frame-title">{title}</span>
          {draft.toggles.subscriptions && <span className="status-subscribe">{t('previewSubscribe')}</span>}
        </div>
        {load.kind === 'loading' && <p role="status" className="status-quiet dz-text-muted">{t('previewLoading')}</p>}
        {load.kind === 'error' && (
          <p role="alert" className="status-quiet">
            {t('previewError')} <Button variant="ghost" onClick={load.retry}>{t('retry')}</Button>
          </p>
        )}
        {feed?.notice != null && (
          <div className="status-notice">
            <span className="status-notice-title">{feed.notice.title}</span>
            <span className="status-notice-body">{feed.notice.body}</span>
          </div>
        )}
        {draft.components.length === 0 ? (
          <p className="status-quiet dz-text-muted">{t('previewNoComponents')}</p>
        ) : (
          <ul className="status-comps" aria-label={t('previewComponents')}>
            {draft.components.map((c) => {
              const data = liveStateOf(c, saved, read);
              const name = c.name.trim() === '' ? t('componentUnnamed') : c.name.trim();
              const days: UptimeDay[] = (data?.days ?? []).map((d) => ({ state: BAR[d] }));
              const bad = data !== null && data.state !== 'operational';
              // the feed was read, but this component has no state of its own yet: it gets one once the draft is published
              const later = current && data === null;
              return (
                <li key={c.key} className="status-comp">
                  <div className="status-comp-line">
                    <span>{name}</span>
                    {bad && <span className="status-comp-state" data-state={data.state}>{t(STATE_KEY[data.state])}</span>}
                    {later && <span className="status-comp-meta dz-text-muted">{t('previewAfterPublish')}</span>}
                    {draft.toggles.showResponseTime && data?.responseMs != null && <span className="status-comp-meta dz-text-muted">{t('previewResponse', { ms: format.number(data.responseMs) })}</span>}
                    <span className="status-comp-meta">{data?.uptime == null ? '' : `${format.number(data.uptime, { maximumFractionDigits: 2 })}%`}</span>
                  </div>
                  {days.length > 0 && <UptimeBars days={days} label={t('previewBarsLabel', { name, count: days.length })} />}
                </li>
              );
            })}
          </ul>
        )}
        {feed !== null && feed.incidents.length > 0 && (
          <div className="status-incidents">
            <h3 className="status-incidents-title">{t('previewIncidents')}</h3>
            <ul className="status-incident-list">
              {feed.incidents.map((i) => (
                <li key={i.id}>
                  <span className="status-incident-name">{i.title}</span>
                  <ul className="status-updates">
                    {i.updates.map((u) => (
                      <li key={u.id}>
                        {u.at !== null && !Number.isNaN(Date.parse(u.at)) && <time className="dz-text-muted" dateTime={u.at}>{format.dateTime(u.at)} </time>}
                        <span>{u.body}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
