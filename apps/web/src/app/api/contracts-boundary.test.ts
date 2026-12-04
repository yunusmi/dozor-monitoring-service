import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The boundary of @dozor/contracts in the web app (docs/DECISIONS.md, 2026-12-04, T-114). A file may import the package only if it is
//  (a) app/api/contracts.ts: shared types and helpers, re-exported to features through app/public;
//  (b) a test file (*.test.ts / *.test.tsx anywhere);
//  (c) the per-feature adapter features/<id>/contract.ts, one file per feature (its schemas stay in the lazy chunk of the feature;
//      routing every schema through (a) would put all of them into the initial bundle).
// Everything else gets contract schemas, rules and toClient through app/public or the contract.ts of its feature.

const SRC = fileURLToPath(new URL('../..', import.meta.url));

/** (a) The shared adapter. */
const ADAPTER = 'app/api/contracts.ts';
/** (b) A test file anywhere. */
const TEST_FILE = /\.test\.tsx?$/;
/** (c) The one adapter of a feature, directly in its directory. */
const FEATURE_ADAPTER = /^features\/[^/]+\/contract\.ts$/;

// To migrate: files that imported @dozor/contracts directly before the boundary was enforced (T-114). Each moves its imports to
// the contract.ts of its feature or to app/public and leaves this list. A file that no longer imports the package fails the test
// below until it is removed here, so the list only shrinks. Never add to it.
const TO_MIGRATE: readonly string[] = [
  'features/agents/source.ts',
  'features/audit/source.ts',
  'features/company/source.ts',
  'features/deploys/source.ts',
  'features/graph/source.ts',
  'features/heartbeat/source.ts',
  'features/maintenance/source.ts',
  'features/oncall/source.ts',
  'features/overview/source.ts',
  'features/policies/source.ts',
  'features/postmortem/markdown.tsx',
  'features/postmortem/source.ts',
  'features/profile/source.ts',
  'features/slo/source.ts',
  'features/status/Dialogs.tsx',
  'features/status/Editor.tsx',
  'features/status/draft.ts',
  'features/status/source.ts',
  'features/team/rules.ts',
  'features/team/source.ts',
];

/** A specifier of the contracts package: the package name, a sub-path of it, or a relative path into packages/contracts. */
function isContractsSpecifier(specifier: string): boolean {
  return specifier === '@dozor/contracts' || specifier.startsWith('@dozor/contracts/') || /(^|\/)packages\/contracts(\/|$)/.test(specifier);
}

