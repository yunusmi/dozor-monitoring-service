import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { ArrowCircleUp } from '@phosphor-icons/react/dist/ssr/ArrowCircleUp';
import { Cpu } from '@phosphor-icons/react/dist/ssr/Cpu';
import { Lock } from '@phosphor-icons/react/dist/ssr/Lock';
import { TelegramLogo } from '@phosphor-icons/react/dist/ssr/TelegramLogo';
import { WifiSlash } from '@phosphor-icons/react/dist/ssr/WifiSlash';
import { useNavigate } from '@tanstack/react-router';
import { useFormat } from '../../app/i18n/context';
import { useSession } from '../../app/services';
import { hasRole } from '../../app/session/types';
import { messages } from './messages';
import { useOnline } from './useOnline';
import './states.css';

export interface OfflineBannerProps {
  /** When the data on screen was last fresh; shown as "data as of 09:32". */
  dataAt?: Date | string | undefined;
  onRetry: () => void;
}

/**
 * X8 (phone mockup, on the web too): shown only while the browser has no network. The text is NOT the mockup's "the acknowledgement
 * will be sent when the network returns": the web app does not queue actions (a press offline fails), so it says the changes are not saved.
 */
export function OfflineBanner({ dataAt, onRetry }: OfflineBannerProps) {
  const t = messages.useT();
  const format = useFormat();
  const online = useOnline();
  if (online) return null;
  return (
    <Banner
      tone="problem"
      icon={<WifiSlash size={20} />}
      announce="polite"
      title={dataAt === undefined ? t('offlineBannerNoTime') : t('offlineBanner', { time: format.time(dataAt) })}
      action={<Button variant="ghost" onClick={onRetry}>{t('errorRetry')}</Button>}
    >
      {t('offlineBannerText')}
    </Banner>
  );
}

export type NoticeBannerProps =
  | { kind: 'agent'; name: string; minutes: number; checks: number; to?: string }
  | { kind: 'channel'; queued: number; minutes: number; to?: string }
  | { kind: 'secret'; name: string; days: number; dependents: string; to?: string }
  | { kind: 'updated'; version: string; text: string; to?: string };

/** Lowest role that may follow the banner's button; below it the banner informs and offers nothing (the server checks again). */
const CTA_ROLE = { agent: 'admin', channel: 'admin', secret: 'admin', updated: 'viewer' } as const;
const DEFAULT_TO = { agent: '/agents', channel: '/settings/notifications', secret: '/settings/secrets', updated: '/changelog' } as const;

/** X8, left column: degradation of what Dozor watches or depends on. A problem (agent, channel) is accented, the rest stays quiet. */
export function NoticeBanner(props: NoticeBannerProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company } = useSession();
  const to = props.to ?? DEFAULT_TO[props.kind];
  const cta = hasRole(company?.role, CTA_ROLE[props.kind])
    ? (label: string) => <Button variant="ghost" onClick={() => { void navigate({ to }); }}>{label}</Button>
    : () => undefined;
  switch (props.kind) {
    case 'agent':
      return (
        <Banner tone="problem" icon={<Cpu size={22} />} title={t('agentTitle', { name: props.name, minutes: props.minutes })} action={cta(t('agentCta'))}>
          {t('agentText', { count: props.checks })}
        </Banner>
      );
    case 'channel':
      return (
        <Banner tone="problem" icon={<TelegramLogo size={22} />} title={t('channelTitle')} action={cta(t('channelCta'))}>
          {t('channelText', { count: props.queued, minutes: props.minutes })}
        </Banner>
      );
    case 'secret':
      return (
        <Banner icon={<Lock size={22} />} title={t('secretTitle', { name: props.name, count: props.days })} action={cta(t('secretCta'))}>
          {t('secretText', { dependents: props.dependents })}
        </Banner>
      );
    case 'updated':
      return (
        <Banner icon={<ArrowCircleUp size={22} />} title={t('updatedTitle', { version: props.version })} action={cta(t('updatedCta'))}>
          {props.text}
        </Banner>
      );
  }
}
