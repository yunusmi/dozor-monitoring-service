import { EmptyState } from '@dozor/ui/empty-state';
import { Hourglass } from '@phosphor-icons/react/dist/ssr/Hourglass';
import { usePageTitle } from '../../../router/title';
import '../../demo.css';
import { messages } from './feature';

export default function SectionPage() {
  const t = messages.useT();
  const title = usePageTitle();
  return (
    <div className="demo-stack">
      <div className="demo-head">
        <h1>{title}</h1>
      </div>
      <EmptyState icon={<Hourglass size={28} />} title={t('soon')} description={t('soonText')} />
    </div>
  );
}
