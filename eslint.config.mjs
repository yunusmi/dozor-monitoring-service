// ESLint flat config of the monorepo: typescript-eslint, type-aware. The config is found from the package directory upwards.
// React rules: eslint-plugin-react(-hooks) are not in docs/DEPENDENCIES.md, so only typescript-eslint rules apply (JSX is parsed).
import { builtinModules } from 'node:module';
import path from 'node:path';
import tseslint from 'typescript-eslint';

const nodeBuiltins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));

// ---- packages/core isolation (custom rule) --------------------------------------------------------------------------------
// Core is pure domain logic that also runs in the browser, so in every file under packages/core/src:
//  1. relative imports are resolved against the file (`./../x`, `./a/../../x` included) and must stay inside the own domain
//     directory (src/<domain>) or go to src/time; depth 0 (files directly in src) and any depth below a domain are covered;
//  2. package imports are forbidden (core has no dependencies, `@dozor/*` included); only tests may import `node:` built-ins;
//  3. dynamic `import()` needs a string literal (checked like a static import), `require()`, `import x = require()`,
//     `process` (e.g. `process.getBuiltinModule`) and `module`-style escapes are forbidden in product code.
const coreSrc = path.join(import.meta.dirname, 'packages', 'core', 'src');
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const coreIsolation = {
  meta: { type: 'problem', schema: [], messages: { bad: '{{message}}' } },
  create(context) {
    const file = path.normalize(context.filename);
    const isTest = testFile.test(file);
    const fromSrc = path.relative(coreSrc, path.dirname(file)).split(path.sep);
    const ownDomain = fromSrc[0] === '' ? null : fromSrc[0];
    const report = (node, message) => context.report({ node, messageId: 'bad', data: { message } });

    function checkSpecifier(node, spec) {
      if (typeof spec !== 'string') return;
      if (spec.startsWith('.')) {
        const target = path.relative(coreSrc, path.resolve(path.dirname(file), spec)).split(path.sep);
        if (target[0] === '..') return report(node, `'${spec}' leaves packages/core/src.`);
        const top = target[0];
        if (top === 'time' || (ownDomain === null ? target.length === 1 : top === ownDomain)) return undefined;
        return report(node, `'${spec}': a core domain must not import another domain (only src/time is shared).`);
      }
      if (/^[a-zA-Z]:|^\//.test(spec)) return report(node, `'${spec}': absolute paths are forbidden in core.`);
      if (spec.startsWith('node:') || nodeBuiltins.has(spec)) {
        if (!isTest) report(node, `'${spec}': no Node.js built-ins in core product code (tests only).`);
        return undefined;
      }
      return report(node, `'${spec}': core has no dependencies (packages and @dozor/* are forbidden, use relative imports).`);
    }

    const literal = (node) => {
      if (node?.type === 'Literal') return node.value;
      if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
      return undefined;
    };

    function checkDynamic(node, argument) {
      const spec = literal(argument);
      if (spec === undefined) return report(node, 'Dynamic import/require needs a string literal in core.');
      return checkSpecifier(node, spec);
    }

    return {
      ImportDeclaration: (node) => checkSpecifier(node, node.source.value),
      ExportAllDeclaration: (node) => checkSpecifier(node, node.source.value),
      ExportNamedDeclaration: (node) => node.source && checkSpecifier(node, node.source.value),
      ImportExpression: (node) => checkDynamic(node, node.source),
      TSImportType: (node) => checkSpecifier(node, node.argument?.literal?.value ?? node.argument?.value),
      TSExternalModuleReference: (node) => checkSpecifier(node, literal(node.expression)),
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          if (isTest) checkDynamic(node, node.arguments[0]);
          else report(node, 'require() is forbidden in core product code.');
        }
      },
      MemberExpression(node) {
        if (!isTest && node.object.type === 'Identifier' && node.object.name === 'process') {
          report(node, 'process (getBuiltinModule, binding, env) is forbidden in core product code.');
        }
      },
    };
  },
};

// ---- Nest constructor injection ---------------------------------------------------------------------------------------------
// emitDecoratorMetadata is off, so a constructor parameter of an @Injectable/@Controller/@WebSocketGateway class without a
// decorator (explicit @Inject(Token)) would be injected as undefined.
const diName = '[name=/^(Injectable|Controller|WebSocketGateway)$/]';
const diClasses = ['ClassDeclaration', 'ClassExpression'].flatMap((cls) => [
  `${cls}:has(Decorator > CallExpression > Identifier${diName})`,
  `${cls}:has(Decorator > Identifier${diName})`,
]);
const injectMessage = 'Constructor parameters of Nest classes need an explicit @Inject(Token) (emitDecoratorMetadata is off).';
const diRestrictions = diClasses.flatMap((cls) =>
  ['Identifier', 'TSParameterProperty', 'AssignmentPattern', 'ObjectPattern', 'ArrayPattern', 'RestElement'].map((param) => ({
    selector: `${cls} > ClassBody > MethodDefinition[kind='constructor'] > FunctionExpression > ${param}[decorators.length=0]`,
    message: injectMessage,
  })),
);

const baseConfigs = tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/.astro/**',
      'design_handoffs/**',
      '.claude/**',
    ],
  },

  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      'no-restricted-syntax': ['error', ...diRestrictions],
    },
  },

  // Plain JavaScript (config files, scripts) is not part of a tsconfig: no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);

const coreConfig = {
  files: ['packages/core/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
  plugins: { dozor: { rules: { 'core-isolation': coreIsolation } } },
  rules: { 'dozor/core-isolation': 'error' },
};

export default [...baseConfigs, coreConfig];