/** Extensions of script files that can pull a module in (declarations too: a .d.ts importing the package is caught). */
const SCANNED = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function scriptKind(fileName: string): ts.ScriptKind {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function literalText(node: ts.Node | undefined): string | undefined {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

/**
 * Every module specifier of a file, read from its syntax tree: import and export declarations (`export * as ns`, `export type *`
 * included), `import x = require()`, calls of `import()` and `require()` with a literal argument, and import types
 * (`import('...').T`). Comments and strings that only mention a module are not imports.
 */
function moduleSpecifiers(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind(fileName));
  const found: string[] = [];
  const add = (text: string | undefined): void => {
    if (text !== undefined) found.push(text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(literalText(node.moduleSpecifier));
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(literalText(node.moduleReference.expression));
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) add(literalText(node.arguments[0]));
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(literalText(node.argument.literal));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Module specifiers of a source file that point at the contracts package. */
function contractImports(source: string, fileName = 'probe.ts'): string[] {
  return moduleSpecifiers(source, fileName).filter(isContractsSpecifier);
}

/** Every script file under src, relative to src with `/` separators. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((rel) => rel.split('\\').join('/'))
    .filter((rel) => SCANNED.test(rel) && !rel.split('/').includes('node_modules'))
    .sort();
}

/** Files of `files` (path relative to src -> source text) that import the package; each file is parsed once. */
function importersOf(files: Iterable<readonly [string, string]>): string[] {
  return [...files].filter(([rel, source]) => contractImports(source, rel).length > 0).map(([rel]) => rel);
}

let scanned: readonly string[] | undefined;
/** Files under src that import the package (scanned once per run). */
function importers(): readonly string[] {
  scanned ??= importersOf(sourceFiles().map((rel) => [rel, readFileSync(join(SRC, rel), 'utf8')] as const));
  return scanned;
}

/** May this path import the package by the rule (a), (b) or (c)? */
function isAllowed(rel: string): boolean {
  return rel === ADAPTER || TEST_FILE.test(rel) || FEATURE_ADAPTER.test(rel);
}

/** Importers that break the rule and are not on the list to migrate. */
function offendersOf(found: readonly string[]): string[] {
  const allowList = new Set(TO_MIGRATE);
  return found.filter((rel) => !isAllowed(rel) && !allowList.has(rel));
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
      "export * as C from '@dozor/contracts/orgs';",
      "export type * as T from '@dozor/contracts/slo';",
      "const r = require('@dozor/contracts/agents');",
      "import eq = require('@dozor/contracts/checks');",
      "type I = import('@dozor/contracts/incidents').Incident;",
      "const tpl = import(`@dozor/contracts/deploys`);",
      "// import { y } from '@dozor/contracts/oncall';",
      "/* export * from '@dozor/contracts/maintenance'; */",
      "const doc = \"from '@dozor/contracts/status-pages'\";",
      "const mention = 'see @dozor/contracts/me for the schema';",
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
      '@dozor/contracts/orgs',
      '@dozor/contracts/slo',
      '@dozor/contracts/agents',
      '@dozor/contracts/checks',
      '@dozor/contracts/incidents',
      '@dozor/contracts/deploys',
    ]);
    // a source with no import of the package, only mentions of it
    expect(contractImports("// '@dozor/contracts/me'\nexport const s = \"import('@dozor/contracts/me')\";\n")).toEqual([]);
  });

  it('every script extension is scanned, a .tsx or .jsx file is parsed with JSX, a declaration file too', () => {
    for (const rel of ['a.ts', 'a.tsx', 'a.mts', 'a.cts', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.d.ts']) expect(SCANNED.test(rel), rel).toBe(true);
    for (const rel of ['a.css', 'a.json', 'a.md']) expect(SCANNED.test(rel), rel).toBe(false);
    const jsx = "import { Me } from '@dozor/contracts/me';\nexport const X = () => <div>{String(Me)}</div>;\n";
    expect(contractImports(jsx, 'features/x/X.tsx')).toEqual(['@dozor/contracts/me']);
    expect(contractImports(jsx, 'features/x/X.jsx')).toEqual(['@dozor/contracts/me']);
    expect(contractImports("const m = require('@dozor/contracts/me');\n", 'features/x/x.cjs')).toEqual(['@dozor/contracts/me']);
    expect(contractImports("export type { Me } from '@dozor/contracts/me';\n", 'features/x/types.d.ts')).toEqual(['@dozor/contracts/me']);
  });

  it('the adapter app/api/contracts.ts is found as an importer (the scan reads the real files)', () => {
    expect(importers()).toContain(ADAPTER);
  });

  it('the rule allows a feature adapter and a test, and refuses any other file of a feature (crafted sources)', () => {
    const imports = "import { toClient } from '@dozor/contracts/common';";
    const found = importersOf([
      ['features/x/contract.ts', imports],
      ['features/x/source.ts', imports],
      ['features/x/sub/contract.ts', imports],
      ['features/x/contracts.ts', imports],
      ['features/x/x.test.tsx', imports],
      ['features/x/rules.ts', "import { toClient } from '../../app/public';"],
      ['app/api/contracts.ts', imports],
      ['app/api/client.ts', imports],
    ]);
    expect(found).toEqual(['features/x/contract.ts', 'features/x/source.ts', 'features/x/sub/contract.ts', 'features/x/contracts.ts', 'features/x/x.test.tsx', 'app/api/contracts.ts', 'app/api/client.ts']);
    expect(offendersOf(found)).toEqual(['features/x/source.ts', 'features/x/sub/contract.ts', 'features/x/contracts.ts', 'app/api/client.ts']);
  });

  it('no file imports the package outside app/api/contracts.ts, tests and features/<id>/contract.ts, except the list to migrate', () => {
    // a new importer: take the schema through the contract.ts of the feature or app/public, never by adding it to TO_MIGRATE
    expect(offendersOf(importers())).toEqual([]);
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
