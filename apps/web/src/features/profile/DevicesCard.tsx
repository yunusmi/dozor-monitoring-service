import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { DeviceMobile } from '@phosphor-icons/react/dist/ssr/DeviceMobile';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { isAbort, isApiError, queryKey, useFormat, useSession } from '../../app/public';
import { mayHaveBeenApplied } from './failures';
import { messages, type MessageKey } from './messages';
import type { ProfileSource, PushDevice } from './source';

const PLATFORM_KEY: Readonly<Record<string, MessageKey>> = { ios: 'devIos', android: 'devAndroid', web: 'devWeb' };

/**
 * X1 «Подключено: …» and the M5 list of phones (T-392): the push devices of the account, each removable after a confirmation. Removing
 * stops pushes to the device at once; the note says what it does not do (the app connects again while it stays signed in).
 */
export function DevicesCard({ source }: { source: ProfileSource }) {
  const t = messages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const { company } = useSession();
  const key = queryKey({ orgId: company?.id ?? '', envId: null }, 'profile', 'devices');
  const devices = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.loadDevices(signal),
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [done, setDone] = useState(false);

  const label = (d: PushDevice): string => t(PLATFORM_KEY[d.platform] ?? 'devOther');

  const remove = async (id: string): Promise<void> => {
    if (busy !== null) return;
    setBusy(id);
    setFailure(null);
    setDone(false);
    try {
      await source.removeDevice(id);
      client.setQueryData<readonly PushDevice[]>(key, (list) => list?.filter((d) => d.id !== id));
      if (mounted.current) { setDone(true); setAsking(null); }
    } catch (error) {
      if (!isAbort(error) && mounted.current) setFailure(mayHaveBeenApplied(error) ? 'devRemoveMaybe' : 'devRemoveFailed');
    } finally {
      // the stored list decides in every case (also another tab, or a phone that registered meanwhile)
      void client.invalidateQueries({ queryKey: key });
      if (mounted.current) setBusy(null);
    }
  };

  let body;
  if (devices.isPending) body = <p role="status" className="profile-meta">{t('devLoading')}</p>;
  else if (devices.isError) body = <p className="profile-meta">{t('devError')} <Button variant="ghost" onClick={() => { void devices.refetch(); }}>{t('devRetry')}</Button></p>;
  else if (devices.data.length === 0) body = <p className="profile-meta">{t('devEmpty')}</p>;
  else {
    body = (
      <ul className="profile-devices" aria-labelledby="profile-devices-h">
        {devices.data.map((d) => (
          <li key={d.id} className="profile-device">
            <div className="profile-contact">
              {d.platform === 'web' ? <Globe size={19} aria-hidden="true" /> : <DeviceMobile size={19} aria-hidden="true" />}
              <span className="profile-contact-text">
                <span>{label(d)}</span>
                <span className="profile-meta">
                  {t(d.criticalAllowed ? 'devCritical' : 'devNoCritical')}
                  {d.lastSeenAt === null ? '' : ` · ${t('devSeen', { when: format.relative(d.lastSeenAt) })}`}
                </span>
              </span>
              {asking !== d.id && (
                <Button variant="ghost" aria-label={t('devRemoveLabel', { device: label(d) })} disabled={busy !== null} onClick={() => { setAsking(d.id); setFailure(null); setDone(false); }}>
                  {t('devRemove')}
                </Button>
              )}
            </div>
            {asking === d.id && (
              <div className="profile-row" role="group" aria-label={t('devRemoveLabel', { device: label(d) })}>
                <span className="profile-meta">{t('devConfirm')}</span>
                <Button variant="primary" loading={busy === d.id} onClick={() => { void remove(d.id); }}>{t('devConfirmYes')}</Button>
                <Button variant="ghost" disabled={busy === d.id} onClick={() => { setAsking(null); }}>{t('devConfirmNo')}</Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="profile-card" aria-labelledby="profile-devices-h">
      <h2 id="profile-devices-h" className="profile-kicker">{t('devKicker')}</h2>
      {body}
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
      <p role="status" className="dz-sr-only">{done ? t('devRemoved') : ''}</p>
      {done && <p className="profile-meta" aria-hidden="true">{t('devRemoved')}</p>}
      <p className="profile-meta">{t('devNote')} <Link to="/settings/sessions">{t('sessionsLink')}</Link></p>
    </section>
  );
}
