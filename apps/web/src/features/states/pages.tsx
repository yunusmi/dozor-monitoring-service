import { ErrorScreen } from './ErrorScreen';
import { messages } from './messages';

// Pages of X8 that are reachable by address: a deploy-time redirect to /down-for-maintenance, an offline reload, a gateway error page.
// Not /maintenance: that address belongs to X4 (the customer's scheduled maintenance windows, features/maintenance), T-336.
// They live in the bare layout and need no session, so they work exactly when the panel cannot load its data.
// The bare layout has no h1 and the kit's EmptyState starts at h2, so each page carries a visually hidden h1 with the page title.
function Page({ title, children }: { title: 'pageOffline' | 'pageMaintenance' | 'pageServer'; children: React.ReactNode }) {
  const t = messages.useT();
  return (
    <>
      <h1 className="dz-sr-only">{t(title)}</h1>
      {children}
    </>
  );
}

export function OfflinePage() {
  return <Page title="pageOffline"><ErrorScreen kind="offline" headingLevel={2} /></Page>;
}

export function MaintenancePage() {
  return <Page title="pageMaintenance"><ErrorScreen kind="maintenance" headingLevel={2} onRetry={() => { window.location.assign('/'); }} /></Page>;
}

export function ServerErrorPage() {
  return <Page title="pageServer"><ErrorScreen kind="server" headingLevel={2} onRetry={() => { window.location.assign('/'); }} /></Page>;
}
