// What a source parser finds in an export and what it plans to create. Parsers are pure: they read the export and decide the mapping;
// whether a planned object may really be created (contract, plan limits, Q-06, names taken) is decided by engine.ts with the rules
// of the services and checks modules, in the transaction of the request.
import type { SERVICE_TYPES } from '@dozor/contracts/common';
import { MAX_NAME_CHARS } from './limits.ts';

/** An object of the export: a monitor, an alert rule, a panel, a target, a service, a schedule, a policy... */
export interface SourceObject {
  readonly kind: string;
  readonly name: string;
}

export interface Skip extends SourceObject {
  readonly reason: string;
}

/** A check to create, as the body of POST /services/{id}/checks before its contract parsed it. */
export interface PlannedCheck {
  readonly from: readonly SourceObject[];
  readonly body: Readonly<Record<string, unknown>>;
}

/** A service to create with its address in the target environment and its checks. */
export interface PlannedService {
  readonly from: readonly SourceObject[];
  readonly name: string;
  readonly type: (typeof SERVICE_TYPES)[number];
  /** The address in the target environment (`base_url` of service_envs); null: an environment row without an address. */
  readonly baseUrl: string | null;
  readonly checks: readonly PlannedCheck[];
}

/** A layer of an on-call schedule; members are e-mail addresses of the source, matched to members of the company when applied. */
export interface PlannedLayer {
  readonly rotationDays: number;
  readonly memberEmails: readonly string[];
}

export interface PlannedSchedule {
  readonly from: SourceObject;
  /** The id of the source, so that a policy of the same export can name the schedule. */
  readonly sourceId: string;
  readonly name: string;
  readonly timezone: string;
  readonly anchorDate: string;
  readonly handoffDow: number;
  readonly handoffTime: string;
  readonly layer: PlannedLayer;
}

export type PlannedTarget = { readonly type: 'schedule'; readonly sourceId: string } | { readonly type: 'user'; readonly email: string };

export interface PlannedPolicy {
  readonly from: SourceObject;
  readonly name: string;
  readonly repeatTimes: number;
  readonly steps: readonly { readonly delayMin: number; readonly targets: readonly PlannedTarget[] }[];
  /** Names of services of the same export the policy is bound to. */
  readonly serviceNames: readonly string[];
}

export interface Discovery {
  readonly found: readonly SourceObject[];
  readonly services: readonly PlannedService[];
  readonly schedules: readonly PlannedSchedule[];
  readonly policies: readonly PlannedPolicy[];
  /** Found objects nothing is made of, with the reason. */
  readonly skipped: readonly Skip[];
}

export const emptyDiscovery = (): Discovery => ({ found: [], services: [], schedules: [], policies: [], skipped: [] });

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * A name of the export as the preview shows it and a service takes it: no control characters or broken surrogates, spaces collapsed,
 * at most MAX_NAME_CHARS code points; `fallback` when nothing is left.
 */
export function cleanName(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const text = value
    .slice(0, MAX_NAME_CHARS * 4)
    .replace(LONE_SURROGATE, '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = [...text].slice(0, MAX_NAME_CHARS).join('').trim();
  return clipped === '' ? fallback : clipped;
}

/**
 * Where imported checks run from. PRODUCT PARAMETER (listed in the report): the two cloud locations the onboarding uses for its first
 * checks (web onboarding: `run_from: ['fra', 'hel']`), confirmed by one (`min_locations: 1`, the contract default since T-423: v1 has
 * one probe location (owner answer Q-20), and a check needing 2 failing cloud locations would never confirm a failure; T-428).
 */
export const IMPORT_RUN_FROM: readonly string[] = Object.freeze(['fra', 'hel']);
export const IMPORT_MIN_LOCATIONS = 1;

/** The interval bounds of the checks contract. */
const MIN_INTERVAL_S = 30;
const MAX_INTERVAL_S = 86_400;
const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_INTERVAL_S = 60;
export const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * The interval of the source in seconds as a Dozor interval. PRODUCT PARAMETER: an interval below 30 s (Uptime Kuma allows 20 s)
 * becomes 30 s, above a day a day; a missing or unreadable one is DEFAULT_INTERVAL_S.
 */
export function intervalOf(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return DEFAULT_INTERVAL_S;
  return Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, Math.round(seconds)));
}

/** A time-out of the source in seconds, never above the interval (Q-36 as the checks module applies it) nor 600 s. */
export function timeoutOf(seconds: number | undefined, intervalS: number): number {
  const wanted = seconds === undefined || !Number.isFinite(seconds) || seconds <= 0 ? DEFAULT_TIMEOUT_MS : Math.round(seconds * 1000);
  return Math.max(1, Math.min(wanted, intervalS * 1000, MAX_TIMEOUT_MS));
}

/** The body of a cloud check of an import. */
export function cloudCheck(kind: string, config: Readonly<Record<string, unknown>>, intervalS: number, timeoutMs: number): Readonly<Record<string, unknown>> {
  return { kind, config, interval_s: intervalS, timeout_ms: timeoutMs, run_from: [...IMPORT_RUN_FROM], min_locations: IMPORT_MIN_LOCATIONS };
}

/** `scheme://host[:port]` and the path with its query of an http(s) URL without credentials, or null. */
export function splitHttpUrl(text: string): { readonly origin: string; readonly host: string; readonly path: string } | null {
  if (text.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.hostname === '') return null;
  return { origin: `${url.protocol}//${url.host}`, host: url.hostname, path: `${url.pathname === '' ? '/' : url.pathname}${url.search}` };
}
