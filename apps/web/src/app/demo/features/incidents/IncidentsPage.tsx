import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Link } from '@tanstack/react-router';
import '../../demo.css';
import { messages } from './feature';

export default function IncidentsPage() {
  const t = messages.useT();
  return (
    <div className="demo-stack">
      <div className="demo-head">
        <h1>{t('title')}</h1>
      </div>
      <Table caption={t('listCaption')}>
        <thead>
          <tr>
            <Th>{t('colId')}</Th>
            <Th>{t('colTitle')}</Th>
            <Th className="demo-hide-narrow">{t('colStatus')}</Th>
            <Th numeric>{t('colAge')}</Th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <Td>
              <span className="demo-service">
                <StatusDot status="problem" pulse label={t('critical')} />
                <Link to="/incidents/INC-142">INC-142</Link>
              </span>
            </Td>
            <Td>{t('heading')}</Td>
            <Td className="demo-hide-narrow"><Tag variant="accent">{t('confirmed')}</Tag></Td>
            <Td numeric>{t('age')}</Td>
          </tr>
        </tbody>
      </Table>
    </div>
  );
}
