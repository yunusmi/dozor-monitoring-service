import { BottomActions } from '@dozor/ui/shell';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { appMessages } from '../i18n/app-messages';
import { useShellSlot } from './layout';

/**
 * The sticky bottom slot of the narrow layout (W4): a feature puts its two incident buttons here
 * (`<IncidentActions><Button size="lg">Status</Button><Button size="lg">Resolve</Button></IncidentActions>`).
 * They are portalled into the slot at the bottom of the page column: a sticky bar under 768px, a plain row on wider screens.
 */
export function IncidentActions({ children, label }: { children: ReactNode; label?: string }) {
  const { layout, element } = useShellSlot();
  const t = appMessages.useT();
  const name = label ?? t('incidentActions');
  // The slot exists in every layout, so the same element stays mounted when the window is resized: the actions keep their state
  // (an open confirmation). Only the look changes: sticky bar under 768px, a plain row above.
  if (element === null) return null;
  return createPortal(
    <BottomActions label={name} {...(layout === 'narrow' ? {} : { className: 'app-incident-actions' })}>{children}</BottomActions>,
    element,
  );
}
