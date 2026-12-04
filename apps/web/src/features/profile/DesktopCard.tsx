import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Toggle } from '@dozor/ui/toggle';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { isAbort, queryKey, readPrefs, SNOOZE_CHOICES_MIN, useFormat, useSession, writePrefs, type DesktopApi, type DesktopPermission, type DesktopPrefs } from '../../app/public';
import { messages } from './messages';
import type { ProfileSource } from './source';

const SHIFT_REFRESH_MS = 60_000;

/**
 * M13 desktop notifications. The browser prompt is opened ONLY by a click on the switch (never on load); "denied" is explained and the
 * switch stays off. Notifications are sent only during the person's shift (see shouldNotify); a snooze mutes only the non-critical ones.
 * The incident alerts themselves are raised by the shell (app/shell/DesktopAlerts.tsx) from the same stored choice.
 */
export function DesktopCard({ source, desktop, userId, clock = Date.now }: { source: ProfileSource; desktop: DesktopApi; userId: string; clock?: () => number }) {
  const t = messages.useT();
  const format = useFormat();
  const { company } = useSession();
  const [prefs, setPrefsState] = useState<DesktopPrefs>(() => readPrefs(userId, clock()));
  const [permission, setPermission] = useState<DesktopPermission>(() => desktop.permission());
  const [asking, setAsking] = useState(false);

  const listening = prefs.enabled && permission === 'granted';
  const shift = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'profile', 'shift'),
    queryFn: ({ signal }) => source.loadShift(signal),
    enabled: listening,
    refetchInterval: SHIFT_REFRESH_MS,
    retry: (count, error) => !isAbort(error) && count < 1,
  });

  const setPrefs = (next: DesktopPrefs): void => { setPrefsState(next); writePrefs(userId, next); };

  const toggle = async (on: boolean): Promise<void> => {
    if (!on) { setPrefs({ ...prefs, enabled: false }); return; }
    let current = desktop.permission();
    if (current === 'default') {
      setAsking(true);
      try { current = await desktop.request(); } finally { setAsking(false); }
    }
    setPermission(current);
    setPrefs({ ...prefs, enabled: current === 'granted' });
  };

  const now = clock();
  const snoozed = prefs.snoozedUntil !== null && prefs.snoozedUntil > now;
  const blocked = permission === 'denied' || permission === 'unsupported';
  const enabled = prefs.enabled && permission === 'granted';

  let shiftLine;
  if (!listening || shift.isPending) shiftLine = null;
  else if (shift.isError) shiftLine = (
    <p className="profile-meta">{t('deskShiftUnknown')} <Button variant="ghost" onClick={() => { void shift.refetch(); }}>{t('deskShiftRetry')}</Button></p>
  );
  else if (shift.data?.onShift ?? false) {
    const until = shift.data?.until ?? null;
    shiftLine = <p className="profile-meta">{t('deskShiftOn', { until: until === null ? '' : t('deskShiftUntil', { time: format.time(until) }) })}</p>;
  }
  else shiftLine = <p className="profile-meta">{t('deskShiftOff')}</p>;

  return (
    <section className="profile-card" aria-labelledby="profile-desk-h">
      <h2 id="profile-desk-h" className="profile-kicker">{t('deskKicker')}</h2>
      <p className="profile-text">{t('deskText')}</p>
      <Toggle checked={enabled} disabled={blocked || asking} label={t('deskToggle')} onChange={(next) => { void toggle(next); }} />
      {asking && <p role="status" className="profile-meta">{t('deskAsking')}</p>}
      {permission === 'denied' && <Banner title={t('deskDenied')} />}
      {permission === 'unsupported' && <Banner title={t('deskUnsupported')} />}
      {shiftLine}
      {enabled && (
        <>
          <div className="profile-row">
            <Button variant="secondary" onClick={() => { desktop.show(t('deskTestTitle'), t('deskTestBody')); }}>{t('deskTest')}</Button>
          </div>
          <div className="profile-snooze" role="group" aria-labelledby="profile-snooze-h">
            <h3 id="profile-snooze-h" className="profile-kicker">{t('deskSnoozeKicker')}</h3>
            <p className="profile-meta">{t('deskSnoozeText')}</p>
            <div className="profile-row">
              {SNOOZE_CHOICES_MIN.map((minutes) => (
                <Button key={minutes} variant="secondary" onClick={() => { setPrefs({ ...prefs, snoozedUntil: clock() + minutes * 60_000 }); }}>{t('deskSnoozeFor', { count: minutes / 60 })}</Button>
              ))}
            </div>
            {snoozed && prefs.snoozedUntil !== null && (
              <p className="profile-meta">{t('deskSnoozeActive', { time: format.time(prefs.snoozedUntil) })} <Button variant="ghost" onClick={() => { setPrefs({ ...prefs, snoozedUntil: null }); }}>{t('deskSnoozeCancel')}</Button></p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
