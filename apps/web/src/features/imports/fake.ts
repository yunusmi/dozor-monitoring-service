import { ApiError } from '../../app/public';
import type { ImportPreviewData, ImportRequest, ImportResultData, ImportsSource } from './source';

export interface FakeImports extends ImportsSource {
  /** What the source received, in order (tests check what left the client). */
  readonly dryRuns: ImportRequest[];
  readonly applies: { readonly request: ImportRequest; readonly key: string }[];
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the named action ("dryRun", "apply"); null = work. */
  fail?: (action: 'dryRun' | 'apply') => Error | null;
  preview?: ImportPreviewData;
  result?: ImportResultData;
}

/** Demo data of the Q3 mockup (Grafana alert rules; the last one stays in Grafana). */
export const SAMPLE_PREVIEW: ImportPreviewData = {
  found: [
    { kind: 'service', name: 'acme-web' },
    { kind: 'http', name: 'Service Down' },
    { kind: 'ssl', name: 'SSL < 7 days' },
    { kind: 'monitor', name: 'Бизнес: бронирования/час' },
  ],
  mapped: [
    { kind: 'service', name: 'acme-web', target: 'service' },
    { kind: 'http', name: 'Service Down', target: 'HTTP-проверки' },
    { kind: 'ssl', name: 'SSL < 7 days', target: 'SSL-проверки' },
  ],
  skipped: [{ kind: 'monitor', name: 'Бизнес: бронирования/час', reason: 'custom PromQL stays in the source' }],
};

export const SAMPLE_RESULT: ImportResultData = {
  created: [['service', 1], ['http', 1], ['ssl', 1]],
  skipped: SAMPLE_PREVIEW.skipped,
};

/** Stand-in for the API (tests, demo mode). An apply with the same key answers the same (the server replays it). */
export function createFakeImportsSource(options: FakeOptions = {}): FakeImports {
  const dryRuns: ImportRequest[] = [];
  const applies: { request: ImportRequest; key: string }[] = [];
  const replay = new Map<string, ImportResultData>();
  const enter = async (action: 'dryRun' | 'apply', signal?: AbortSignal): Promise<void> => {
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    if (signal?.aborted === true) throw new ApiError({ code: 'unknown_code', status: 0, message: 'aborted' });
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    dryRuns,
    applies,
    async dryRun(request, signal) {
      dryRuns.push(request);
      await enter('dryRun', signal);
      return options.preview ?? SAMPLE_PREVIEW;
    },
    async apply(request, key, signal) {
      applies.push({ request, key });
      const earlier = replay.get(key);
      if (earlier !== undefined) return earlier;
      await enter('apply', signal);
      const done = options.result ?? SAMPLE_RESULT;
      replay.set(key, done);
      return done;
    },
  };
}
