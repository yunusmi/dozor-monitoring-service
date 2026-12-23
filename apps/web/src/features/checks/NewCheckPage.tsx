import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { SquaresFour } from '@phosphor-icons/react/dist/ssr/SquaresFour';
import { Link, useRouterState } from '@tanstack/react-router';
import { useIsMutating, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useSession } from '../../app/public';
import { isForbidden } from '../services/useServices';
import { ALL_CHECKS_PATH, CheckFormView, CREATE_CHECK_MUTATION, fromAll, OVERVIEW_PATH } from './CheckFormPage';
import { messages } from './messages';
import { createHttpServicePickSource, pickable, type ServicePickSource } from './pick';
import { createHttpCheckFormSource, type CheckFormSource } from './source';
import './checks.css';

/**
 * The query resource of the picker: its own, not `services`. Server events invalidate `services` on every `check.result`, and the
 * picker needs names and environments only, not live state: it is read when the screen opens and when the window regains focus.
 */
export const PICKER_RESOURCE = 'service-picker';

/** A refusal (4xx) is final; only a flaky network or a 5xx is worth one more try of a read. */
const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

export interface NewCheckProps {
  /** The K1 form (the same one a service opens). */
  readonly source: CheckFormSource;
  /** The services the picker offers. */
  readonly services: ServicePickSource;
  /** Where Cancel, the crumb and a successful save lead: G1 or the overview. */
  readonly backTo: string;
  /** The clock of the form (tests inject it). */
  readonly now?: () => number;
}

/**
 * G1 "Новая проверка" and the A1 button "Проверка" (T-390): `/checks/new` asks for the service, then shows the K1 form of that service
 * (CheckFormView, embedded). Another service starts the form again: its environments, address and agents are another service's.
 */
export function NewCheckView({ source, services, backTo, now }: NewCheckProps) {
  const t = messages.useT();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const allowed = hasRole(company?.role, 'engineer');
  const [pick, setPick] = useState('');

  const list = useQuery({
    queryKey: queryKey({ orgId, envId: null }, PICKER_RESOURCE),
    queryFn: ({ signal }) => services.services(signal),
    enabled: allowed,
    retry: retryRead,
  });
  const offered = useMemo(() => pickable(company, list.data ?? []), [company, list.data]);
  // T-390: while the embedded form saves, another service would unmount it mid-save (a new draft, a lost outcome, a second key).
  // Only the form's own save counts (T-454): a save elsewhere in the app does not lock the picker.
  const saving = useIsMutating({ mutationKey: CREATE_CHECK_MUTATION }) > 0;

  if (!allowed) return <ErrorScreen kind="forbidden" />;

  // a service that is no longer offered (deleted, or no longer all in the member's scope) is no longer chosen, and its form goes
  const serviceId = offered.some((s) => s.id === pick) ? pick : '';
  const retry = (): void => { void list.refetch(); };

  let body;
  if (list.data === undefined && list.isError && isForbidden(list.error)) body = <ErrorScreen kind="forbidden" />;
  else if (list.data === undefined && list.isError) body = <ErrorScreen kind="server" onRetry={retry} />;
  else if (list.data === undefined) body = <p role="status" className="chk-quiet">{t('pickLoading')}</p>;
  else if (list.data.length === 0) {
    body = <EmptyState icon={<SquaresFour size={30} />} titleLevel={2} title={t('pickNoServicesTitle')} description={t('pickNoServicesText')} action={<Link to="/services/new">{t('pickNoServicesCta')}</Link>} />;
  } else if (offered.length === 0) body = <p role="note" className="chk-quiet">{t('pickNoneInScope')}</p>;
  else {
    body = (
      <>
        {list.isError && (
          <p className="chk-inline" role="status">
            <span className="chk-warn">{t('pickStale')}</span>
            <Button variant="ghost" onClick={retry}>{t('pickRetry')}</Button>
          </p>
        )}
        <div className="chk-pick">
          <Field label={t('pickLabel')} hint={t('pickHint')} required>
            {(c) => (
              <Select {...c} name="service" value={serviceId} disabled={saving} onChange={(e) => { setPick(e.target.value); }}>
                <option value="" disabled>{t('pickPlaceholder')}</option>
                {offered.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            )}
          </Field>
        </div>
        {serviceId === '' ? (
          <p className="chk-quiet">{t('pickPrompt')}</p>
        ) : (
          // keyed by the service: a form never carries a draft, a test result or an idempotency key over to another service
          <CheckFormView key={serviceId} source={source} serviceId={serviceId} backTo={backTo} embedded {...(now === undefined ? {} : { now })} />
        )}
      </>
    );
  }

  return (
    <div className="chk-page">
      <nav className="chk-crumbs" aria-label={t('title')}>
        <Link to={backTo} className="chk-back">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>{backTo === ALL_CHECKS_PATH ? t('crumbAll') : t('crumbOverview')}</span>
        </Link>
      </nav>
      <div className="chk-head">
        <h1 className="chk-title">{t('heading')}</h1>
      </div>
      {body}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake sources: there is no server. */
function useDemoSources(): { form: CheckFormSource; services: ServicePickSource } | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [sources, setSources] = useState<{ form: CheckFormSource; services: ServicePickSource } | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSources({ form: m.createFakeCheckFormSource(), services: m.createFakeServicePickSource() }); });
  }, [demo]);
  return sources;
}

export default function NewCheckPage() {
  const api = useApi();
  const http = useMemo(() => ({ form: createHttpCheckFormSource(api), services: createHttpServicePickSource(api) }), [api]);
  const demo = useDemoSources();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  if (demoMode && demo === null) return null;
  const sources = demo ?? http;
  return <NewCheckView source={sources.form} services={sources.services} backTo={fromAll(searchStr) ? ALL_CHECKS_PATH : OVERVIEW_PATH} />;
}
