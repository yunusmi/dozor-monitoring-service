// Imports the app foundation by its internal paths, not through app/public (see messages.ts of this feature).
import { useQuery } from '@tanstack/react-query';
import { isRetryable } from '../../app/api/errors';
import { queryKey } from '../../app/api/keys';
import { useSession } from '../../app/services';
import { hasRole } from '../../app/session/types';
import { NoticeBanner } from './Banners';
import { messages } from './messages';
import { agentNotices, secretNotices, type NoticeParams, type NoticeSource } from './notices';
import './states.css';

/** How often the signals are read again while the screen is open (a hidden tab does not poll); the `agent.status` event also refreshes them. */
export const NOTICE_POLL_MS = 60_000;

const retryOnce = (count: number, error: unknown): boolean => count < 1 && isRetryable(error);

/**
 * X8 on the overview: a banner per agent that went offline (the environment in view) and per CA secret that expires soon (only for an
 * administrator: GET /secrets is theirs, and they are the ones who renew it). The banners are an aid next to the screen's own data: a
 * signal that cannot be read shows no banner and no error of its own (the overview stays usable), and the next poll tries again.
 */
export function DozorNotices({ source, now, params }: { source: NoticeSource; now: () => number; params: NoticeParams }) {
  const t = messages.useT();
  const { company, environment } = useSession();
  const scope = { orgId: company?.id ?? '', envId: null };
  const admin = hasRole(company?.role, 'admin');
  const agents = useQuery({ queryKey: queryKey(scope, 'agents', 'notices'), queryFn: ({ signal }) => source.agents(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS });
  const secrets = useQuery({ queryKey: queryKey(scope, 'secrets', 'notices'), queryFn: ({ signal }) => source.secrets(signal), retry: retryOnce, refetchInterval: NOTICE_POLL_MS, enabled: admin });

  const at = now();
  const offline = agents.data === undefined ? { shown: [], more: 0 } : agentNotices(agents.data, environment?.id ?? null, at, params.maxAgents);
  const expiring = admin && secrets.data !== undefined ? secretNotices(secrets.data, at, params.secretWithinDays) : [];
  if (offline.shown.length === 0 && expiring.length === 0) return null;
  return (
    <section className="states-notices" aria-label={t('noticesLabel')}>
      {offline.shown.map((n, i) => <NoticeBanner key={`agent-${String(i)}-${n.name}`} {...n} />)}
      {offline.more > 0 && <p className="states-more dz-text-muted">{t('agentsMore', { count: offline.more })}</p>}
      {expiring.map((n, i) => <NoticeBanner key={`secret-${String(i)}-${n.name}`} {...n} />)}
    </section>
  );
}
