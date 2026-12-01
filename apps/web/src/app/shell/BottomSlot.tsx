import { BottomActions } from '@dozor/ui/shell';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { appMessages } from '../i18n/app-messages';
import { useShellSlot } from './layout';

/**
 * The sticky bottom slot of the narrow layout (W4): a feature puts its two incident buttons here
 * (`<IncidentActions><Button size="lg">Status</Button><Button size="lg">Resolve</Button></IncidentActions>`).
 * Under 768px they are portalled into the bar pinned to the bottom of the shell; on wider screens they stay where they are rendered.
 */
export function IncidentActions({ children, label }: { children: ReactNode; label?: string }) {
  const { layout, element } = useShellSlot();
  const t = appMessages.useT();
  const name = label ?? t('incidentActions');
  if (layout === 'narrow' && element !== null) return createPortal(<BottomActions label={name}>{children}</BottomActions>, element);
  return <div role="group" aria-label={name} className="app-incident-actions">{children}</div>;
}
