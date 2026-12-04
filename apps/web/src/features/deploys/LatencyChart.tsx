import { Table, Td, Th } from '@dozor/ui/table';
import { useFormat } from '../../app/public';
import { messages } from './messages';
import type { DeployRow, MetricPoint } from './source';

const W = 600;
const H = 200;
const PAD = { left: 40, right: 6, top: 14, bottom: 22 };
/** The limit of the mockup ("порог 2 с"): a p95 above it is drawn in the accent. One place to change until alert rules carry it. */
export const P95_LIMIT_MS = 2000;
/** At most this many version labels on the chart (marks are all drawn); a label needs this much room (viewBox units) after the previous one. */
const MAX_LABELS = 6;
const LABEL_GAP = 56;
const LABEL_CHARS = 10;
/** A bar is never wider than this (viewBox units): a chart with a single point must not be one slab. */
export const MAX_BAR_W = 24;
/** The newest point may be a little ahead of the clock of the browser (clock skew): it is kept within this much. */
export const SKEW_MS = 60_000;

/** The points that belong to the chart: finite, inside the period, ONE per instant (the later one wins), in time order. */
export function chartPoints(points: readonly MetricPoint[], fromMs: number, toMs: number): MetricPoint[] {
  const byTime = new Map<number, MetricPoint>();
  for (const p of points) if (Number.isFinite(p.atMs) && p.atMs >= fromMs && p.atMs <= toMs + SKEW_MS) byTime.set(p.atMs, p);
  return [...byTime.values()].sort((a, b) => a.atMs - b.atMs);
}
const short = (v: string): string => (v.length > LABEL_CHARS ? `${v.slice(0, LABEL_CHARS - 1)}…` : v);

export function msText(t: ReturnType<typeof messages.useT>, ms: number | null, fmt: (n: number) => string): string {
  if (ms === null) return t('noValue');
  return ms >= 1000 ? t('sec', { n: fmt(Math.round(ms / 100) / 10) }) : t('ms', { n: fmt(Math.round(ms)) });
}

/**
 * K3 "Задержка p50 / p95 / p99": percentiles are nested (p50 <= p95 <= p99), so they are drawn as overlapping bars from the baseline, p99 the
 * lightest. p95 above the limit is the only accent. Deploys of the period are vertical marks. The text alternative is the summary of the
 * figure and the table of the same points.
 */
