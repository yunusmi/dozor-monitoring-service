import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { EmptyState } from '@dozor/ui/empty-state';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Desktop } from '@phosphor-icons/react/dist/ssr/Desktop';
import { DeviceMobile } from '@phosphor-icons/react/dist/ssr/DeviceMobile';
import { Devices } from '@phosphor-icons/react/dist/ssr/Devices';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ErrorScreen, isApiError, queryKey, useActionKey, useFormat, useSessionState, useSessionActions, type QueryScope } from '../../app/public';
import { messages } from './messages';
import type { AuthSessionDevice, AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { clearPendingEmail, mapAuthError } from './validation';
import './auth.css';

function SessionDeviceIcon({ session }: { readonly session: AuthSessionDevice }) {
  const hay = `${session.device ?? ''} ${session.user_agent ?? ''}`.toLowerCase();
  if (hay.includes('iphone') || hay.includes('android') || hay.includes('pixel') || hay.includes('ios')) {
    return <DeviceMobile size={22} className="auth-session-icon" aria-hidden="true" />;
  }
  if (hay.includes('firefox') || hay.includes('safari') || hay.includes('edge')) {
    return <Globe size={22} className="auth-session-icon" aria-hidden="true" />;
  }
  return <Desktop size={22} className="auth-session-icon" aria-hidden="true" />;
}

export function SessionsView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  const format = useFormat();
  const navigate = useNavigate();
  // not useSession(): after a sign-out the state turns signed-out for one render before the route changes, and useSession throws then
  const sessionState = useSessionState();
  const company = sessionState.status === 'authenticated' ? sessionState.company : null;
  const sessionActions = useSessionActions();
  const queryClient = useQueryClient();
  const logoutKey = useActionKey();

  const scope: QueryScope = { orgId: company?.id ?? 'user', envId: null };
  const listKey = queryKey(scope, 'auth', 'sessions');

  const sessionsQuery = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => source.listSessions(signal),
  });

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmOthersOpen, setConfirmOthersOpen] = useState(false);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const formatLastSeen = (iso: string): string => {
    try {
      return format.relative(iso);
    } catch {
      return iso;
    }
  };

  const revokeOne = async (id: string): Promise<void> => {
    if (revokingId !== null) return;
    setRevokingId(id);
    setActionError(null);
    setStatusNote(null);
    try {
      await source.revokeSession(id);
      setStatusNote(t('sessionsRevoked', { count: 1 }));
    } catch (error) {
      setActionError(t(mapAuthError(error, 'general')));
    } finally {
      // also after a failure: the list may have changed on the server (a session already gone), so show what is true now
      await queryClient.invalidateQueries({ queryKey: listKey });
      setRevokingId(null);
    }
  };

  const revokeAllOthers = async (): Promise<void> => {
    const others = (sessionsQuery.data ?? []).filter((s) => !s.current);
    if (others.length === 0 || revokingOthers) return;
    setRevokingOthers(true);
    setActionError(null);
    setStatusNote(null);
    try {
      await Promise.all(others.map((s) => source.revokeSession(s.id)));
      setConfirmOthersOpen(false);
      setStatusNote(t('sessionsRevoked', { count: others.length }));
    } catch (error) {
      setActionError(t(mapAuthError(error, 'general')));
    } finally {
      await queryClient.invalidateQueries({ queryKey: listKey });
      setRevokingOthers(false);
    }
  };

  const signOutCurrent = async (): Promise<void> => {
    if (signingOut) return;
    setSigningOut(true);
    setActionError(null);
    try {
      await source.logout(logoutKey.key());
      logoutKey.settle();
      clearPendingEmail();
      sessionActions.signedOut();
      void navigate({ to: '/login' });
    } catch (error) {
      logoutKey.settle(error);
      if (isApiError(error, 'unauthenticated')) {
        // the session was already gone on the server: that is a sign-out too
        clearPendingEmail();
        sessionActions.signedOut();
        void navigate({ to: '/login' });
        return;
      }
      setActionError(t(mapAuthError(error, 'general')));
    } finally {
      setSigningOut(false);
    }
  };

  if (sessionsQuery.isPending) {
    return (
      <div className="auth-page">
        <h1 className="auth-page-title">{t('sessionsHeading')}</h1>
        <div className="auth-actions" role="status">
          <CircleNotch size={18} className="auth-icon-accent" aria-hidden="true" />
          <span>{t('sessionsLoading')}</span>
        </div>
      </div>
    );
  }

  if (sessionsQuery.isError) {
    const kind = sessionsQuery.error instanceof Error && sessionsQuery.error.name === 'NetworkError' ? 'offline' : 'server';
    return <ErrorScreen kind={kind} onRetry={() => { void sessionsQuery.refetch(); }} />;
  }

  const sessions = sessionsQuery.data;
  const otherSessions = sessions.filter((s) => !s.current);

  return (
    <div className="auth-page">
      <div className="auth-page-header">
        <h1 className="auth-page-title">{t('sessionsHeading')}</h1>
        <div className="auth-actions">
          <Link to="/settings/security" className="auth-link">{t('securityTitle')}</Link>
          <Button
            type="button"
            variant="ghost"
            disabled={otherSessions.length === 0 || revokingOthers}
            onClick={() => { setConfirmOthersOpen(true); }}
          >
            {t('signOutOthersBtn')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            loading={signingOut}
            onClick={() => { void signOutCurrent(); }}
          >
            {t('signOutCurrentBtn')}
          </Button>
        </div>
      </div>

      {actionError !== null && (
        <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={actionError} />
      )}
      {statusNote !== null && (
        <Banner tone="notice" announce="polite" title={statusNote} />
      )}

      {sessions.length === 0 ? (
        <EmptyState
          icon={<Devices size={30} />}
          title={t('sessionsEmptyTitle')}
          description={t('sessionsEmptyText')}
        />
      ) : (
        <div className="auth-session-list" role="list">
          {sessions.map((s) => {
            const label = s.device ?? s.user_agent ?? t('unknownDevice');
            const metaParts = [s.ip, s.current ? t('thisDevice') : formatLastSeen(s.last_seen_at)].filter(
              (p): p is string => p !== null && p !== '',
            );
            return (
              <div key={s.id} role="listitem" className="auth-session-row">
                <SessionDeviceIcon session={s} />
                <div className="auth-session-info">
                  <span className="auth-session-name">{label}</span>
                  <span className="auth-session-meta">{metaParts.join(' · ')}</span>
                </div>
                <div className="auth-session-action">
                  {s.current ? (
                    <span className="auth-session-now">{t('sessionNow')}</span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      loading={revokingId === s.id}
                      disabled={revokingOthers}
                      onClick={() => { void revokeOne(s.id); }}
                    >
                      {t('endSessionBtn')}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog
        open={confirmOthersOpen}
        onClose={() => { if (!revokingOthers) setConfirmOthersOpen(false); }}
        role="alertdialog"
        title={t('signOutOthersConfirmTitle')}
        actions={
          <>
            <Button type="button" variant="ghost" disabled={revokingOthers} onClick={() => { setConfirmOthersOpen(false); }}>
              {t('cancelBtn')}
            </Button>
            <Button type="button" variant="primary" loading={revokingOthers} onClick={() => { void revokeAllOthers(); }}>
              {t('confirmBtn')}
            </Button>
          </>
        }
      >
        <DialogText>{t('signOutOthersConfirmText')}</DialogText>
      </Dialog>
    </div>
  );
}

export default function SessionsPage() {
  const source = useAuthSource();
  return source === null ? null : <SessionsView source={source} />;
}
