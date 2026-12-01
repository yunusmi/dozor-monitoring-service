import type { ThresholdLevel, Thresholds } from './thresholds.ts';
import { evaluateThreshold } from './thresholds.ts';

const DAY_MS = 86_400_000;

// Whole days left (rounded down; negative once expired). Arguments are epoch milliseconds.
export function sslDaysLeft(validToMs: number, nowMs: number): number {
  return Math.floor((validToMs - nowMs) / DAY_MS);
}

export interface SslEvaluation {
  readonly daysLeft: number;
  readonly level: ThresholdLevel;
}

export function evaluateSsl(validToMs: number, nowMs: number, thresholds: Thresholds): SslEvaluation {
  const daysLeft = sslDaysLeft(validToMs, nowMs);
  return { daysLeft, level: evaluateThreshold('ssl_days', daysLeft, thresholds) };
}
