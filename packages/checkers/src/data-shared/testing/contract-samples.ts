// Test code. Reads the samples the contract tests itself with (packages/contracts/src/checks/checks.test.ts). They are not
// exported, so they are taken from the source with the TypeScript parser: literals only, nothing is executed. When the contract
// moves or renames them this throws, which is wanted: the checkers must be looked at again.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function literal(node: ts.Expression): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node)) {
    return Object.fromEntries(
      node.properties.map((property) => {
        if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) throw new Error('contract sample: not a plain literal');
        return [property.name.text, literal(property.initializer)];
      }),
    );
  }
  throw new Error('contract sample: not a plain literal');
}

export function contractSample(kind: 'postgres' | 'redis' | 'rabbitmq'): Record<string, unknown> {
  const path = new URL('../../../../contracts/src/checks/checks.test.ts', import.meta.url);
  const source = ts.createSourceFile('checks.test.ts', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, false);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'samples') continue;
      if (declaration.initializer === undefined || !ts.isObjectLiteralExpression(declaration.initializer)) continue;
      for (const property of declaration.initializer.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name) || property.name.text !== kind) continue;
        const value = literal(property.initializer);
        if (typeof value === 'object' && value !== null) return { ...value };
      }
    }
  }
  throw new Error(`the contract has no sample for ${kind}`);
}
