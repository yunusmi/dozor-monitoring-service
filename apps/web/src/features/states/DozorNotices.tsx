// Imports the app foundation by its internal paths, not through app/public (see messages.ts of this feature).
import { useQuery } from '@tanstack/react-query';
import { isRetryable } from '../../app/api/errors';
import { queryKey } from '../../app/api/keys';
import { useSession } from '../../app/services';
import { hasRole } from '../../app/session/types';
import { NoticeBanner } from './Banners';
import { messages } from './messages';
import { agentNotices, channelNotices, noChannelNotice, secretNotices, type NoticeParams, type NoticeSource } from './notices';
import './states.css';

/** How often the signals are read again while the screen is open (a hidden tab does not poll); the `agent.status` event also refreshes them. */
export const NOTICE_POLL_MS = 60_000;

const retryOnce = (count: number, error: unknown): boolean => count < 1 && isRetryable(error);

/**
 * X8 on the overview: a banner per agent that went offline (the environment in view; members with the whole company in scope), per
 * Telegram channel whose chat refuses messages (members with the whole company in scope: channels are company-wide data like GET
 * /channels, and the notification settings the button leads to need that scope; the button is the administrator's), first of all one
 * when no channel of the company is enabled (BUSINESS_LOGIC 13: «о сбое никто не узнает»; same readers and button), and
 * per CA secret that expires soon (only for an administrator with the whole company in scope: GET /secrets is theirs, and they renew it). The banners are an aid next to the screen's own data: a
 * signal that cannot be read shows no banner and no error of its own (the overview stays usable), and the next poll tries again.
 */
export function DozorNotices({ source, now, params }: { source: NoticeSource; now: () => number; params: NoticeParams }) {
  const t = messages.useT();
  const { company, environment } = useSession();
  const orgId = company?.id ?? '';
  const scope = { orgId, envId: null };
  // GET /agents, GET /secrets and the Telegram problems are company-wide reads not for a limited member (DECISIONS T-144; the agents,
  // secrets and notifications pages gate on the unrestricted scope the same way), and nothing is read without a company
  const mayAgents = orgId !== '' && company?.unrestrictedScope === true;
  const mayChannels = mayAgents;
  const maySecrets = mayAgents && hasRole(company.role, 'admin');
  const agents = useQuery({ queryKey: queryKey(scope, 'agents', 'notices'), queryFn: ({ signal }) => source.agents(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS, enabled: mayAgents });
  const secrets = useQuery({ queryKey: queryKey(scope, 'secrets', 'notices'), queryFn: ({ signal }) => source.secrets(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS, enabled: maySecrets });
  // under the `channels` resource: a change of a channel on the notifications page (which invalidates `channels`) reads it again
  const telegram = useQuery({ queryKey: queryKey(scope, 'channels', 'telegram-problems'), queryFn: ({ signal }) => source.telegram(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS, enabled: mayChannels });
  // BUSINESS_LOGIC 13: no enabled channel = an incident pages no channel (T-375 D10); a change on the notifications page reads it again
  const channels = useQuery({ queryKey: queryKey(scope, 'channels', 'notices'), queryFn: ({ signal }) => source.channels(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS, enabled: mayChannels });

  const at = now();
  const offline = !mayAgents || agents.data === undefined ? { shown: [], more: 0 } : agentNotices(agents.data, environment?.id ?? null, at, params.maxAgents);
  const refusing = !mayChannels || telegram.data === undefined ? { shown: [], more: 0 } : channelNotices(telegram.data, params.maxChannels);
  const expiring = maySecrets && secrets.data !== undefined ? secretNotices(secrets.data, at, params.secretWithinDays) : [];
  const nowhere = mayChannels && channels.data !== undefined ? noChannelNotice(channels.data) : null;
  if (nowhere === null && offline.shown.length === 0 && offline.more === 0 && refusing.shown.length === 0 && refusing.more === 0 && expiring.length === 0) return null;
  return (
    <section className="states-notices" aria-label={t('noticesLabel')}>
      {nowhere !== null && <NoticeBanner {...nowhere} />}
      {offline.shown.map((n, i) => <NoticeBanner key={`agent-${String(i)}-${n.name}`} {...n} />)}
      {offline.more > 0 && <p className="states-more dz-text-muted">{t('agentsMore', { count: offline.more })}</p>}
      {refusing.shown.map((n, i) => <NoticeBanner key={`channel-${n.channelId ?? `${String(i)}-${n.name}`}`} {...n} />)}
      {refusing.more > 0 && <p className="states-more dz-text-muted">{t('channelsMore', { count: refusing.more })}</p>}
      {expiring.map((n, i) => <NoticeBanner key={`secret-${String(i)}-${n.name}`} {...n} />)}
    </section>
  );
}
