import { DozorMark } from '@dozor/ui/brand';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Lock } from '@phosphor-icons/react/dist/ssr/Lock';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { WifiSlash } from '@phosphor-icons/react/dist/ssr/WifiSlash';
import { Wrench } from '@phosphor-icons/react/dist/ssr/Wrench';
import { useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { messages } from './messages';
import { useOnline } from './useOnline';
import './states.css';

/** X8: the pages of an error of Dozor itself. */
export type ErrorKind = 'notFound' | 'forbidden' | 'noCompany' | 'offline' | 'server' | 'maintenance';

export interface ErrorScreenProps {
  kind: ErrorKind;
  /** notFound: the missing thing; `incident` is the wording of the mockup ("Такого инцидента нет или у вас нет доступа"). */
  entity?: 'page' | 'incident';
  /** Where the way out leads and its label when it is not the overview (incident: "К инцидентам"). */
  backTo?: string;
  /** Retry makes sense for offline and server errors only; without it the default is "go to the overview" / invalidate. */
  onRetry?: () => void;
  headingLevel?: 2 | 3;
}


export function ErrorScreen({ kind, entity = 'page', backTo, onRetry, headingLevel = 2 }: ErrorScreenProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const online = useOnline();
  const [tried, setTried] = useState(false);
  const home = (to: string) => () => { void navigate({ to }); };

  let icon: ReactNode;
  let title: string;
  let text: string;
  let action: ReactNode;
  switch (kind) {
    case 'notFound': {
      const incident = entity === 'incident';
      icon = <span className="states-code">{!incident && <DozorMark size={36} />}404</span>;
      title = t(incident ? 'notFoundIncidentTitle' : 'notFoundPageTitle');
      text = t(incident ? 'notFoundIncidentText' : 'notFoundPageText');
      action = <Button variant="secondary" onClick={home(backTo ?? '/')}>{t(incident ? 'notFoundIncidentCta' : 'errorHome')}</Button>;
      break;
    }
    case 'forbidden':
      icon = <Lock size={30} />;
      title = t('forbiddenTitle');
      text = t('forbiddenText');
      action = <Button variant="secondary" onClick={home(backTo ?? '/')}>{t('errorHome')}</Button>;
      break;
    case 'noCompany':
      // a signed-in account that belongs to no company yet is not "missing a role": it has to create or join one (no way out offered here)
      icon = <Lock size={30} />;
      title = t('noCompanyTitle');
      text = t('noCompanyText');
      action = undefined;
      break;
    case 'offline':
      icon = <WifiSlash size={30} />;
      title = t('offlineTitle');
      text = t('offlineText');
      // a retry while the browser still sees no network does nothing but say so; the same line announces the return of the link
      action = (
        <>
          <Button
            variant="secondary"
            onClick={() => {
              setTried(true);
              if (online) (onRetry ?? home(backTo ?? '/'))();
            }}
          >
            {t('errorRetry')}
          </Button>
          <p role="status" className="states-hint dz-text-muted">{online ? t('backOnline') : tried ? t('stillOffline') : ''}</p>
        </>
      );
      break;
    case 'server':
      icon = <Warning size={30} />;
      title = t('serverTitle');
      text = t('serverText');
      action = <Button variant="secondary" onClick={onRetry ?? home(backTo ?? '/')}>{t('errorRetry')}</Button>;
      break;
    case 'maintenance':
      icon = <Wrench size={30} />;
      title = t('maintenanceTitle');
      text = t('maintenanceText');
      // maintenance ends by itself; "try again" asks whether it has
      action = onRetry === undefined ? undefined : <Button variant="secondary" onClick={onRetry}>{t('errorRetry')}</Button>;
      break;
  }
  return <EmptyState className={kind === 'notFound' ? 'states-empty states-404' : 'states-empty'} icon={icon} titleLevel={headingLevel} title={title} description={text} action={action} />;
}
