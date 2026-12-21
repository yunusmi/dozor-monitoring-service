import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { ArrowCircleUp } from '@phosphor-icons/react/dist/ssr/ArrowCircleUp';
import { BellSimpleSlash } from '@phosphor-icons/react/dist/ssr/BellSimpleSlash';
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
  /** `minutes` offline; `checks` behind it, null when the API does not say (GET /agents has no count per agent). */
  | { kind: 'agent'; name: string; minutes: number; checks: number | null; to?: string }
  /**
   * A Telegram channel whose chat refuses messages (GET /telegram/problems): its `name`, the `problem` kind (an unknown one gets a
   * general text), the alerts `queued` for it and the `minutes` until the oldest of them is dropped (null: none waits, or not known).
   * `channelId` identifies it in a list (never shown).
   */
  | { kind: 'channel'; channelId?: string; name: string; problem: string; queued: number; minutes: number | null; to?: string }
  /** `days` left (0 or less: expired); `checks` that use it (`used_by` of GET /secrets). */
  | { kind: 'secret'; name: string; days: number; checks: number; to?: string }
  /** No company channel would deliver an alert (BUSINESS_LOGIC 13): `total` channels exist, none enabled (0: none at all). */
  | { kind: 'nochannel'; total: number; to?: string }
  | { kind: 'updated'; version: string; text: string; to?: string };

type T = ReturnType<typeof messages.useT>;

/** "не на связи 14 мин" up to an hour, then hours, then days: a long outage is not read as thousands of minutes. */
function agentTitle(t: T, name: string, minutes: number): string {
  const m = Math.max(0, Math.floor(minutes));
  if (m < 60) return t('agentTitle', { name, minutes: m });
  if (m < 24 * 60) return t('agentTitleHours', { name, hours: Math.floor(m / 60) });
  return t('agentTitleDays', { name, count: Math.floor(m / (24 * 60)) });
}

/** Why the chat refuses, by the problem kind the worker's Telegram sender records (CHAT_PROBLEM_KINDS of the API). */
function channelProblem(t: T, problem: string): string {
  switch (problem) {
    case 'bot_removed': return t('channelBotRemoved');
    case 'no_rights': return t('channelNoRights');
    case 'chat_not_found': return t('channelChatNotFound');
    case 'topic_not_found': return t('channelTopicNotFound');
    case 'chat_migrated': return t('channelChatMigrated');
    case 'bot_token_invalid': return t('channelTokenInvalid');
    default: return t('channelProblemOther');
  }
}

/** What happens to the alerts of the channel: none queued, queued without a known expiry, due to be dropped now, or in N minutes. */
function channelQueue(t: T, queued: number, minutes: number | null): string {
  const count = Number.isFinite(queued) ? Math.max(0, Math.floor(queued)) : 0;
  if (count === 0) return t('channelQueueEmpty');
  if (minutes === null || !Number.isFinite(minutes)) return t('channelQueuedNoTime', { count });
  const m = Math.floor(minutes);
  return m < 1 ? t('channelQueuedNow', { count }) : t('channelQueued', { count, minutes: m });
}

/** Lowest role that may follow the banner's button; below it the banner informs and offers nothing (the server checks again). */
export const NOTICE_CTA_ROLES = { agent: 'admin', channel: 'admin', secret: 'admin', nochannel: 'admin', updated: 'viewer' } as const;
/** Where the button of a banner leads. `updated` is not wired (no version endpoint) and `/changelog` is no route of the panel yet. */
export const NOTICE_TARGETS = { agent: '/agents', channel: '/settings/notifications', secret: '/settings/secrets', nochannel: '/settings/notifications', updated: '/changelog' } as const;

/** X8, left column: degradation of what Dozor watches or depends on. A problem (agent, channel) is accented, the rest stays quiet. */
export function NoticeBanner(props: NoticeBannerProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company } = useSession();
  const to = props.to ?? NOTICE_TARGETS[props.kind];
  const cta = hasRole(company?.role, NOTICE_CTA_ROLES[props.kind])
    ? (label: string) => <Button variant="ghost" onClick={() => { void navigate({ to }); }}>{label}</Button>
    : () => undefined;
  switch (props.kind) {
    case 'agent':
      return (
        <Banner tone="problem" icon={<Cpu size={22} />} title={agentTitle(t, props.name, props.minutes)} action={cta(t('agentCta'))}>
          {props.checks === null ? t('agentTextNoCount') : t('agentText', { count: props.checks })}
        </Banner>
      );
    case 'channel':
      return (
        <Banner tone="problem" icon={<TelegramLogo size={22} />} title={t('channelTitle', { name: props.name })} action={cta(t('channelCta'))}>
          {`${channelProblem(t, props.problem)} ${channelQueue(t, props.queued, props.minutes)}`}
        </Banner>
      );
    case 'nochannel':
      // a problem: an alert of an incident goes nowhere (accent); with no channel at all the X7 texts, else the channels are only off
      return (
        <Banner tone="problem" icon={<BellSimpleSlash size={22} />} title={props.total === 0 ? t('emptyChannelsTitle') : t('noChannelsOffTitle')} action={cta(t('emptyChannelsCta'))}>
          {props.total === 0 ? t('emptyChannelsText') : t('noChannelsOffText')}
        </Banner>
      );
    case 'secret':
      return (
        <Banner icon={<Lock size={22} />} title={props.days <= 0 ? t('secretExpiredTitle', { name: props.name }) : t('secretTitle', { name: props.name, count: props.days })} action={cta(t('secretCta'))}>
          {props.checks > 0 ? t('secretText', { count: props.checks }) : t('secretTextUnused')}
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
