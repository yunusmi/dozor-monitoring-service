import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { KpiCard } from '@dozor/ui/kpi-card';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { UptimeBars } from '@dozor/ui/uptime-bars';
import { Link } from '@tanstack/react-router';
import { useFormat } from '../../../i18n/context';
import { useOpenPalette } from '../../../shell/Shell';
import { DEMO_SERVICES, uptimeDays } from '../../data';
import '../../demo.css';
import { messages } from './feature';

export default function OverviewPage() {
  const t = messages.useT();
  const f = useFormat();
  const openPalette = useOpenPalette();
  const statusLabel = { problem: t('problem'), degraded: t('degraded'), healthy: t('healthy'), unknown: '' } as const;
  return (
    <div className="demo-stack">
      <div className="demo-head">
        <h1>{t('title')}</h1>
        <div className="demo-head-actions">
          <Button variant="ghost" onClick={openPalette}>{t('search')}</Button>
          <Button variant="primary">{t('addCheck')}</Button>
        </div>
      </div>
      <div className="demo-kpis">
        <KpiCard label={t('okLabel')} value="28 / 30" sub={t('okSub')} />
        <KpiCard label={t('openLabel')} value="1" sub={t('openSub')} tone="problem" />
        <KpiCard label={t('sslLabel')} value="2" sub={t('sslSub')} />
        <KpiCard label={t('uptimeLabel')} value={f.number(99.94, { minimumFractionDigits: 2 }) + '%'} sub={t('uptimeSub')} />
      </div>
      <Banner
        tone="problem"
        icon={<StatusDot status="problem" pulse label={t('problem')} />}
        title={t('bannerTitle')}
        action={<Link to="/incidents/INC-142" className="dz-btn dz-btn-secondary">{t('openIncident')}</Link>}
      >
        {t('bannerBody')}
      </Banner>
      <Table caption={t('servicesCaption')}>
        <thead>
          <tr>
            <Th>{t('colService')}</Th>
            <Th className="demo-hide-narrow">{t('colDays')}</Th>
            <Th numeric className="demo-hide-narrow">{t('colP95')}</Th>
            <Th numeric>{t('colUptime')}</Th>
          </tr>
        </thead>
        <tbody>
          {DEMO_SERVICES.map((s) => (
            <tr key={s.id}>
              <Td>
                <span className="demo-service">
                  <StatusDot status={s.status} label={statusLabel[s.status]} />
                  <span className="demo-service-text">
                    <span>{s.name}</span>
                    <span className="demo-where">{s.where}</span>
                  </span>
                </span>
              </Td>
              <Td className="demo-hide-narrow"><span className="demo-bars"><UptimeBars days={uptimeDays(s)} label={t('daysLabel')} size="lg" /></span></Td>
              <Td numeric className="demo-hide-narrow">{s.p95 === null ? '—' : t('ms', { value: s.p95 })}</Td>
              <Td numeric>{f.number(s.uptime, { minimumFractionDigits: s.uptime === 100 ? 0 : 2 })}%</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
