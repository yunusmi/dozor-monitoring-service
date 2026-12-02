import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './sparkline.css';

export interface SparklineProps {
  values: readonly number[];
  /** Accessible description ("p95, последние 30 мин: от 80 до 640 мс"). */
  label: string;
  variant?: 'line' | 'bars';
  /** problem draws in accent; the default is quiet grey. */
  tone?: 'neutral' | 'problem';
  width?: number;
  height?: number;
  className?: string;
}

function pos(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Inline SVG, no dependencies. Non-finite values (NaN, Infinity) are dropped, so bad input never draws garbage. */
export function Sparkline({ values, label, variant = 'line', tone = 'neutral', width = 120, height = 32, className }: SparklineProps) {
  const w = pos(width) || 120;
  const h = pos(height) || 32;
  const data = values.filter((v) => Number.isFinite(v));
  const min = data.length > 0 ? Math.min(...data) : 0;
  const max = data.length > 0 ? Math.max(...data) : 0;
  const span = max - min;
  const pad = 2;
  const y = (v: number): number => (span === 0 ? h / 2 : h - pad - ((v - min) / span) * (h - 2 * pad));
  const x = (i: number): number => (data.length <= 1 ? w / 2 : (i / (data.length - 1)) * w);

  let shape: ReactNode = null;
  if (data.length === 1) {
    shape = <circle cx={x(0)} cy={y(data[0] ?? 0)} r={2} />;
  } else if (data.length > 1 && variant === 'line') {
    shape = <polyline points={data.map((v, i) => `${x(i).toFixed(2)},${y(v).toFixed(2)}`).join(' ')} />;
  } else if (data.length > 1) {
    const bw = Math.max(1, w / data.length - 1);
    shape = data.map((v, i) => {
      const top = span === 0 ? h / 2 : y(v);
      return <rect key={i} x={(i / data.length) * w} y={top} width={bw} height={Math.max(1, h - top)} className={i === data.length - 1 && tone === 'problem' ? 'dz-spark-hot' : undefined} />;
    });
  }

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      className={cx('dz-spark', tone === 'problem' && 'dz-spark-problem', className)}
    >
      {shape}
    </svg>
  );
}
