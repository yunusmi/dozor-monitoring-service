import { cleanForDisplay } from './text';

// Tolerant readers of the loosely typed parts of an incident (source.ts, items 4 and 5). Strings only come out, cleaned of control
// characters; a field of the wrong type is "missing", never an error.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(data: unknown, ...keys: readonly string[]): string | null {
  if (!isRecord(data)) return null;
  for (const key of keys) {
    const v = data[key];
    if (typeof v === 'string' && v.trim() !== '') return cleanForDisplay(v, 500);
  }
  return null;
}

export function num(data: unknown, ...keys: readonly string[]): number | null {
  if (!isRecord(data)) return null;
  for (const key of keys) {
    const v = data[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

export function strList(data: unknown, key: string, max = 12): string[] {
  if (!isRecord(data)) return [];
  const v = data[key];
  if (!Array.isArray(v)) return [];
  return (v as unknown[]).flatMap((item) => (typeof item === 'string' && item.trim() !== '' ? [cleanForDisplay(item, 200)] : [])).slice(0, max);
}

/** The text of a note: kept whole (line breaks included), cleaned. */
export function noteText(data: unknown): string {
  if (!isRecord(data)) return '';
  const v = data['text'];
  return typeof v === 'string' ? cleanForDisplay(v, 4000) : '';
}

export interface Summary {
  readonly happening: string | null;
  readonly cause: string | null;
  readonly actions: readonly string[];
  readonly sources: readonly string[];
  readonly updatedAt: string | null;
}

/** N2 document (source.ts, item 4). null when there is nothing readable to show. */
export function readSummary(raw: unknown): Summary | null {
  if (!isRecord(raw)) return null;
  const summary: Summary = {
    happening: str(raw, 'happening'),
    cause: str(raw, 'cause'),
    actions: strList(raw, 'actions', 6),
    sources: strList(raw, 'sources', 8),
    updatedAt: (() => {
      const at = str(raw, 'updated_at');
      return at !== null && !Number.isNaN(Date.parse(at)) ? at : null;
    })(),
  };
  const empty = summary.happening === null && summary.cause === null && summary.actions.length === 0;
  return empty ? null : summary;
}

/** The "INC-147" of an incident number. */
export const incidentLabel = (number: number): string => `INC-${String(number)}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The route parameter is an incident id (a UUID in the contract); anything else is "no such incident" without a request. */
export const looksLikeId = (value: string): boolean => UUID.test(value);
