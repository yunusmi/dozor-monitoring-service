import type { ReactNode } from 'react';
import { cx } from '../internal/cx';
import './kpi-card.css';

export interface KpiCardProps {
  label: ReactNode;
  value: ReactNode;
  /** Small line under the value ("142 проверки"). */
  sub?: ReactNode;
  /** problem: the value is accent-200 (open incidents). Healthy numbers stay neutral. */
  tone?: 'neutral' | 'problem';
  className?: string;
}

export function KpiCard({ label, value, sub, tone = 'neutral', className }: KpiCardProps) {
  return (
    <div className={cx('dz-kpi',tone === 'problem' && 'dz-kpi-problem', className)}>
      <div className="dz-kpi-label">{label}</div>
      <div className="dz-kpi-value">{value}</div>
      {sub !== undefined && <div className="dz-kpi-sub">{sub}</div>}
    </div>
  );
}
