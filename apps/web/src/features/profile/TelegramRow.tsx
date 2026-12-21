import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { TelegramLogo } from '@phosphor-icons/react/dist/ssr/TelegramLogo';
import { useEffect, useRef, useState } from 'react';
import { isAbort, isApiError, useFormat } from '../../app/public';
import { messages, type MessageKey } from './messages';
import { telegramDeadline, type ProfileSource } from './source';

interface Shown {
  readonly url: string;
  readonly expiresAt: number;
}

/**
 * X1 «Как со мной связаться», the Telegram row (T-302 link flow, T-392). The link is a bearer credential until used: it lives only in this
 * component's state (not the query cache, not storage, not the URL, never shown as text) and is dropped when it expires, when the person
 * hides it, on a new request and when the row unmounts. The server checks it again (signed, single use, newest only).
 */
export function TelegramRow({ source, clock = Date.now }: { source: ProfileSource; clock?: () => number }) {
  const t = messages.useT();
  const format = useFormat();
  const [shown, setShown] = useState<Shown | null>(null);
  const [expired, setExpired] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => { controller.current?.abort(); }, []);

  useEffect(() => {
    if (shown === null) return;
    const wait = Math.max(0, shown.expiresAt - clock());
    const timer = setTimeout(() => { setShown(null); setExpired(true); }, wait);
    return () => { clearTimeout(timer); };
  }, [shown, clock]);

  const request = async (): Promise<void> => {
    if (busy) return;
    controller.current?.abort();
    const mine = new AbortController();
    controller.current = mine;
    setBusy(true);
    setFailure(null);
    setExpired(false);
    setShown(null);
    try {
      const link = await source.createTelegramLink(mine.signal);
      if (!mine.signal.aborted) setShown({ url: link.url, expiresAt: telegramDeadline(link, clock()) });
    } catch (error) {
      if (!isAbort(error) && !mine.signal.aborted) {
        setFailure(isApiError(error, 'unavailable') ? 'tgUnavailable' : isApiError(error, 'forbidden') ? 'tgForbidden' : 'tgFailed');
      }
    } finally {
      if (!mine.signal.aborted) setBusy(false);
    }
  };

  return (
    <div className="profile-contact-block">
      <div className="profile-contact">
        <TelegramLogo size={19} aria-hidden="true" />
        <span className="profile-contact-text"><span>{t('tgName')}</span><span className="profile-meta">{t('tgText')}</span></span>
        {shown === null
          ? <Button variant="secondary" loading={busy} onClick={() => { void request(); }}>{t('tgConnect')}</Button>
          : <Button variant="ghost" onClick={() => { setShown(null); }}>{t('tgHide')}</Button>}
      </div>
      {shown !== null && (
        <div className="profile-row">
          <ButtonLink variant="primary" href={shown.url} target="_blank" rel="noopener noreferrer">{t('tgOpen')}</ButtonLink>
          <p className="profile-meta">{t('tgValidUntil', { time: format.time(shown.expiresAt) })}</p>
        </div>
      )}
      {expired && <p role="status" className="profile-meta">{t('tgExpired')}</p>}
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
    </div>
  );
}
