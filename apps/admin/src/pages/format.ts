// Small pure helpers of the screens (numbers that are summed or shared out). Unknown inputs stay unknown (null), never 0.
import type { DeliveryCount, RegionLoad } from '../api/types';

export function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Whole percent of each part; null when the whole is 0 (a share of nothing is not 0 %). */
export function percents<K extends string>(parts: readonly { readonly key: K; readonly value: number }[]): { readonly key: K; readonly percent: number }[] | null {
  const total = sum(parts.map((p) => p.value));
  if (!(total > 0)) return null;
  return parts.map((p) => ({ key: p.key, percent: Math.round((p.value / total) * 100) }));
}

/** Deliveries per channel, all statuses together, largest first (the KPI sub-line of the mockup: "push 61% · Telegram 34%"). */
export function deliveriesByChannel(rows: readonly DeliveryCount[]): { readonly key: string; readonly value: number }[] {
  const by = new Map<string, number>();
  for (const row of rows) by.set(row.channel, (by.get(row.channel) ?? 0) + row.deliveries);
  return [...by].map(([key, value]) => ({ key, value })).sort((a, b) => b.value - a.value);
}

export function runsPerMinute(load: readonly RegionLoad[]): number {
  return sum(load.map((l) => l.runsPerMinute));
}

/** Planned runs per minute are fractions; the screen shows one decimal, but a small rate above zero is never rounded down to 0. */
export function roundRate(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 && value > 0 ? Number(value.toPrecision(1)) : rounded;
}
