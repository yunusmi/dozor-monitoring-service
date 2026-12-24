import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { Megaphone } from '@phosphor-icons/react/dist/ssr/Megaphone';
import { Plugs } from '@phosphor-icons/react/dist/ssr/Plugs';
import { Scroll } from '@phosphor-icons/react/dist/ssr/Scroll';
import type { ReactNode } from 'react';
import { EmptyState } from '@dozor/ui/empty-state';
import { useI18n } from '../i18n/I18n';

/**
 * A part of the panel the operator API does not serve yet (T-198 has no route for it). It asks the server nothing and invents no data;
 * it is quiet (grey): nothing is wrong, the part is simply not built.
 */
export function NotAvailable({ text, compact = false, icon }: { text: string; compact?: boolean; icon?: ReactNode }) {
  const { t } = useI18n();
  if (compact) return <p className="adm-muted">{text}</p>;
  return <EmptyState icon={icon ?? <Plugs size={28} />} title={t('notAvailable.title')} description={text} />;
}

export type PendingSection = 'regions' | 'announcements' | 'audit';

const ICON: Readonly<Record<PendingSection, ReactNode>> = {
  regions: <Globe size={28} />,
  announcements: <Megaphone size={28} />,
  audit: <Scroll size={28} />,
};

/** A whole section without routes: its title and the "not available yet" state. */
export function NotAvailablePage({ section }: { section: PendingSection }) {
  const { t } = useI18n();
  return (
    <>
      <div className="adm-head">
        <h1 className="adm-title">{t(`nav.${section}`)}</h1>
      </div>
      <NotAvailable icon={ICON[section]} text={t(`notAvailable.${section}`)} />
    </>
  );
}
