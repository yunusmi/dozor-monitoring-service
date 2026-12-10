import type { useApi } from '../../app/public';
import { ImportApplied, ImportPreview, toClient, type ImportSource } from './contract';

/**
 * API of Q3 = `packages/contracts/src/imports` (API.md): POST /imports/{source} (dry run) and POST /imports/{source}/apply (IRA).
 *  - A request is an uploaded export (`file`, the text) OR a running system (`url` + `token`), never both.
 *  - The token goes only into the body of the one request; this module keeps nothing. The caller clears it afterwards.
 *  - The apply sends the export again (the server reads it again, nothing of a preview is trusted); the Idempotency-Key belongs to the user action.
 *  - Reasons of skips are English texts of the server, shown as they come.
 */
export type ImportSourceId = ImportSource;

export type ImportRequest =
  | { readonly source: ImportSourceId; readonly kind: 'file'; readonly file: string }
  | { readonly source: ImportSourceId; readonly kind: 'url'; readonly url: string; readonly token: string | null };

export interface FoundRow { readonly kind: string; readonly name: string }
export interface MappedRow { readonly kind: string; readonly name: string; readonly target: string }
export interface SkippedRow { readonly kind: string; readonly name: string; readonly reason: string }

export interface ImportPreviewData {
  readonly found: readonly FoundRow[];
  readonly mapped: readonly MappedRow[];
  readonly skipped: readonly SkippedRow[];
}

export interface ImportResultData {
  /** Count of created objects per kind (server kinds). */
  readonly created: readonly (readonly [string, number])[];
  readonly skipped: readonly SkippedRow[];
}

export interface ImportsSource {
  dryRun(request: ImportRequest, signal?: AbortSignal): Promise<ImportPreviewData>;
  /** The Idempotency-Key is kept by the caller across retries of the same apply. */
  apply(request: ImportRequest, idempotencyKey: string, signal?: AbortSignal): Promise<ImportResultData>;
}

type Api = ReturnType<typeof useApi>;

const CLIENT_PREVIEW = toClient(ImportPreview);
const CLIENT_APPLIED = toClient(ImportApplied);

export function parsePreview(raw: unknown): ImportPreviewData {
  const parsed = CLIENT_PREVIEW.safeParse(raw);
  if (!parsed.success) throw new TypeError('imports: unreadable preview');
  const p = parsed.data;
  return {
    found: p.found.map((r) => ({ kind: r.kind, name: r.name })),
    mapped: p.mapped.map((r) => ({ kind: r.kind, name: r.name, target: r.target })),
    skipped: p.skipped.map((r) => ({ kind: r.kind, name: r.name, reason: r.reason })),
  };
}

/** A count of created objects: a whole number from 0. The client schema keeps only "a number", so this is checked here. */
const isCount = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function parseResult(raw: unknown): ImportResultData {
  const parsed = CLIENT_APPLIED.safeParse(raw);
  if (!parsed.success) throw new TypeError('imports: unreadable result');
  const counts = Object.entries(parsed.data.created);
  // a negative or fractional count is an unreadable answer, never silently dropped (the apply may have run: errMaybe, key kept)
  if (!counts.every(([, n]) => isCount(n))) throw new TypeError('imports: unreadable result');
  return {
    created: counts.filter(([, n]) => n > 0),
    skipped: parsed.data.skipped.map((r) => ({ kind: r.kind, name: r.name, reason: r.reason })),
  };
}

/** The body of a request: a file, or a url with its token (omitted when there is none). Exposed for the tests. */
export function toBody(request: ImportRequest): Record<string, string> {
  if (request.kind === 'file') return { file: request.file };
  return request.token === null ? { url: request.url } : { url: request.url, token: request.token };
}

export function createHttpImportsSource(api: Api): ImportsSource {
  const path = (r: ImportRequest, apply: boolean): string => `/imports/${encodeURIComponent(r.source)}${apply ? '/apply' : ''}`;
  return {
    // a dry run changes nothing and is not idempotent on the server: a fresh key per call only satisfies the client
    dryRun: (request, signal) => api.request({ method: 'POST', idempotencyKey: api.newIdempotencyKey(), path: path(request, false), body: toBody(request), signal, parse: parsePreview }),
    apply: (request, idempotencyKey, signal) => api.request({ method: 'POST', idempotencyKey, path: path(request, true), body: toBody(request), signal, parse: parseResult }),
  };
}
