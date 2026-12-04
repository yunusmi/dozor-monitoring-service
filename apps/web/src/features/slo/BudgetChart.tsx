import { Table, Td, Th } from '@dozor/ui/table';
import type { BurnDownPoint } from '@dozor/core/slo';
import { useFormat } from '../../app/public';
import { sampleRows } from './model';
import { messages } from './messages';

const W = 600;
const H = 200;
const PAD = { left: 38, right: 8, top: 8, bottom: 22 };
/** The table has the points of the chart (a long window is thinned to this many, first and last kept) and scrolls. */
const TABLE_ROWS = 400;

type Ok = Extract<BurnDownPoint, { status: 'ok' }>;

/**
 * N1, "Остаток бюджета ошибок": one line of the budget left (0..100%) over the window and a dashed straight line of even spending.
 * A stretch with no data is a gap, never a full budget. The text alternative is the summary of the figure and a table of the same
 * points under it. Colours are the tokens of the theme, so it reads in both; one series, so the legend names the two lines.
 */
export function BudgetChart({ problem, points, windowStartMs, windowMs, windowDays }: { problem: boolean; points: readonly BurnDownPoint[]; windowStartMs: number; windowMs: number; windowDays: number }) {
  const t = messages.useT();
  const format = useFormat();
  const x = (ms: number): number => PAD.left + ((ms - windowStartMs) / windowMs) * (W - PAD.left - PAD.right);
  const y = (share: number): number => PAD.top + (1 - Math.min(1, Math.max(0, share))) * (H - PAD.top - PAD.bottom);
  const ok = points.filter((p): p is Ok => p.status === 'ok');

  if (ok.length === 0) return <p className="dv-quiet">{t('chartNoData')}</p>;

  // breaks in the line where a point has no data
  let d = '';
  let pen = false;
  for (const p of points) {
    if (p.status !== 'ok') { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${x(p.atMs).toFixed(1)} ${y(p.leftShare).toFixed(1)}`;
    pen = true;
  }
  const first = ok[0] as Ok;
  const last = ok[ok.length - 1] as Ok;
  const pct = (share: number): string => format.number(Math.round(share * 100));
  const summary = t('chartSummary', { days: windowDays, from: pct(first.leftShare), to: pct(last.leftShare) });
  const ticks = [0, 0.5, 1];
  const day = (ms: number): string => format.date(ms, { day: 'numeric', month: 'short' });

  return (
    <div className="dv-chart">
      <svg className="dv-svg" viewBox={`0 0 ${String(W)} ${String(H)}`} role="img" aria-label={summary} focusable="false">
        {ticks.map((tick) => (
          <g key={tick}>
            <line className="dv-grid" x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
            <text className="dv-axis" x={PAD.left - 6} y={y(tick) + 4} textAnchor="end">{`${String(tick * 100)}%`}</text>
          </g>
        ))}
        <line className="dv-line-ideal" x1={x(windowStartMs)} y1={y(1)} x2={x(windowStartMs + windowMs)} y2={y(0)} />
        <path className={problem ? 'dv-line-accent' : 'dv-line-neutral'} d={d} />
        <circle cx={x(last.atMs)} cy={y(last.leftShare)} r={4} fill={problem ? 'var(--color-accent)' : 'var(--color-neutral-300)'} stroke="var(--color-surface)" strokeWidth={2} />
        <text className="dv-axis" x={PAD.left} y={H - 4}>{day(windowStartMs)}</text>
        <text className="dv-axis" x={W - PAD.right} y={H - 4} textAnchor="end">{day(windowStartMs + windowMs)}</text>
      </svg>
      <details className="dv-details">
        <summary>{t('tableToggle')}</summary>
        <div className="dv-table-wrap dv-table-scroll">
          <Table caption={t('tableCaption')}>
            <thead>
              <tr><Th>{t('colWhen')}</Th><Th>{t('colLeft')}</Th><Th>{t('colIdeal')}</Th><Th>{t('colUsed')}</Th></tr>
            </thead>
            <tbody>
              {sampleRows(points, TABLE_ROWS).map((p) => (
                <tr key={p.atMs}>
                  <Td className="dv-num">{format.dateTime(p.atMs)}</Td>
                  {p.status === 'ok' ? (
                    <>
                      <Td className="dv-num">{pct(p.leftShare)}</Td>
                      <Td className="dv-num">{pct(1 - (p.atMs - windowStartMs) / windowMs)}</Td>
                      <Td className="dv-num">{format.number(Math.round(p.usedMs / 60_000))}</Td>
                    </>
                  ) : (
                    <Td colSpan={3} className="dv-quiet">{t('gap')}</Td>
                  )}
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
    </div>
  );
}
