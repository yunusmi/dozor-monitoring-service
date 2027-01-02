import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { BellRinging } from '@phosphor-icons/react/dist/ssr/BellRinging';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { isAbort, isApiError } from '../../api/errors';
import { queryKey } from '../../api/keys';
import { useSession } from '../../services';
import { createBrowserDesktopApi, parsePrefs, readRawPrefs, subscribePrefs, writePrefs, type DesktopApi } from '../desktop';
import { cardMessages } from './messages';
import type { CardSource } from './source';

const ASK_PREFIX = 'dozor.desktop-ask.';

/** "Не нужно" of this person in this browser (nothing secret). Unreadable storage counts as "not answered". */
export function readAskAnswered(userId: string): boolean {
  try {
    return localStorage.getItem(`${ASK_PREFIX}${userId}`) === 'no';
  } catch {
    return false;
  }
}

function rememberNo(userId: string): void {
  try {
    localStorage.setItem(`${ASK_PREFIX}${userId}`, 'no');
  } catch {
    // storage blocked: the answer lasts until the page is closed (the state below)
  }
}

const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/**
 * T-559 (MESSAGES.md "Панель"): the one-time offer of browser notifications to the person on shift today. Only while the browser has
 * not been asked (permission `default`) and the switch of the profile is off. The browser prompt opens only on "Включить"; a refusal
 * there is remembered by the browser, "Не нужно" here. `/me/shift` is read only while the offer could be shown.
 */
export function NotifyPrompt({ source, desktop }: { source: CardSource; desktop?: DesktopApi }) {
  const t = cardMessages.useT();
  const { snapshot, company } = useSession();
  const userId = snapshot.user.id;
  const orgId = company?.id ?? '';
  const browser = useMemo(() => desktop ?? createBrowserDesktopApi(), [desktop]);
  const raw = useSyncExternalStore(subscribePrefs, () => readRawPrefs(userId), () => null);
  const enabled = parsePrefs(raw, Date.now()).enabled;
  const [answered, setAnswered] = useState(() => readAskAnswered(userId));
  const [permission, setPermission] = useState(() => browser.permission());
  const [asking, setAsking] = useState(false);
  const eligible = orgId !== '' && !answered && !enabled && permission === 'default';
  const shift = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'oncall', 'me-shift'),
    queryFn: ({ signal }) => source.shift(signal),
    enabled: eligible,
    retry: retryOnce,
  });
  if (!eligible || shift.data?.onShift !== true) return null;

  const turnOn = async (): Promise<void> => {
    setAsking(true);
    try {
      const answer = await browser.request();
      if (answer === 'granted') writePrefs(userId, { enabled: true, snoozedUntil: null });
      setPermission(answer);
    } finally {
      setAsking(false);
    }
  };
  const no = (): void => {
    rememberNo(userId);
    setAnswered(true);
  };
  return (
    <Banner
      className="app-notify-ask"
      icon={<BellRinging size={22} />}
      title={t('askText')}
      action={<span className="app-notify-ask-actions">
        <Button variant="secondary" loading={asking} onClick={() => { void turnOn(); }}>{t('askOn')}</Button>
        <Button variant="ghost" onClick={no}>{t('askNo')}</Button>
      </span>}
    />
  );
}