export function LatencyChart({ points: given, deploys, fromMs, toMs }: { points: readonly MetricPoint[]; deploys: readonly DeployRow[]; fromMs: number; toMs: number }) {
  const t = messages.useT();
  const format = useFormat();
  const points = chartPoints(given, fromMs, toMs);
  if (points.length === 0) return <p className="dv-quiet">{t('chartEmpty')}</p>;
  const max = Math.max(...points.map((p) => p.p99), P95_LIMIT_MS);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  // bars and deploy marks share ONE scale: the time. A bar is as wide as the step of the points (the smallest gap), less a hairline.
  let step = toMs - fromMs;
  for (let i = 1; i < points.length; i++) step = Math.min(step, (points[i] as MetricPoint).atMs - (points[i - 1] as MetricPoint).atMs);
  const barW = Math.min(MAX_BAR_W, Math.max(1, (step / (toMs - fromMs)) * plotW - (points.length > 60 ? 1 : 2)));
  const y = (ms: number): number => PAD.top + plotH - (ms / max) * plotH;
  const x = (ms: number): number => PAD.left + (Math.min(toMs, Math.max(fromMs, ms)) - fromMs) / (toMs - fromMs) * plotW;
  const fmt = (n: number): string => format.number(n, { maximumFractionDigits: 1 });
  const p95s = points.map((p) => p.p95);
  const inRange = deploys.filter((d) => d.atMs >= fromMs && d.atMs <= toMs).sort((a, b) => a.atMs - b.atMs);
  // by position in the list: two deploys may carry the same id in a bad answer, each is still one mark
  const labelled = new Set<number>();
  let lastLabelX = -Infinity;
  inRange.forEach((d, i) => {
    if (labelled.size < MAX_LABELS && x(d.atMs) - lastLabelX >= LABEL_GAP) { labelled.add(i); lastLabelX = x(d.atMs); }
  });
  const over = points.filter((p) => p.p95 > P95_LIMIT_MS).length;
  const last = points[points.length - 1] as MetricPoint;
  const summary = t('chartSummary', { min: msText(t, Math.min(...p95s), fmt), max: msText(t, Math.max(...p95s), fmt), last: msText(t, last.p95, fmt), limit: msText(t, P95_LIMIT_MS, fmt), over, deploys: inRange.length });
  const axis = (ms: number): string => format.dateTime(ms);
  return (
    <div className="dv-chart">
      <svg className="dv-svg" viewBox={`0 0 ${String(W)} ${String(H)}`} role="img" aria-label={summary} focusable="false">
        {[0, P95_LIMIT_MS, max].filter((v, i, a) => a.indexOf(v) === i).map((tick) => (
          <g key={tick}>
            <line className={tick === P95_LIMIT_MS ? 'dv-line-ideal' : 'dv-grid'} x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} />
            <text className="dv-axis" x={PAD.left - 5} y={y(tick) + 4} textAnchor="end">{msText(t, tick, fmt)}</text>
          </g>
        ))}
        {points.map((p) => {
          // a point at `atMs` closes its step: the bar ends at its time
          const bx = Math.min(W - PAD.right - barW, Math.max(PAD.left, x(p.atMs) - barW));
          return (
            <g key={p.atMs}>
              <rect className="dv-bar-soft" x={bx} y={y(p.p99)} width={barW} height={y(0) - y(p.p99)} rx={1} />
              <rect className={p.p95 > P95_LIMIT_MS ? 'dv-bar-accent' : 'dv-bar-neutral'} x={bx} y={y(p.p95)} width={barW} height={y(0) - y(p.p95)} rx={1} />
              <rect className="dv-bar-mid" x={bx} y={y(p.p50)} width={barW} height={y(0) - y(p.p50)} rx={1} />
            </g>
          );
        })}
        {inRange.map((d, i) => (
          <g key={`${d.id}-${String(i)}`}>
            <line className="dv-mark" x1={x(d.atMs)} x2={x(d.atMs)} y1={PAD.top - 4} y2={y(0)} />
            {labelled.has(i) && <text className="dv-axis" x={Math.min(x(d.atMs) + 3, W - 60)} y={PAD.top - 4}>{short(d.version)}</text>}
          </g>
        ))}
        <text className="dv-axis" x={PAD.left} y={H - 4}>{axis(fromMs)}</text>
        <text className="dv-axis" x={W - PAD.right} y={H - 4} textAnchor="end">{axis(toMs)}</text>
      </svg>
      <details className="dv-details">
        <summary>{t('tableToggle')}</summary>
        <div className="dv-table-wrap dv-table-scroll">
          <Table caption={t('tableCaption')}>
            <thead><tr><Th>{t('colTime')}</Th><Th numeric>{t('legendP50')}</Th><Th numeric>{t('legendP95')}</Th><Th numeric>{t('legendP99')}</Th><Th numeric>{t('colRps')}</Th><Th numeric>{t('colErr')}</Th></tr></thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.atMs}>
                  <Td>{format.dateTime(p.atMs)}</Td>
                  <Td numeric>{msText(t, p.p50, fmt)}</Td>
                  <Td numeric className={p.p95 > P95_LIMIT_MS ? 'dv-problem' : undefined}>{msText(t, p.p95, fmt)}</Td>
                  <Td numeric>{msText(t, p.p99, fmt)}</Td>
                  <Td numeric>{fmt(p.rps)}</Td>
                  <Td numeric>{fmt(p.errPct)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      </details>
    </div>
  );
}
