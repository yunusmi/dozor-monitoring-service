import { BottomActions } from '@dozor/ui/shell';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { appMessages } from '../i18n/app-messages';
import { useShellSlot } from './layout';

/**
 * The incident actions of a page (`<IncidentActions><Button>Status</Button><Button>Resolve</Button></IncidentActions>`).
 * Under 768px (W4) they are portalled into the sticky bar at the bottom of the shell. On wider screens they stay WHERE the page
 * renders them (the mockups put them in the page header), also when the page is shown without a shell. Their local state (an open
 * confirmation) is lost when the window crosses 768px: a smaller evil than moving them to the end of the page.
 */
export function IncidentActions({ children, label }: { children: ReactNode; label?: string }) {
  const { layout, element } = useShellSlot();
  const t = appMessages.useT();
  const name = label ?? t('incidentActions');
  if (layout === 'narrow' && element !== null) return createPortal(<BottomActions label={name}>{children}</BottomActions>, element);
  return <div role="group" aria-label={name} className="app-incident-actions">{children}</div>;
}
