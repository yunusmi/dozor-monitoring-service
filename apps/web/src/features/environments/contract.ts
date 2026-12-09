// The only file of this feature that imports @dozor/contracts (the environments schemas). Everything else imports from here.
import { toClient } from '@dozor/contracts/common';
import { CopyEnvironmentRequest, CopyPreview, CreateEnvironmentRequest, Environment, EnvironmentSummary, HostPattern } from '@dozor/contracts/environments';
import { EnvKey, Name } from '@dozor/contracts/common';

const CLIENT_ENVIRONMENT = toClient(Environment);
const CLIENT_PREVIEW = toClient(CopyPreview);
const CLIENT_SUMMARY = toClient(EnvironmentSummary);

/** An environment as the tolerant client schema reads it (typed by the contract). */
export type EnvironmentRecord = NonNullable<ReturnType<typeof parseEnvironment>>;
export type CopyPreviewRecord = NonNullable<ReturnType<typeof parsePreview>>;
export type CopyPreviewItemRecord = CopyPreviewRecord['items'][number];

export function parseEnvironment(raw: unknown) {
  const parsed = CLIENT_ENVIRONMENT.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** What lives in an environment (S1), as `GET /environments` serves it on each row (T-350). */
export interface SummaryRecord {
  readonly services: number;
  readonly checks: number;
  readonly openIncidents: number;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** The `summary` of a row, or null when it is missing or any count is not a whole non-negative number ("no data", never zero). */
export function parseSummary(raw: unknown): SummaryRecord | null {
  const parsed = CLIENT_SUMMARY.safeParse(raw);
  if (!parsed.success) return null;
  const services = count(parsed.data.services);
  const checks = count(parsed.data.checks);
  const openIncidents = count(parsed.data.open_incidents);
  return services === null || checks === null || openIncidents === null ? null : { services, checks, openIncidents };
}

export function parsePreview(raw: unknown) {
  const parsed = CLIENT_PREVIEW.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const nameIsValid = (v: string): boolean => Name.safeParse(v).success;
export const keyIsValid = (v: string): boolean => EnvKey.safeParse(v).success;
export const hostPatternIsValid = (v: string): boolean => HostPattern.safeParse(v).success;

export interface CopyFlags {
  readonly checks: boolean;
  readonly rules: boolean;
  readonly secrets: boolean;
  readonly oncall: boolean;
}

/** Body of `POST /environments/{id}/copy` (and of its `?dry_run=true`). */
export interface CopyRequest {
  readonly name: string;
  readonly key: string;
  readonly rewrite: { readonly from: string; readonly to: string };
  readonly copy: CopyFlags;
}

export interface CreateRequest {
  readonly name: string;
  readonly key: string;
}

/** The whole request as the contract wants it; false when the contract would refuse it (the screen shows its own field errors first). */
export const copyRequestIsValid = (r: CopyRequest): boolean => CopyEnvironmentRequest.safeParse(r).success;
export const createRequestIsValid = (r: CreateRequest): boolean => CreateEnvironmentRequest.safeParse(r).success;
