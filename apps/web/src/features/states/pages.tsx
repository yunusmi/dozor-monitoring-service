import { ErrorScreen } from './ErrorScreen';

// Pages of X8 that are reachable by address: a deploy-time redirect to /maintenance, an offline reload, a gateway error page.
// They live in the bare layout and need no session, so they work exactly when the panel cannot load its data.
export function OfflinePage() {
  return <ErrorScreen kind="offline" headingLevel={2} />;
}

export function MaintenancePage() {
  return <ErrorScreen kind="maintenance" headingLevel={2} onRetry={() => { window.location.assign('/'); }} />;
}

export function ServerErrorPage() {
  return <ErrorScreen kind="server" headingLevel={2} onRetry={() => { window.location.assign('/'); }} />;
}
