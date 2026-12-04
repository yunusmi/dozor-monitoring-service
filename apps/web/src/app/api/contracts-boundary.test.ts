import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The boundary of app/api/contracts.ts: it is the only web file that imports @dozor/contracts (the tests of app/api may too, to
// compare with it). A feature gets contract schemas, rules and toClient through app/public, which re-exports them from there.

const SRC = fileURLToPath(new URL('../..', import.meta.url));

/** The adapter itself. */
const ADAPTER = 'app/api/contracts.ts';
/** Tests of app/api compare the adapter with the package. */
const ADAPTER_TESTS = /^app\/api\/[^/]+\.test\.tsx?$/;

// To migrate: files that imported @dozor/contracts directly before the boundary was enforced (T-114). Each moves its imports to
// app/public (re-exported from app/api/contracts.ts) and leaves this list. A file that no longer imports the package fails the
// test below until it is removed here, so the list only shrinks. Never add to it: a new file gets what it needs through app/public.
const TO_MIGRATE: readonly string[] = [
  'features/agents/source.ts',
  'features/alerting/contract.ts',
  'features/audit/source.ts',
  'features/checks/contract.ts',
  'features/company/source.ts',
  'features/deploys/http.test.ts',
  'features/deploys/source.ts',
  'features/environments/contract.ts',
  'features/graph/source.ts',
  'features/heartbeat/source.ts',
  'features/incidents/contract.ts',
  'features/maintenance/http.test.ts',
  'features/maintenance/source.ts',
  'features/oncall/source.ts',
  'features/overview/source.ts',
  'features/postmortem/markdown.tsx',
  'features/postmortem/source.ts',
  'features/profile/source.ts',
  'features/services/contract.ts',
  'features/slo/http.test.ts',
  'features/slo/source.ts',
  'features/status/Dialogs.tsx',
  'features/status/Editor.tsx',
  'features/status/draft.ts',
  'features/status/source.ts',
  'features/team/rules.test.ts',
  'features/team/rules.ts',
  'features/team/source.ts',
];

/** A specifier of the contracts package: the package name, a sub-path of it, or a relative path into packages/contracts. */
function isContractsSpecifier(specifier: string): boolean {
  return specifier === '@dozor/contracts' || specifier.startsWith('@dozor/contracts/') || /(^|\/)packages\/contracts(\/|$)/.test(specifier);
}

/** Module specifiers of a source file that point at the contracts package (static, type-only, re-export, dynamic, require). */
function contractImports(source: string): string[] {
  // the TypeScript pre-processor reads imports as the compiler does: comments and ordinary strings are not imports
  const { importedFiles } = ts.preProcessFile(source, true, true);
  return importedFiles.map((f) => f.fileName).filter(isContractsSpecifier);
}

/** Every .ts/.tsx file under src (declarations excluded), relative to src with `/` separators. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((rel) => rel.split('\\').join('/'))
    .filter((rel) => /\.tsx?$/.test(rel) && !rel.endsWith('.d.ts') && !rel.split('/').includes('node_modules'))
    .sort();
}

let scanned: readonly string[] | undefined;
/** Files under src that import the package (scanned once per run). */
function importers(): readonly string[] {
  scanned ??= sourceFiles().filter((rel) => contractImports(readFileSync(join(SRC, rel), 'utf8')).length > 0);
  return scanned;
}

function isAllowed(rel: string): boolean {
  return rel === ADAPTER || ADAPTER_TESTS.test(rel);
}

describe('the boundary of @dozor/contracts in the web app', () => {
  it('the scanner finds every form of import and ignores comments and strings', () => {
    const source = [
      "import { toClient } from '@dozor/contracts/common';",
      "import type { Secret } from \"@dozor/contracts/secrets\";",
      "export { Me } from '@dozor/contracts/me';",
      "import '@dozor/contracts';",
      "const lazy = () => import('@dozor/contracts/ws');",
      "import { x } from '../../../../packages/contracts/src/common';",
      "// import { y } from '@dozor/contracts/orgs';",
      "/* export * from '@dozor/contracts/slo'; */",
      "const doc = \"from '@dozor/contracts/status-pages'\";",
      "import { z } from '@dozor/contracts-extra';",
      "import { w } from './contracts';",
    ].join('\n');
    expect(contractImports(source)).toEqual([
      '@dozor/contracts/common',
      '@dozor/contracts/secrets',
      '@dozor/contracts/me',
      '@dozor/contracts',
      '@dozor/contracts/ws',
      '../../../../packages/contracts/src/common',
    ]);
  });

  it('the adapter app/api/contracts.ts is found as an importer (the scan reads the real files)', () => {
    expect(importers()).toContain(ADAPTER);
  });

  it('no file outside app/api/contracts.ts (and the tests of app/api) imports the package, except the list to migrate', () => {
    const allowList = new Set(TO_MIGRATE);
    const offenders = importers().filter((rel) => !isAllowed(rel) && !allowList.has(rel));
    // a new importer: take the schema or rule through app/public (add its re-export to app/api/contracts.ts), never to TO_MIGRATE
    expect(offenders).toEqual([]);
  });

  it('every file of the list to migrate still imports the package (a migrated file leaves the list)', () => {
    const found = new Set(importers());
    const stale = TO_MIGRATE.filter((rel) => !found.has(rel));
    expect(stale).toEqual([]);
  });

  it('the list to migrate is sorted, has no duplicates and never names an allowed file', () => {
    expect([...TO_MIGRATE].sort()).toEqual(TO_MIGRATE);
    expect(new Set(TO_MIGRATE).size).toBe(TO_MIGRATE.length);
    expect(TO_MIGRATE.filter(isAllowed)).toEqual([]);
  });

  it('features/secrets imports nothing of the package directly (it uses app/public)', () => {
    expect(importers().filter((rel) => rel.startsWith('features/secrets/'))).toEqual([]);
  });
});
