import type { Issue, Validation } from './types.ts';
import { validationOf } from './types.ts';

export const THRESHOLD_METRICS = ['disk', 'memory', 'cpu', 'ssl_days', 'queue', 'lag', 'p95', 'errors_5xx'] as const;
export type ThresholdMetric = (typeof THRESHOLD_METRICS)[number];

// at_least: bad when value >= threshold; below: bad when value < threshold (SSL days left).
export type ThresholdDirection = 'at_least' | 'below';

export function thresholdDirection(metric: ThresholdMetric): ThresholdDirection {
  return metric === 'ssl_days' ? 'below' : 'at_least';
}

export interface Thresholds {
  readonly warning: number;
  // null: the check has no critical level (open question Q-08 for CPU)
  readonly critical: number | null;
}

export type ThresholdLevel = 'ok' | 'warning' | 'critical' | 'no_data';

function reached(direction: ThresholdDirection, value: number, threshold: number): boolean {
  return direction === 'below' ? value < threshold : value >= threshold;
}

export function evaluateThreshold(metric: ThresholdMetric, value: number, thresholds: Thresholds): ThresholdLevel {
  // a broken threshold must not read as "everything is fine"
  if (!Number.isFinite(value) || !Number.isFinite(thresholds.warning)) return 'no_data';
  if (thresholds.critical !== null && !Number.isFinite(thresholds.critical)) return 'no_data';
  const direction = thresholdDirection(metric);
  if (thresholds.critical !== null && reached(direction, value, thresholds.critical)) return 'critical';
  return reached(direction, value, thresholds.warning) ? 'warning' : 'ok';
}

export interface ThresholdValidationOptions {
  // Q-08: whether a missing critical level is allowed; the caller decides, there is no default.
  readonly criticalOptional: boolean;
}

const PERCENT_METRICS: ReadonlySet<ThresholdMetric> = new Set<ThresholdMetric>(['disk', 'memory', 'cpu']);

export function validateThresholds(
  metric: ThresholdMetric,
  thresholds: Thresholds,
  options: ThresholdValidationOptions,
): Validation {
  const issues: Issue[] = [];
  const max = PERCENT_METRICS.has(metric) ? 100 : null;
  const inRange = (field: 'warning' | 'critical', v: number): boolean => {
    if (!Number.isFinite(v) || v < 0 || (max !== null && v > max)) {
      issues.push({ key: 'checks.thresholds.out_of_range', params: { field, metric, min: 0, max } });
      return false;
    }
    return true;
  };
  const warningOk = inRange('warning', thresholds.warning);
  if (thresholds.critical === null) {
    if (!options.criticalOptional) issues.push({ key: 'checks.thresholds.critical_required', params: { metric } });
  } else {
    const criticalOk = inRange('critical', thresholds.critical);
    if (warningOk && criticalOk) {
      const stricter =
        thresholdDirection(metric) === 'below' ? thresholds.critical < thresholds.warning : thresholds.critical > thresholds.warning;
      if (!stricter) {
        issues.push({
          key: 'checks.thresholds.critical_not_stricter',
          params: { metric, warning: thresholds.warning, critical: thresholds.critical },
        });
      }
    }
  }
  return validationOf(issues);
}
