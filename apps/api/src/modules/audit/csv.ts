// RFC 4180 CSV of the audit log. Every field is quoted; a field that a spreadsheet would run as a formula (= + - @, tab, CR at the
// start) gets a leading apostrophe (OWASP "CSV injection"): the log holds names and ids that users typed. A UTF-8 byte order mark
// first, so that Excel reads the Cyrillic names right.

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvField(value: string | null | undefined): string {
  const text = value ?? '';
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function csvLine(fields: readonly (string | null | undefined)[]): string {
  return `${fields.map(csvField).join(',')}\r\n`;
}

export const BOM = '﻿';

export const AUDIT_CSV_COLUMNS = ['at', 'actor_type', 'actor_id', 'actor_name', 'source', 'action', 'object_type', 'object_id', 'env_id', 'diff'] as const;

export interface AuditCsvRow {
  readonly at: string;
  readonly actorType: string;
  readonly actorId: string | null;
  /** The name of a current member; empty for a token, the system and a person who is no longer a member. */
  readonly actorName: string | null;
  readonly source: string;
  readonly action: string;
  readonly objectType: string;
  readonly objectId: string | null;
  readonly envId: string | null;
  readonly diff: unknown;
}

export function auditCsvLine(row: AuditCsvRow): string {
  return csvLine([
    row.at,
    row.actorType,
    row.actorId,
    row.actorName,
    row.source,
    row.action,
    row.objectType,
    row.objectId,
    row.envId,
    row.diff === null || row.diff === undefined ? '' : JSON.stringify(row.diff),
  ]);
}
