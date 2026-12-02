import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './sparkline.css';

export interface SparklineProps {
  values: readonly number[];
  /** Accessible description ("p95, последние 30 мин: от 80 до 640 мс"). */
  label: string;
  variant?: 'line' | 'bars';
  /** problem draws the line in accent; the default is quiet grey. */
  tone?: 'neutral' | 'problem';
  /** bars only: how many of the last bars are drawn in accent (the mockup highlights a run, e.g. the last 7). Default 0. */
  hot?: number;
  width?: number;
  height?: number;
  className?: string;
}

function size(v: number, fallback: number): number {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * Inline SVG, no dependencies. A non-finite value (NaN, Infinity) is a gap: the slot stays, the line breaks, no bar is drawn, so the
 * time axis is never shifted. Bars start at zero (values are expected to be >= 0); the line is scaled between its min and max.
 */
export function Sparkline({ values, label, variant = 'line', tone = 'neutral', hot = 0, width = 120, height = 32, className }: SparklineProps) {
  const w = size(width, 120);
  const h = size(height, 32);
  const n = values.length;
  const valid = values.filter((v) => Number.isFinite(v));
  // loops, not Math.min(...valid): a spread of a very long array overflows the call stack
  let min = valid.length > 0 ? Infinity : 0;
  let max = valid.length > 0 ? -Infinity : 0;
  for (const v of valid) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const hotCount = Number.isInteger(hot) && hot > 0 ? hot : 0;

  let shape: ReactNode = null;
  if (variant === 'line') {
    const pad = 2;
    const span = max - min;
    const x = (i: number): number => (n <= 1 ? w / 2 : (i / (n - 1)) * w);
    const y = (v: number): number => (span === 0 ? h / 2 : h - pad - ((v - min) / span) * (h - 2 * pad));
    const runs: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    values.forEach((v, i) => {
      if (Number.isFinite(v)) {
        current.push([x(i), y(v)]);
      } else if (current.length > 0) {
        runs.push(current);
        current = [];
      }
    });
    if (current.length > 0) runs.push(current);
    const lines = runs.filter((r) => r.length > 1);
    const dots = runs.filter((r) => r.length === 1);
    shape = (
      <>
        {lines.length > 0 && (
          <path d={lines.map((r) => r.map(([px, py], k) => `${k === 0 ? 'M' : 'L'}${px.toFixed(2)},${py.toFixed(2)}`).join(' ')).join(' ')} />
        )}
        {dots.map(([p], k) => (p ? <circle key={k} cx={p[0]} cy={p[1]} r={2} /> : null))}
      </>
    );
  } else {
    const base = Math.min(0, min);
    const range = Math.max(0, max) - base;
    const slot = n > 0 ? w / n : w;
    const bw = Math.max(1, slot - 1);
    shape = values.map((v, i) => {
      if (!Number.isFinite(v)) return null;
      const bh = range === 0 ? 1 : Math.max(1, ((v - base) / range) * h);
      return <rect key={i} x={i * slot} y={h - bh} width={bw} height={bh} className={i >= n - hotCount ? 'dz-spark-hot' : undefined} />;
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
