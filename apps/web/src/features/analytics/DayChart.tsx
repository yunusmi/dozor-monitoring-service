import { Table, Td, Th } from '@dozor/ui/table';
import type { DayBySeverity } from '@dozor/core/slo';
import { useFormat } from '../../app/public';
import { messages } from './messages';

const W = 600;
const H = 150;
const PAD = { left: 26, right: 4, top: 6, bottom: 20 };

/** "Инциденты по дням" of I2: stacked bars, Critical (accent) over Warning (neutral). A 1px surface gap separates the two segments. */
export function DayChart({ days }: { days: readonly DayBySeverity[] }) {
  const t = messages.useT();
  const format = useFormat();
  const totals = days.map((d) => d.critical + d.warning);
  const max = Math.max(1, ...totals);
  const sum = totals.reduce((a, b) => a + b, 0);
  const critical = days.reduce((a, d) => a + d.critical, 0);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const slot = plotW / Math.max(1, days.length);
  const barW = Math.max(1, slot - (days.length > 45 ? 1 : 3));
  const y = (n: number): number => PAD.top + plotH - (n / max) * plotH;
  const dayLabel = (day: string): string => format.date(`${day}T12:00:00Z`, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const summary = t('chartSummary', { days: days.length, total: sum, critical, max });
  const first = days[0];
  const last = days[days.length - 1];
  return (
    <div className="dv-chart">
      <svg className="dv-svg" viewBox={`0 0 ${String(W)} ${String(H)}`} role="img" aria-label={summary} focusable="false">
        {[0, max].map((tick) => (
          <g key={tick}>
            <line className="dv-grid" x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
            <text className="dv-axis" x={PAD.left - 5} y={y(tick) + 4} textAnchor="end">{String(tick)}</text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = PAD.left + i * slot + (slot - barW) / 2;
          const wy = y(d.warning);
          const cy = y(d.warning + d.critical);
          return (
            <g key={d.day}>
              {d.warning > 0 && <rect className="dv-bar-neutral" x={x} y={wy} width={barW} height={y(0) - wy} rx={1.5} />}
              {d.critical > 0 && <rect className="dv-bar-accent" x={x} y={cy} width={barW} height={Math.max(0, wy - cy - (d.warning > 0 ? 1 : 0))} rx={1.5} />}
            </g>
          );
        })}
        {first !== undefined && <text className="dv-axis" x={PAD.left} y={H - 4}>{dayLabel(first.day)}</text>}
        {last !== undefined && <text className="dv-axis" x={W - PAD.right} y={H - 4} textAnchor="end">{dayLabel(last.day)}</text>}
      </svg>
      <details className="dv-details">
        <summary>{t('tableToggle')}</summary>
        <div className="dv-table-wrap an-table-scroll">
          <Table caption={t('tableCaption')}>
            <thead><tr><Th>{t('colDay')}</Th><Th numeric>{t('colCritical')}</Th><Th numeric>{t('colWarning')}</Th></tr></thead>
            <tbody>
              {days.map((d) => (
                <tr key={d.day}><Td>{dayLabel(d.day)}</Td><Td numeric>{d.critical}</Td><Td numeric>{d.warning}</Td></tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
    </div>
  );
}
