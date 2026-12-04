import { z } from 'zod';
import { NONE, boundedRecord, USER, Url, defineEndpoint, list, text } from '../common/index.ts';

export const IMPORT_SOURCES = ['grafana', 'uptime-kuma', 'prometheus', 'pagerduty'] as const;
export const ImportSource = z.enum(IMPORT_SOURCES);
export const MAX_IMPORT_FILE_LENGTH = 10_000_000;

/** `{url?, token?, file?}`: pull from a running system (url + token) or upload an export (file). The token is write-only. */
export const ImportInput = z
  .strictObject({
    url: Url.optional(),
    token: text(4096, 1).optional(),
    file: text(MAX_IMPORT_FILE_LENGTH, 1).optional(),
  })
  .check(z.refine((i) => (i.url !== undefined) !== (i.file !== undefined), { message: 'send either url or file', path: ['url'] }));

const Found = z.object({ kind: text(50), name: text(300) });
const Mapped = z.object({ kind: text(50), name: text(300), target: text(100) });
const Skipped = z.object({ kind: text(50), name: text(300), reason: text(500) });
export const ImportPreview = z.object({ found: list(Found, 5000), mapped: list(Mapped, 5000), skipped: list(Skipped, 5000) });
/** Result of `/apply`: how many objects of each kind were created. */
export const ImportApplied = z.object({ created: boundedRecord(z.int().min(0).max(1_000_000), 50), skipped: list(Skipped, 5000) });

const Params = z.strictObject({ source: ImportSource });

/** Dry run: what would be imported */
export const importsDryRun = defineEndpoint({ ...NONE, id: 'imports.dryRun', action: 'imports.manage', minRole: 'admin', audited: false, idempotent: false, method: 'POST', path: '/api/v1/imports/{source}', auth: USER, params: Params, body: ImportInput, response: ImportPreview, status: 200, summary: 'Dry run: what would be imported' });

/** Apply the import */
export const importsApply = defineEndpoint({ ...NONE, id: 'imports.apply', action: 'imports.manage', minRole: 'admin', method: 'POST', path: '/api/v1/imports/{source}/apply', auth: USER, params: Params, body: ImportInput, response: ImportApplied, status: 200, summary: 'Apply the import' });

export const endpoints = [importsDryRun, importsApply] as const;
