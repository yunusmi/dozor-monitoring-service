import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { QrCode, type QrModules } from '@dozor/ui/qr-code';
import { create } from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { isAbort, isApiError, useFormat } from '../../app/public';
import { messages, type MessageKey } from './messages';
import { pairingDeadline, type ProfileSource } from './source';

interface Shown {
  /** Only the encoded modules are kept: the payload text itself is dropped as soon as it is encoded. */
  readonly modules: QrModules;
  readonly expiresAt: number;
}

/**
 * X1 "Подключить телефон". The code lives only in this component's state: not in the query cache, not in storage, not in the URL.
 * It is dropped when it expires, when the person hides it, on a new request and when the card unmounts.
 */
export function PairingCard({ source, clock = Date.now }: { source: ProfileSource; clock?: () => number }) {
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
      const pairing = await source.createPairing(mine.signal);
      if (!mine.signal.aborted) {
        const expiresAt = pairingDeadline(pairing, clock());
        if (expiresAt <= clock()) setExpired(true);
        else setShown({ modules: create(pairing.payload, { errorCorrectionLevel: 'M' }).modules, expiresAt });
      }
    } catch (error) {
      if (!isAbort(error) && !mine.signal.aborted) setFailure(isApiError(error, 'forbidden') ? 'pairForbidden' : 'pairFailed');
    } finally {
      if (!mine.signal.aborted) setBusy(false);
    }
  };

  const hide = (): void => { setShown(null); setExpired(false); };

  return (
    <section className="profile-card" aria-labelledby="profile-pair-h">
      <h2 id="profile-pair-h" className="profile-kicker">{t('pairKicker')}</h2>
      {shown !== null && (
        <div className="profile-qr-box">
          <QrCode modules={shown.modules} label={t('pairQrLabel')} size={192} />
        </div>
      )}
      <p className="profile-text">{t('pairText')}</p>
      {shown !== null && <p className="profile-meta">{t('pairValidUntil', { time: format.time(shown.expiresAt) })}</p>}
      {expired && <p role="status" className="profile-meta">{t('pairExpired')}</p>}
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
      <div className="profile-row">
        <Button variant={shown === null ? 'primary' : 'secondary'} loading={busy} onClick={() => { void request(); }}>{shown === null ? t('pairShow') : t('pairRefresh')}</Button>
        {shown !== null && <Button variant="ghost" onClick={hide}>{t('pairHide')}</Button>}
      </div>
    </section>
  );
}
